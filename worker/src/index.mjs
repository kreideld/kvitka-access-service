// Cloudflare Workers entry point — a drop-in HTTPS origin for the activation
// flow (no webhook, no billing-required Cloud Run). The buyer page calls
// POST /v1/offers/claim with a Firebase ID token; integrations keep using the
// SERVICE_TOKEN routes. GET /v1/offers/claim is an availability probe the
// checkout page uses before showing the sign-in form.
import { createGoogleAuth } from './auth.mjs';
import { createFirestore } from './firestore.mjs';
import { createIdentity } from './identity.mjs';
import { createAccessService } from './access.mjs';
import { offers, parseActivationParams } from '../../public/activation-params.js';
import { RequestError, json, hash, timingSafeEqualStrings } from './util.mjs';

const invalidTokenCodes = new Set([
  'auth/argument-error', 'auth/invalid-id-token', 'auth/id-token-expired',
  'auth/id-token-revoked', 'auth/user-disabled', 'auth/user-not-found',
]);
// Firebase input rejections are permanent: they must surface as 400s, never as
// transient 500s a partner would retry.
const firebaseInputCodes = [
  'auth/invalid-email', 'auth/invalid-password', 'auth/invalid-display-name', 'auth/weak-password',
];

const BODY_LIMIT = 8192;
const KEY_PATTERN = /^[a-zA-Z0-9_.:-]{16,200}$/;
const KEYED_ROUTES = new Set(['/v1/users/register', '/v1/access/grant', '/v1/offers/grant']);

const routes = new Map([
  ['/v1/users/register', (access, body, key) => access.register(body, key)],
  ['/v1/users/lookup', (access, body) => access.lookup(body)],
  ['/v1/access/grant', (access, body, key) => access.grant(body, key)],
  ['/v1/offers/grant', (access, body, key) => grantOffer(body, key, access)],
  ['/v1/access/revoke', (access, body) => access.revoke(body)],
]);

let state = null;
async function init(env) {
  // Key the cached state by the binding values, not the env object identity:
  // wrangler dev may hand out a fresh env wrapper per request, and new binding
  // values must never be served from a stale isolate.
  const stateKey = `${env.FIREBASE_PROJECT_ID ?? ''}\u0000${env.SERVICE_TOKEN ?? ''}\u0000${env.FIREBASE_SERVICE_ACCOUNT ?? ''}`;
  if (state?.stateKey === stateKey) return state;
  // Fail closed: a missing or placeholder secret must never boot into a state
  // where a predictable 'Bearer undefined' passes the admin-token check. The
  // throw surfaces as Cloudflare's 1101 error until the deploy is fixed.
  if (typeof env.FIREBASE_PROJECT_ID !== 'string' || !env.FIREBASE_PROJECT_ID) {
    throw new Error('FIREBASE_PROJECT_ID is required');
  }
  if (!/^[a-f0-9]{64}$/.test(env.SERVICE_TOKEN ?? '')) {
    throw new Error('SERVICE_TOKEN must be 64 lowercase hex characters');
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT ?? '');
  } catch {
    throw new Error('FIREBASE_SERVICE_ACCOUNT must be the service-account JSON');
  }
  if (typeof serviceAccount?.client_email !== 'string' || typeof serviceAccount?.private_key !== 'string') {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is missing client_email or private_key');
  }
  const auth = createGoogleAuth(serviceAccount);
  const store = createFirestore({ projectId: env.FIREBASE_PROJECT_ID, auth });
  const identity = createIdentity({ projectId: env.FIREBASE_PROJECT_ID, auth });
  state = {
    stateKey,
    access: createAccessService({ store, identity }),
    identity,
    // The expected admin-token digest is hashed once per isolate.
    expectedTokenHash: await hash('Bearer ' + env.SERVICE_TOKEN),
  };
  return state;
}

export default {
  async fetch(request, env) {
    return handle(request, env);
  },
};

async function handle(request, env) {
  // init() is deliberately awaited outside the try block: a misconfigured
  // deploy fails hard instead of serving with broken authentication.
  const { access, identity, expectedTokenHash } = await init(env);
  const path = new URL(request.url).pathname;
  try {
    if (request.method === 'GET') {
      // Availability probe: the checkout page expects 2xx once the origin is set.
      if (path === '/v1/offers/claim') return json(200, { ok: true, service: 'kvitka-access' });
      return json(404, { error: 'Route not found' });
    }
    if (request.method !== 'POST') return json(404, { error: 'Route not found' });

    if (path === '/v1/account/profile') {
      const claims = await verifyBuyer(request, identity);
      return json(200, await access.ensureProfile({ uid: claims.uid, email: claims.email }));
    }
    if (path === '/v1/offers/claim') {
      const claims = await verifyBuyer(request, identity);
      const body = await readJsonBody(request);
      const parsed = parseActivationParams(new URLSearchParams({
        offer: typeof body.offer === 'string' ? body.offer : '',
        duration: typeof body.duration === 'string' ? body.duration : '',
      }));
      if (!parsed) throw new RequestError(400, 'Unknown activation link');
      const selected = offers.get(parsed.offer);
      return json(200, await access.claimActivation({
        uid: claims.uid, email: claims.email,
        offer: parsed.offer, duration: parsed.duration,
        label: selected.label, scope: selected.scope,
      }));
    }

    const presented = await hash(request.headers.get('authorization') ?? '');
    if (!timingSafeEqualStrings(presented, expectedTokenHash)) return json(401, { error: 'Unauthorized' });

    const handler = routes.get(path);
    if (!handler) return json(404, { error: 'Route not found' });
    const key = request.headers.get('idempotency-key');
    if (KEYED_ROUTES.has(path) && (typeof key !== 'string' || !KEY_PATTERN.test(key))) {
      throw new RequestError(400, 'A valid Idempotency-Key header is required');
    }
    const body = await readJsonBody(request);
    return json(200, await handler(access, body, key));
  } catch (error) {
    if (error instanceof RequestError) return json(error.status, { error: error.message });
    if (firebaseInputCodes.includes(error.code)) {
      return json(400, { error: 'Firebase rejected the account details' });
    }
    console.error('Request failed', error.code ?? error.name);
    return json(500, { error: 'Operation failed' });
  }
}

async function grantOffer(body, key, access) {
  const selected = offers.get(body.offer);
  if (!selected) throw new RequestError(400, 'Unknown offer');
  return access.grant(
    { uid: body.uid, scope: selected.scope, expiresAt: body.expiresAt, productId: selected.label },
    key,
  );
}

async function verifyBuyer(request, identity) {
  const token = request.headers.get('authorization')?.match(/^Bearer (\S+)$/)?.[1];
  if (!token) throw new RequestError(401, 'Sign-in required');
  let claims;
  try {
    claims = await identity.verifyIdToken(token, { checkRevoked: true });
  } catch (error) {
    if (invalidTokenCodes.has(error.code)) throw new RequestError(401, 'Sign in again');
    throw error;
  }
  if (!claims.email || claims.provider !== 'password') {
    throw new RequestError(403, 'Email and password sign-in required');
  }
  return claims;
}

async function readJsonBody(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    throw new RequestError(415, 'Use application/json');
  }
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > BODY_LIMIT) throw new RequestError(413, 'Request too large');
  // Count bytes while streaming: never buffer an unbounded body in isolate
  // memory before enforcing the limit (mirrors the Node server's reader).
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, 'Invalid JSON');
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > BODY_LIMIT) {
      await reader.cancel().catch(() => {});
      throw new RequestError(413, 'Request too large');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  let body;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new RequestError(400, 'Invalid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'Expected a JSON object');
  }
  return body;
}
