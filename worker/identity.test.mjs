import assert from 'node:assert/strict';
import test, { afterEach } from 'node:test';
import { createIdentity } from './src/identity.mjs';
import { signToken, jwksResponse } from './jwt-fixture.mjs';

const projectId = 'test-project';
const identity = createIdentity({ projectId, auth: { accessToken: async () => 'admin-token' } });

// Each test installs its own fetch stub; node:test runs a file's tests
// serially, and the JWKS cache (module state in identity.mjs) is populated by
// the first verification and reused by the rest.
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function stubFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? 'GET' });
    return handler(String(url), init);
  };
  return calls;
}

const nowSec = Math.floor(Date.now() / 1000);
const claims = (over = {}) => ({
  exp: nowSec + 3600,
  iat: nowSec,
  auth_time: nowSec - 60,
  aud: projectId,
  iss: `https://securetoken.google.com/${projectId}`,
  sub: 'uid123',
  email: 'buyer@example.com',
  firebase: { sign_in_provider: 'password' },
  ...over,
});

test('verifies a correctly signed token and returns the expected claims', async () => {
  stubFetch((url) => {
    assert.ok(url.includes('/service_accounts/v1/jwk/'), url);
    return jwksResponse();
  });
  const out = await identity.verifyIdToken(await signToken(claims()));
  assert.equal(out.uid, 'uid123');
  assert.equal(out.email, 'buyer@example.com');
  assert.equal(out.provider, 'password');
});

test('rejects tampered, wrongly signed and malformed tokens', async () => {
  stubFetch(() => jwksResponse());
  const token = await signToken(claims());
  await assert.rejects(identity.verifyIdToken(token.slice(0, -3) + 'AAA'), { code: 'auth/invalid-id-token' });
  await assert.rejects(identity.verifyIdToken(await signToken(claims(), { alg: 'HS256' })), { code: 'auth/invalid-id-token' });
  await assert.rejects(identity.verifyIdToken(await signToken(claims(), { kid: '' })), { code: 'auth/invalid-id-token' });
  await assert.rejects(identity.verifyIdToken('not-a-token'), { code: 'auth/invalid-id-token' });
});

test('rejects unknown kids without hammering the JWKS endpoint', async () => {
  const calls = stubFetch(() => jwksResponse());
  const before = calls.length;
  await assert.rejects(identity.verifyIdToken(await signToken(claims(), { kid: 'bogus' })), { code: 'auth/invalid-id-token' });
  // The forced refresh is rate-limited inside loadVerificationKeys: even on a
  // slow run that exceeds the fetch TTL, it can refetch at most once.
  assert.ok(calls.length - before <= 1, `unexpected JWKS refetches: ${calls.length - before}`);
});

test('rejects expired, future-issued, mis-scoped and oversized tokens', async () => {
  stubFetch(() => jwksResponse());
  for (const over of [
    { exp: nowSec - 1 },
    { iat: nowSec + 61 },
    { aud: 'other-project' },
    { iss: 'https://securetoken.google.com/other-project' },
    { sub: 'x'.repeat(129) },
  ]) {
    await assert.rejects(identity.verifyIdToken(await signToken(claims(over))), { code: 'auth/invalid-id-token' });
  }
});

test('checkRevoked maps Firebase account state onto the admin codes', async () => {
  const token = await signToken(claims());
  const lookup = (users) => stubFetch((url) => (
    url.includes('accounts:lookup') ? Response.json({ users }) : jwksResponse()
  ));
  lookup([]);
  await assert.rejects(identity.verifyIdToken(token, { checkRevoked: true }), { code: 'auth/user-not-found' });
  lookup([{ localId: 'uid123', disabled: true }]);
  await assert.rejects(identity.verifyIdToken(token, { checkRevoked: true }), { code: 'auth/user-disabled' });
  lookup([{ localId: 'uid123', validSince: String(nowSec + 10) }]);
  await assert.rejects(identity.verifyIdToken(token, { checkRevoked: true }), { code: 'auth/id-token-revoked' });
  lookup([{ localId: 'uid123', validSince: String(nowSec - 120) }]);
  const out = await identity.verifyIdToken(token, { checkRevoked: true });
  assert.equal(out.uid, 'uid123');
  // A non-numeric auth_time would make the revocation comparison a no-op.
  await assert.rejects(
    identity.verifyIdToken(await signToken(claims({ auth_time: 'yesterday' })), { checkRevoked: true }),
    { code: 'auth/invalid-id-token' },
  );
});

test('signUp is account-level with targetProjectId; lookup is project-scoped', async () => {
  const calls = stubFetch((url) => {
    if (url.includes('/accounts:signUp')) {
      assert.ok(url.includes(`targetProjectId=${projectId}`), url);
      return Response.json({ localId: 'web_abc' });
    }
    if (url.includes('/accounts:lookup')) {
      assert.ok(url.includes(`/projects/${projectId}/accounts:lookup`), url);
      return Response.json({ users: [{ localId: 'web_abc', email: 'a@b.c' }] });
    }
    throw new Error('unexpected fetch ' + url);
  });
  assert.deepEqual(await identity.signUp({ email: 'a@b.c', password: 'secret1', localId: 'web_abc' }), { uid: 'web_abc' });
  assert.deepEqual(await identity.lookupByEmail('a@b.c'), { uid: 'web_abc', email: 'a@b.c' });
  assert.equal(calls.length, 2);
});

test('Identity Toolkit error codes surface mapped for input, raw for registration', async () => {
  stubFetch(() => Response.json(
    { error: { message: 'WEAK_PASSWORD: The password must be at least 6 characters' } },
    { status: 400 },
  ));
  await assert.rejects(identity.signUp({ email: 'a@b.c', password: 'x', localId: 'u' }), { code: 'auth/weak-password' });
  stubFetch(() => Response.json(
    { error: { message: 'EMAIL_EXISTS: The email address is already in use by another account' } },
    { status: 400 },
  ));
  await assert.rejects(identity.signUp({ email: 'a@b.c', password: 'x', localId: 'u' }), { code: 'EMAIL_EXISTS' });
});

test('a JWKS outage surfaces as a server error, never as bad credentials', async () => {
  // Fresh module instance: the shared jwkCache must not mask the outage.
  const fresh = await import('./src/identity.mjs?outage');
  const isolated = fresh.createIdentity({ projectId, auth: { accessToken: async () => 'admin-token' } });
  stubFetch(() => new Response('upstream down', { status: 503 }));
  await assert.rejects(isolated.verifyIdToken(await signToken(claims())), /JWKS fetch failed: 503/);
});
