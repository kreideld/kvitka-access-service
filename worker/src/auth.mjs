// Google OAuth2 access tokens from the service account, minted with WebCrypto.
// The signing key and the token are cached per isolate; Firestore and Identity
// Toolkit share one auth instance.

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const FETCH_TIMEOUT = 10_000;

function base64url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToDer(pem) {
  const body = pem
    .replace(/-----BEGIN [A-Z ]+-----/, '')
    .replace(/-----END [A-Z ]+-----/, '')
    .replace(/\s+/g, '');
  return Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
}

export function createGoogleAuth(serviceAccount) {
  let signingKey = null;
  let cached = null;
  let inflight = null;

  // The private key is imported once per isolate, not per token exchange.
  function getSigningKey() {
    if (!signingKey) {
      signingKey = crypto.subtle.importKey(
        'pkcs8',
        pemToDer(serviceAccount.private_key),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign'],
      );
    }
    return signingKey;
  }

  async function signAssertion() {
    const encode = (value) => base64url(new TextEncoder().encode(JSON.stringify(value)));
    const nowSec = Math.floor(Date.now() / 1000);
    const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
      iss: serviceAccount.client_email,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: nowSec,
      exp: nowSec + 3600,
    });
    const signature = await crypto.subtle.sign(
      'RSASSA-PKCS1-v1_5',
      await getSigningKey(),
      new TextEncoder().encode(unsigned),
    );
    return unsigned + '.' + base64url(new Uint8Array(signature));
  }

  async function exchange() {
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: await signAssertion(),
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT),
    });
    if (!response.ok) {
      throw Object.assign(new Error('Google token exchange failed'), {
        googleStatus: response.status,
        detail: await response.text(),
      });
    }
    const data = await response.json();
    if (typeof data?.access_token !== 'string' || !Number.isFinite(Number(data.expires_in))) {
      throw new Error('Unexpected Google token response');
    }
    cached = { token: data.access_token, expiresAt: Date.now() + Number(data.expires_in) * 1000 };
    return cached.token;
  }

  async function accessToken() {
    if (cached && cached.expiresAt > Date.now() + 60000) return cached.token;
    // One exchange per isolate even under concurrent cold-start requests.
    if (!inflight) inflight = exchange().finally(() => { inflight = null; });
    return inflight;
  }

  return { accessToken };
}
