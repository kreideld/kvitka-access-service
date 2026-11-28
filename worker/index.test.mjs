import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import worker from './src/index.mjs';
import { base64urlJson, signToken, jwksResponse, serviceAccountPem } from './jwt-fixture.mjs';

// Boot-and-glue tests for the security boundary: fail-closed configuration,
// the bearer gate, keyed-route and body validation, and the buyer-token wiring.
// All network calls are stubbed; handlers themselves are covered by
// access.test.mjs, identity.test.mjs and firestore.test.mjs.
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const TOKEN = 'a'.repeat(64);
const env = {
  FIREBASE_PROJECT_ID: 'test-project',
  SERVICE_TOKEN: TOKEN,
  FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
    client_email: 'svc@test.iam.gserviceaccount.com',
    private_key: 'PEM',
  }),
};

const call = (path, { method = 'POST', headers = {}, body } = {}) => new Request('https://worker.test' + path, {
  method,
  headers,
  body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
});

test('boots fail-closed on missing or placeholder secrets', async () => {
  await assert.rejects(worker.fetch(call('/v1/offers/claim'), { ...env, FIREBASE_PROJECT_ID: undefined }), /FIREBASE_PROJECT_ID/);
  await assert.rejects(worker.fetch(call('/v1/offers/claim'), { ...env, SERVICE_TOKEN: 'short' }), /SERVICE_TOKEN/);
  await assert.rejects(worker.fetch(call('/v1/offers/claim'), { ...env, FIREBASE_SERVICE_ACCOUNT: 'not-json' }), /service-account JSON/);
  await assert.rejects(worker.fetch(call('/v1/offers/claim'), {
    ...env,
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({ client_email: 'svc@test.iam.gserviceaccount.com' }),
  }), /missing client_email or private_key/);
});

test('serves the availability probe and 404s unknown routes and methods', async () => {
  const probe = await worker.fetch(call('/v1/offers/claim', { method: 'GET' }), env);
  assert.equal(probe.status, 200);
  assert.deepEqual(await probe.json(), { ok: true, service: 'kvitka-access' });
  assert.equal((await worker.fetch(call('/v1/nope', { method: 'GET' }), env)).status, 404);
  assert.equal((await worker.fetch(call('/v1/access/revoke', { method: 'PATCH' }), env)).status, 404);
});

test('admin routes reject wrong bearers and demand a valid idempotency key', async () => {
  assert.equal((await worker.fetch(call('/v1/access/revoke'), env)).status, 401);
  const wrong = await worker.fetch(call('/v1/access/revoke', { headers: { authorization: 'Bearer wrong-token' } }), env);
  assert.deepEqual([wrong.status, await wrong.json()], [401, { error: 'Unauthorized' }]);
  const missing = await worker.fetch(call('/v1/access/grant', { headers: { authorization: `Bearer ${TOKEN}` } }), env);
  assert.deepEqual([missing.status, await missing.json()], [400, { error: 'A valid Idempotency-Key header is required' }]);
  const short = await worker.fetch(call('/v1/access/grant', {
    headers: { authorization: `Bearer ${TOKEN}`, 'idempotency-key': 'short' },
  }), env);
  assert.equal(short.status, 400);
});

test('bodies must be JSON objects within the size limit', async () => {
  const auth = { authorization: `Bearer ${TOKEN}`, 'idempotency-key': 'order-1234567890' };
  const wrongType = await worker.fetch(call('/v1/access/revoke', { headers: auth, body: 'uid=x' }), env);
  assert.deepEqual([wrongType.status, await wrongType.json()], [415, { error: 'Use application/json' }]);
  const json = { ...auth, 'content-type': 'application/json' };
  const invalid = await worker.fetch(call('/v1/access/revoke', { headers: json, body: 'nope' }), env);
  assert.deepEqual([invalid.status, await invalid.json()], [400, { error: 'Invalid JSON' }]);
  const array = await worker.fetch(call('/v1/access/revoke', { headers: json, body: '[1]' }), env);
  assert.deepEqual([array.status, await array.json()], [400, { error: 'Expected a JSON object' }]);
  const large = await worker.fetch(call('/v1/access/revoke', { headers: json, body: 'x'.repeat(9000) }), env);
  assert.deepEqual([large.status, await large.json()], [413, { error: 'Request too large' }]);
});

test('buyer routes reject missing and structurally invalid tokens offline', async () => {
  const missing = await worker.fetch(call('/v1/offers/claim', { body: { offer: 'neuro', duration: '3m' } }), env);
  assert.deepEqual([missing.status, await missing.json()], [401, { error: 'Sign-in required' }]);
  const garbage = await worker.fetch(call('/v1/offers/claim', {
    headers: { authorization: 'Bearer x.y.z' },
    body: { offer: 'neuro', duration: '3m' },
  }), env);
  assert.deepEqual([garbage.status, await garbage.json()], [401, { error: 'Sign in again' }]);
  const hs256 = await worker.fetch(call('/v1/offers/claim', {
    headers: { authorization: `Bearer ${base64urlJson({ alg: 'HS256', typ: 'JWT', kid: 'k' })}.x.y` },
    body: { offer: 'neuro', duration: '3m' },
  }), env);
  assert.deepEqual([hs256.status, await hs256.json()], [401, { error: 'Sign in again' }]);
});

test('a valid buyer token verifies and non-password or email-less sessions are refused', async () => {
  // checkRevoked performs a real lookup, which mints a Google token first —
  // the boot env's placeholder key cannot sign it, so use a generated one.
  const buyerEnv = {
    ...env,
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
      client_email: 'svc@test.iam.gserviceaccount.com',
      private_key: await serviceAccountPem(),
    }),
  };
  globalThis.fetch = async (url) => {
    const urlText = String(url);
    if (urlText.includes('oauth2.googleapis.com/token')) {
      return Response.json({ access_token: 'google-token', expires_in: 3600 });
    }
    if (urlText.includes('/service_accounts/v1/jwk/')) return jwksResponse();
    if (urlText.includes('accounts:lookup')) return Response.json({ users: [{ localId: 'uid123' }] });
    throw new Error('unexpected fetch ' + urlText);
  };
  const buyerClaims = (over = {}) => ({
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
    auth_time: Math.floor(Date.now() / 1000) - 30,
    aud: 'test-project',
    iss: 'https://securetoken.google.com/test-project',
    sub: 'uid123',
    email: 'buyer@example.com',
    firebase: { sign_in_provider: 'password' },
    ...over,
  });
  const post = async (over) => worker.fetch(call('/v1/offers/claim', {
    headers: { authorization: `Bearer ${await signToken(buyerClaims(over))}`, 'content-type': 'application/json' },
    body: { offer: 'nope', duration: '3m' },
  }), buyerEnv);
  const ok = await post({});
  assert.deepEqual([ok.status, await ok.json()], [400, { error: 'Unknown activation link' }]);
  const anonymous = await post({ email: null, firebase: { sign_in_provider: 'anonymous' } });
  assert.deepEqual([anonymous.status, await anonymous.json()], [403, { error: 'Email and password sign-in required' }]);
});

test('the Google token exchange runs once per isolate for repeated requests', async () => {
  let exchanges = 0;
  globalThis.fetch = async (url) => {
    const urlText = String(url);
    if (urlText.includes('oauth2.googleapis.com/token')) {
      exchanges++;
      return Response.json({ access_token: 'google-token', expires_in: 3600 });
    }
    if (urlText.includes('/service_accounts/v1/jwk/')) return jwksResponse();
    if (urlText.includes('accounts:lookup')) return Response.json({ users: [{ localId: 'uid123' }] });
    throw new Error('unexpected fetch ' + urlText);
  };
  // A distinct service-account JSON keys a fresh isolate state, so the auth
  // instance here starts cold even though earlier tests exchanged a token.
  const freshEnv = {
    ...env,
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({
      client_email: 'exchange@test.iam.gserviceaccount.com',
      private_key: await serviceAccountPem(),
    }),
  };
  const buyerClaims = {
    exp: Math.floor(Date.now() / 1000) + 3600,
    iat: Math.floor(Date.now() / 1000),
    auth_time: Math.floor(Date.now() / 1000) - 30,
    aud: 'test-project',
    iss: 'https://securetoken.google.com/test-project',
    sub: 'uid123',
    email: 'buyer@example.com',
    firebase: { sign_in_provider: 'password' },
  };
  const headers = { authorization: `Bearer ${await signToken(buyerClaims)}`, 'content-type': 'application/json' };
  const body = { offer: 'nope', duration: '3m' };
  const first = await worker.fetch(call('/v1/offers/claim', { headers, body }), freshEnv);
  const second = await worker.fetch(call('/v1/offers/claim', { headers, body }), freshEnv);
  assert.equal(first.status, 400);
  assert.equal(second.status, 400);
  assert.equal(exchanges, 1);
});
