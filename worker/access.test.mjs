import assert from 'node:assert/strict';
import test from 'node:test';
import { createAccessService } from './src/access.mjs';
import { encodeFields, decodeFields, FirestoreRef } from './src/firestore.mjs';
import { durationToExpiry } from '../public/activation-params.js';

// In-memory stand-ins for the Firestore REST store and the Identity Toolkit
// REST facade, mirroring the shapes access.mjs consumes. Created documents are
// round-tripped through encodeFields/decodeFields so records carry exactly the
// shapes real Firestore REST returns — this is what guards the referenceValue
// decode the grant-replay comparison depends on.
function fixture() {
  const writes = [];
  const records = new Map();
  const roundTrip = (data) => decodeFields(encodeFields(data));
  const store = {
    refName: (collection, id) => `projects/p/databases/(default)/documents/${collection}/${id}`,
    async getDoc(collection, id) {
      const path = collection + '/' + id;
      return { exists: records.has(path), data: records.get(path) ?? null, name: path };
    },
    runTransaction: (work) => work({
      async getDoc(collection, id) {
        const path = collection + '/' + id;
        return { exists: records.has(path), data: records.get(path) ?? null, name: path };
      },
      create(collection, id, data) {
        const stored = roundTrip(data);
        records.set(collection + '/' + id, stored);
        writes.push({ path: collection + '/' + id, data: stored });
      },
      update(collection, id, spec) {
        // Applied to the records too, so idempotent repeat calls (revoke, for
        // example) observe the state their earlier write left behind.
        const key = collection + '/' + id;
        const next = { ...records.get(key) };
        for (const [field, value] of Object.entries(spec.set ?? {})) next[field] = value;
        for (const transform of spec.transforms ?? []) {
          if (transform.fieldPath === 'metadata.updatedAt') {
            next.metadata = { ...(next.metadata ?? {}), updatedAt: new Date() };
          }
        }
        records.set(key, next);
        writes.push({ path: key, spec });
      },
    }),
  };
  return { records, writes, store };
}

function identityFixture() {
  const accounts = [];
  return {
    accounts,
    async signUp({ email, password, localId }) {
      if (accounts.some((account) => account.email === email)) {
        throw Object.assign(new Error('Identity Toolkit 400: EMAIL_EXISTS'), { code: 'EMAIL_EXISTS' });
      }
      const account = { email, password, uid: localId ?? 'fb_' + accounts.length };
      accounts.push(account);
      return { uid: account.uid };
    },
    async lookupByEmail(email) {
      const account = accounts.find((entry) => entry.email === email);
      return account ? { uid: account.uid, email } : null;
    },
  };
}

const expiry = () => new Date(Date.now() + 86400000).toISOString();

test('registration retries preserve the existing profile and default to inert access', async () => {
  const { store, records, writes } = fixture();
  const service = createAccessService({ store, identity: identityFixture() });
  const input = { email: ' One@Example.com ', password: 'example123', language: 'unknown' };
  const { uid } = await service.register(input, 'register-key');
  assert.deepEqual(await service.register(input, 'register-key'), { uid });
  assert.equal(writes.length, 1);
  const [{ path, data }] = writes;
  assert.equal(path, 'Users/' + uid);
  assert.equal(data.email, 'one@example.com');
  assert.equal(data.deletedAt, null);
  assert.equal(data.activeSubscriptionUntil, null);
  assert.deepEqual(data.tabGrants, []);
  assert.equal(data.preferences.language, 'en');
  assert.equal(data.passwordHash, null);
  assert.equal(data.metadata.lastLoginAt, null);
  await assert.rejects(service.register(input, 'another-key'), { status: 409 });
  assert.deepEqual(records.get('Users/' + uid).tabGrants, []);
});

test('Neuro grants append a timestamped entry and an audit reference once per key', async () => {
  const { store, records, writes } = fixture();
  const service = createAccessService({ store, identity: identityFixture() });
  records.set('Users/buyer', {});
  const input = { uid: 'buyer', scope: 'bellsPalsy', expiresAt: expiry(), productId: 'Neuro' };
  const first = await service.grant(input, 'order');
  assert.equal(first.replayed, false);
  const [update, audit] = writes;
  // The masked update touches only tabGrants — never the app-owned fields.
  assert.deepEqual(update.spec.set.tabGrants, [{
    id: first.grantId, scope: 'bellsPalsy', expiresAt: audit.data.expirationDate,
    createdAt: audit.data.purchaseDate, source: 'web',
  }]);
  assert.deepEqual(update.spec.mask, ['tabGrants']);
  assert.deepEqual(update.spec.transforms, [{ fieldPath: 'metadata.updatedAt', serverTime: true }]);
  assert.equal(audit.data.scope, 'bellsPalsy');
  assert.ok(audit.data.expirationDate instanceof Date);
  // The audit reference decodes back to a FirestoreRef, so the replay
  // comparison below runs against real REST shapes, not raw write objects.
  assert.ok(audit.data.uid instanceof FirestoreRef);
  assert.deepEqual(await service.grant(input, 'order'), { ...first, replayed: true });
  assert.equal(writes.length, 2);
  await assert.rejects(service.grant({ ...input, productId: 'different' }, 'order'), { status: 409 });
  await assert.rejects(service.grant({ ...input, scope: 'neuro' }, 'another'), { status: 400 });
  await assert.rejects(service.grant({ ...input, expiresAt: new Date(0).toISOString() }, 'past'), { status: 400 });
});

test('Full Access mirrors expiry and revoking a programme preserves unrelated grants', async () => {
  const { store, writes } = fixture();
  const service = createAccessService({ store, identity: identityFixture() });
  const keep = { id: 'b', scope: 'points' };
  await store.runTransaction(async (tx) => {
    tx.create('Users', 'buyer', { tabGrants: [{ id: 'a', scope: 'bellsPalsy' }, keep] });
  });
  const { grantId } = await service.grant({
    uid: 'buyer', scope: 'full', expiresAt: expiry(), productId: 'Full Access',
  }, 'full order');
  assert.equal(grantId, null);
  const full = writes[1].spec;
  assert.equal(full.mask.length, 3);
  assert.deepEqual(full.set.subscription.hasActiveSubscription, true);
  assert.equal(full.set.tabGrants, undefined);
  await service.revoke({ uid: 'buyer', scope: 'bellsPalsy', grantId: 'a' });
  assert.deepEqual(writes[3].spec.set.tabGrants, [keep]);
  await service.revoke({ uid: 'buyer', scope: 'full' });
  assert.equal(writes[4].spec.set.subscription.activeSubscriptionUntil, null);
});

test('claimActivation self-serves the link once and replays the original expiry', async () => {
  const { store, records, writes } = fixture();
  const service = createAccessService({ store, identity: identityFixture() });
  const buyer = { uid: 'buyer', email: 'buyer@example.com' };
  const input = { ...buyer, offer: 'neuro', label: 'Neuro', scope: 'bellsPalsy', duration: '3m' };
  const expected = durationToExpiry('3m');
  const first = await service.claimActivation(input);
  assert.equal(first.replayed, false);
  assert.equal(first.grantId, 'grant_' + first.purchaseId);
  assert.ok(Math.abs(new Date(first.expiresAt) - new Date(expected)) < 1000);
  assert.equal(records.get('Users/buyer').deletedAt, null);
  const [, update, audit] = writes;
  assert.equal(audit.data.scope, 'bellsPalsy');
  assert.ok(audit.data.expirationDate.toISOString() === first.expiresAt);
  const replay = await service.claimActivation(input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.expiresAt, first.expiresAt);
  assert.equal(replay.purchaseId, first.purchaseId);
  assert.equal(writes.length, 3);
});

test('claimActivation issues Full Access through the link', async () => {
  const { store, writes } = fixture();
  const service = createAccessService({ store, identity: identityFixture() });
  const claim = await service.claimActivation({
    uid: 'buyer', email: 'buyer@example.com',
    offer: 'full', label: 'Full Access', scope: 'full', duration: '14d',
  });
  assert.equal(claim.replayed, false);
  assert.equal(claim.grantId, null);
  const full = writes[1].spec;
  assert.deepEqual(full.set.subscription.hasActiveSubscription, true);
  assert.equal(full.set.tabGrants, undefined);
});

test('claimActivation treats every offer and duration as its own activation', async () => {
  const { store, writes } = fixture();
  const service = createAccessService({ store, identity: identityFixture() });
  const buyer = { uid: 'buyer', email: 'buyer@example.com' };
  const neuro = await service.claimActivation({ ...buyer, offer: 'neuro', label: 'Neuro', scope: 'bellsPalsy', duration: '3m' });
  const neuro6 = await service.claimActivation({ ...buyer, offer: 'neuro', label: 'Neuro', scope: 'bellsPalsy', duration: '6m' });
  const women = await service.claimActivation({ ...buyer, offer: 'women', label: 'Women’s Health', scope: 'daily', duration: '6m' });
  const purchaseIds = [neuro.purchaseId, neuro6.purchaseId, women.purchaseId];
  assert.equal(new Set(purchaseIds).size, 3);
  assert.equal(writes.filter((write) => write.path.startsWith('Purchases/')).length, 3);
});

test('an earlier-dated Full Access grant never shortens the subscription', async () => {
  const { store, records, writes } = fixture();
  const service = createAccessService({ store, identity: identityFixture() });
  records.set('Users/buyer', { activeSubscriptionUntil: new Date('2027-01-01T00:00:00.000Z') });
  // A 14-day link activated after the 6-month one keeps the later expiry…
  await service.grant({ uid: 'buyer', scope: 'full', expiresAt: '2026-12-12T00:00:00.000Z', productId: 'Full Access' }, 'short');
  assert.equal(writes[0].spec.set.activeSubscriptionUntil.toISOString(), '2027-01-01T00:00:00.000Z');
  assert.equal(writes[0].spec.set.subscription.activeSubscriptionUntil.toISOString(), '2027-01-01T00:00:00.000Z');
  assert.equal(writes[0].spec.set.subscription.hasActiveSubscription, true);
  // …and a later-dated renewal still extends when it arrives first.
  await service.grant({ uid: 'buyer', scope: 'full', expiresAt: '2027-02-01T00:00:00.000Z', productId: 'Full Access' }, 'longer');
  assert.equal(writes[2].spec.set.activeSubscriptionUntil.toISOString(), '2027-02-01T00:00:00.000Z');
});

test('claimActivation answers Full Access with the strongest expiry across claims', async () => {
  const { store, records } = fixture();
  const service = createAccessService({ store, identity: identityFixture() });
  records.set('Users/buyer', { activeSubscriptionUntil: new Date('2027-06-01T00:00:00.000Z') });
  const input = { uid: 'buyer', email: 'buyer@example.com', offer: 'full', label: 'Full Access', scope: 'full', duration: '14d' };
  const claim = await service.claimActivation(input);
  assert.equal(claim.replayed, false);
  assert.equal(claim.expiresAt, '2027-06-01T00:00:00.000Z');
  const replay = await service.claimActivation(input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.expiresAt, '2027-06-01T00:00:00.000Z');
});

test('revoke reports whether anything was actually revoked', async () => {
  const { store, records, writes } = fixture();
  const service = createAccessService({ store, identity: identityFixture() });
  const keep = { id: 'b', scope: 'points' };
  records.set('Users/buyer', {
    tabGrants: [{ id: 'a', scope: 'bellsPalsy' }, keep],
    activeSubscriptionUntil: new Date('2027-01-01T00:00:00.000Z'),
  });
  assert.deepEqual(
    await service.revoke({ uid: 'buyer', scope: 'bellsPalsy', grantId: 'a' }),
    { uid: 'buyer', revoked: true },
  );
  // The repeat revoke and an unknown grantId report revoked: false instead of
  // succeeding silently.
  assert.deepEqual(
    await service.revoke({ uid: 'buyer', scope: 'bellsPalsy', grantId: 'a' }),
    { uid: 'buyer', revoked: false },
  );
  assert.deepEqual(records.get('Users/buyer').tabGrants, [keep]);
  assert.deepEqual(await service.revoke({ uid: 'buyer', scope: 'full' }), { uid: 'buyer', revoked: true });
  assert.deepEqual(await service.revoke({ uid: 'buyer', scope: 'full' }), { uid: 'buyer', revoked: false });
  assert.equal(records.get('Users/buyer').activeSubscriptionUntil, null);
  // Three updates: the tab removal plus one per Full Access revoke (the
  // already-null revoke still writes null, keeping the endpoint idempotent).
  assert.equal(writes.filter((write) => write.path === 'Users/buyer' && write.spec).length, 3);
  await assert.rejects(service.revoke({ uid: 'ghost', scope: 'full' }), { status: 404 });
});
