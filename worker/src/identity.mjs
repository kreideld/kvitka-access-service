// Firebase Identity Toolkit over REST — the Workers replacement for
// firebase-admin/auth: ID-token verification with WebCrypto and the admin
// account operations the service needs (signUp, lookup by email).

const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const IDENTITY_ORIGIN = 'https://identitytoolkit.googleapis.com/v1';
const FETCH_TIMEOUT = 10_000;

const invalidToken = () => Object.assign(new Error('invalid ID token'), { code: 'auth/invalid-id-token' });

// Google reports admin operations with uppercase REST codes, sometimes with a
// space before the colon. Normalize the input-validation failures to the
// admin-SDK style codes the route handlers map to 400; registration-specific
// codes (EMAIL_EXISTS, DUPLICATE_LOCAL_ID, …) stay as-is for access.register.
const AUTH_CODE_MAP = {
  INVALID_EMAIL: 'auth/invalid-email',
  WEAK_PASSWORD: 'auth/weak-password',
  INVALID_PASSWORD: 'auth/invalid-password',
  MISSING_PASSWORD: 'auth/missing-password',
  INVALID_DISPLAY_NAME: 'auth/invalid-display-name',
};

function base64urlToBytes(segment) {
  const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

let jwkCache = null;
const verificationKeys = new Map(); // kid → imported CryptoKey

async function loadVerificationKeys(force = false) {
  if (jwkCache && Date.now() < jwkCache.nextFetchAt) return jwkCache.keys;
  // A forced refresh (unknown kid) is rate-limited: within a minute of the
  // last fetch the cached set is authoritative, and refetching could be
  // hammered by crafted tokens with bogus kids.
  if (force && jwkCache && Date.now() - jwkCache.fetchedAt < 60_000) return jwkCache.keys;
  const response = await fetch(JWKS_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT) });
  // A JWKS outage is a server error, not a bad-credentials error.
  if (!response.ok) throw new Error(`JWKS fetch failed: ${response.status}`);
  const set = await response.json();
  const keys = new Map();
  for (const jwk of set.keys ?? []) {
    if (jwk.kty === 'RSA' && jwk.kid) keys.set(jwk.kid, jwk);
  }
  const maxAge = Number(response.headers.get('cache-control')?.match(/max-age=(\d+)/)?.[1] ?? 3600);
  jwkCache = { keys, fetchedAt: Date.now(), nextFetchAt: Date.now() + Math.max(60, maxAge - 60) * 1000 };
  return keys;
}

async function verificationKey(jwk) {
  let key = verificationKeys.get(jwk.kid);
  if (!key) {
    key = await crypto.subtle.importKey(
      'jwk',
      { kty: 'RSA', n: jwk.n, e: jwk.e, alg: 'RS256', use: 'sig' },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );
    verificationKeys.set(jwk.kid, key);
  }
  return key;
}

export function createIdentity({ projectId, auth }) {
  async function adminPost(action, body, { projectScoped = true } = {}) {
    const token = await auth.accessToken();
    // signUp only exists at the account-level path, where targetProjectId
    // selects the Firebase project explicitly (otherwise the credential's own
    // project is inferred); the other admin actions are project-scoped.
    const url = projectScoped
      ? `${IDENTITY_ORIGIN}/projects/${encodeURIComponent(projectId)}/accounts:${action}`
      : `${IDENTITY_ORIGIN}/accounts:${action}?targetProjectId=${encodeURIComponent(projectId)}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (!response.ok) {
      let message = '';
      try { message = (await response.json()).error?.message ?? ''; } catch { /* keep empty */ }
      const raw = (message.split(':')[0] ?? '').trim() || String(response.status);
      throw Object.assign(new Error(`Identity Toolkit ${response.status}: ${message}`), {
        code: AUTH_CODE_MAP[raw] ?? raw,
      });
    }
    return response.json();
  }

  async function verifyIdToken(token, { checkRevoked = false } = {}) {
    const parts = token.split('.');
    if (parts.length !== 3) throw invalidToken();
    let header;
    let payload;
    let signatureBytes;
    try {
      header = JSON.parse(new TextDecoder().decode(base64urlToBytes(parts[0])));
      payload = JSON.parse(new TextDecoder().decode(base64urlToBytes(parts[1])));
      signatureBytes = base64urlToBytes(parts[2]);
    } catch {
      throw invalidToken();
    }
    const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    if (!isObject(header) || !isObject(payload) || header.alg !== 'RS256' ||
        typeof header.kid !== 'string' || !header.kid) {
      throw invalidToken();
    }
    let jwk = (await loadVerificationKeys()).get(header.kid);
    if (!jwk) {
      // Google may have rotated keys before the cache expired — one refresh,
      // rate-limited inside loadVerificationKeys.
      jwk = (await loadVerificationKeys(true)).get(header.kid);
    }
    if (!jwk) throw invalidToken();
    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      await verificationKey(jwk),
      signatureBytes,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!valid) throw invalidToken();

    const nowSec = Math.floor(Date.now() / 1000);
    const expectedIssuer = `https://securetoken.google.com/${projectId}`;
    if (
      !Number.isFinite(payload.exp) || payload.exp <= nowSec ||
      !Number.isFinite(payload.iat) || payload.iat > nowSec + 60 ||
      payload.aud !== projectId ||
      payload.iss !== expectedIssuer ||
      typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128
    ) {
      throw invalidToken();
    }
    // Same intent as the admin SDK's checkRevoked: reject tokens from a
    // session that no longer exists (deleted user), a disabled user, or one
    // revoked since the token's auth_time. A missing or non-numeric
    // auth_time would make the revocation comparison a silent no-op.
    if (checkRevoked) {
      if (!Number.isFinite(payload.auth_time)) throw invalidToken();
      const record = (await adminPost('lookup', { localId: [payload.sub] })).users?.[0];
      if (!record) throw Object.assign(new Error('no such user'), { code: 'auth/user-not-found' });
      if (record.disabled) throw Object.assign(new Error('user disabled'), { code: 'auth/user-disabled' });
      if (record.validSince != null && Number(record.validSince) > payload.auth_time) {
        throw Object.assign(new Error('ID token revoked'), { code: 'auth/id-token-revoked' });
      }
    }
    return {
      uid: payload.sub,
      email: payload.email ?? null,
      provider: payload.firebase?.sign_in_provider ?? null,
      iat: payload.iat,
    };
  }

  // signUp with an admin credential. localId sets the deterministic user id;
  // Firebase rejects the request if it is taken.
  async function signUp({ email, password, localId, displayName }) {
    const result = await adminPost('signUp', {
      email,
      password,
      localId,
      displayName: displayName ?? undefined,
    }, { projectScoped: false });
    return { uid: result.localId };
  }

  async function lookupByEmail(email) {
    const result = await adminPost('lookup', { email: [email] });
    const user = result.users?.[0];
    return user ? { uid: user.localId, email: user.email } : null;
  }

  return { verifyIdToken, signUp, lookupByEmail };
}
