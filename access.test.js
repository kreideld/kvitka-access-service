import assert from 'node:assert/strict';
import test from 'node:test';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { createAccessService } from './access.js';
import { durationToExpiry } from './public/activation-params.js';

function fixture() {
  const writes = [];
  const records = new Map();
  const db = {
    collection: (collection) => ({ doc: (id) => {
      const path = collection + '/' + id;
      return {
        path,
        get: async () => ({
          exists: records.has(path),
          data: () => records.get(path),
          get: (field) => records.get(path)?.[field],
        }),
      };
    } }),
    runTransaction: (work) => work({
      get: async ({ path }) => ({
        exists: records.has(path),
        data: () => records.get(path),
        get: (field) => records.get(path)?.[field],
      }),
      create: (ref, data) => {
        records.set(ref.path, data);
        writes.push({ ref, data });
      },
      update: (ref, data) => {
        // Applied to the records too, so idempotent repeat calls (revoke, for
        // example) observe the state their earlier write left behind.
        records.set(ref.path, { ...records.get(ref.path), ...data });
        writes.push({ ref, data });
      },
    }),
  };
  return { records, writes, db };
}

const expiry = () => new Date(Date.now() + 86400000).toISOString();

test('registration retries preserve the existing profile and default to inert access', async () => {
  const { db, writes } = fixture();
  let account;
  const auth = {
    createUser: async (user) => {
      if (account) throw Object.assign(new Error(), { code: 'auth/email-already-exists' });
      account = user;
    },
    getUserByEmail: async () => account,
  };
  const service = createAccessService({ db, auth });
  const input = { email: ' One@Example.com ', password: 'example123', language: 'unknown' };
  const { uid } = await service.register(input, 'register-key');
  assert.deepEqual(await service.register(input, 'register-key'), { uid });
  assert.equal(writes.length, 1);
  const [{ ref, data }] = writes;
  assert.equal(ref.path, 'Users/' + uid);
  assert.equal(data.email, 'one@example.com');
  assert.equal(data.deletedAt, null);
  assert.equal(data.activeSubscriptionUntil, null);
  assert.deepEqual(data.tabGrants, []);
  assert.equal(data.preferences.language, 'en');
  assert.equal(data.passwordHash, null);
  await assert.rejects(service.register(input, 'another-key'), { status: 409 });
});

test('Neuro grants append a timestamped entry and an audit reference once per key', async () => {
  const { db, records, writes } = fixture();
  const service = createAccessService({ db });
  records.set('Users/buyer', {});
  const input = { uid: 'buyer', scope: 'bellsPalsy', expiresAt: expiry(), productId: 'Neuro' };
  const first = await service.grant(input, 'order');
  assert.equal(first.replayed, false);
  const [update, audit] = writes;
  assert.deepEqual(audit.data.uid, update.ref);
  assert.equal(audit.data.scope, 'bellsPalsy');
  assert.ok(audit.data.expirationDate instanceof Timestamp);
  assert.deepEqual(update.data.tabGrants, FieldValue.arrayUnion({
    id: first.grantId, scope: 'bellsPalsy', expiresAt: audit.data.expirationDate,
    createdAt: audit.data.purchaseDate, source: 'web',
  }));
  assert.deepEqual(await service.grant(input, 'order'), { ...first, replayed: true });
  assert.equal(writes.length, 2);
  await assert.rejects(service.grant({ ...input, productId: 'different' }, 'order'), { status: 409 });
  await assert.rejects(service.grant({ ...input, scope: 'neuro' }, 'another'), { status: 400 });
  await assert.rejects(service.grant({ ...input, expiresAt: new Date(0).toISOString() }, 'past'), { status: 400 });
});

test('Full Access mirrors expiry and revoking a programme preserves unrelated grants', async () => {
  const { db, records, writes } = fixture();
  const service = createAccessService({ db });
  const keep = { id: 'b', scope: 'points' };
  records.set('Users/buyer', { tabGrants: [{ id: 'a', scope: 'bellsPalsy' }, keep] });
  const { grantId } = await service.grant({
    uid: 'buyer', scope: 'full', expiresAt: expiry(), productId: 'Full Access',
  }, 'full order');
  assert.equal(grantId, null);
  const full = writes[0].data;
  assert.ok(full.activeSubscriptionUntil.isEqual(full['subscription.activeSubscriptionUntil']));
  assert.equal(full['subscription.hasActiveSubscription'], true);
  assert.equal('tabGrants' in full, false);
  await service.revoke({ uid: 'buyer', scope: 'bellsPalsy', grantId: 'a' });
  assert.deepEqual(writes[2].data.tabGrants, [keep]);
  await service.revoke({ uid: 'buyer', scope: 'full' });
  assert.equal(writes[3].data['subscription.activeSubscriptionUntil'], null);
});

test('claimActivation self-serves the link once and replays the original expiry', async () => {
  const { db, records, writes } = fixture();
  const service = createAccessService({ db });
  const buyer = { uid: 'buyer', email: 'buyer@example.com' };
  const input = { ...buyer, offer: 'neuro', label: 'Neuro', scope: 'bellsPalsy', duration: '3m' };
  const expected = durationToExpiry('3m');
  const first = await service.claimActivation(input);
  assert.equal(first.replayed, false);
  assert.equal(first.grantId, 'grant_' + first.purchaseId);
  assert.ok(Math.abs(new Date(first.expiresAt) - new Date(expected)) < 1000);
  assert.equal(records.get('Users/buyer').deletedAt, null);
  // The profile the claim created is inert — the grant appends on top of it.
  assert.deepEqual(writes[0].data.tabGrants, []);
  const [, update, audit] = writes;
  assert.equal(audit.data.scope, 'bellsPalsy');
  assert.ok(audit.data.expirationDate.toDate().toISOString() === first.expiresAt);
  assert.deepEqual(update.data.tabGrants, FieldValue.arrayUnion({
    id: first.grantId, scope: 'bellsPalsy', expiresAt: audit.data.expirationDate,
    createdAt: audit.data.purchaseDate, source: 'web',
  }));
  const replay = await service.claimActivation(input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.expiresAt, first.expiresAt);
  assert.equal(replay.purchaseId, first.purchaseId);
  assert.equal(writes.length, 3);
});

test('claimActivation issues Full Access through the link', async () => {
  const { db, writes } = fixture();
  const service = createAccessService({ db });
  const claim = await service.claimActivation({
    uid: 'buyer', email: 'buyer@example.com',
    offer: 'full', label: 'Full Access', scope: 'full', duration: '14d',
  });
  assert.equal(claim.replayed, false);
  assert.equal(claim.grantId, null);
  const full = writes[1].data;
  assert.ok(full.activeSubscriptionUntil.isEqual(full['subscription.activeSubscriptionUntil']));
  assert.equal(full['subscription.hasActiveSubscription'], true);
  assert.equal('tabGrants' in full, false);
});

test('claimActivation treats every offer and duration as its own activation', async () => {
  const { db, writes } = fixture();
  const service = createAccessService({ db });
  const buyer = { uid: 'buyer', email: 'buyer@example.com' };
  const neuro = await service.claimActivation({ ...buyer, offer: 'neuro', label: 'Neuro', scope: 'bellsPalsy', duration: '3m' });
  const neuro6 = await service.claimActivation({ ...buyer, offer: 'neuro', label: 'Neuro', scope: 'bellsPalsy', duration: '6m' });
  const women = await service.claimActivation({ ...buyer, offer: 'women', label: 'Women’s Health', scope: 'daily', duration: '6m' });
  const purchaseIds = [neuro.purchaseId, neuro6.purchaseId, women.purchaseId];
  assert.equal(new Set(purchaseIds).size, 3);
  assert.equal(writes.filter((write) => write.data?.scope).length, 3);
});

test('an earlier-dated Full Access grant never shortens the subscription', async () => {
  const { db, records, writes } = fixture();
  const service = createAccessService({ db });
  const held = Timestamp.fromDate(new Date('2027-01-01T00:00:00.000Z'));
  records.set('Users/buyer', { activeSubscriptionUntil: held });
  // A 14-day link activated after the 6-month one keeps the later expiry…
  await service.grant({ uid: 'buyer', scope: 'full', expiresAt: '2026-12-12T00:00:00.000Z', productId: 'Full Access' }, 'short');
  assert.ok(writes[0].data.activeSubscriptionUntil.isEqual(held));
  assert.equal(writes[0].data['subscription.hasActiveSubscription'], true);
  // …and a later-dated renewal still extends when it arrives first.
  await service.grant({ uid: 'buyer', scope: 'full', expiresAt: '2027-02-01T00:00:00.000Z', productId: 'Full Access' }, 'longer');
  assert.ok(writes[2].data.activeSubscriptionUntil.isEqual(Timestamp.fromDate(new Date('2027-02-01T00:00:00.000Z'))));
});

test('claimActivation answers Full Access with the strongest expiry across claims', async () => {
  const { db, records } = fixture();
  const service = createAccessService({ db });
  records.set('Users/buyer', { activeSubscriptionUntil: Timestamp.fromDate(new Date('2027-06-01T00:00:00.000Z')) });
  const input = { uid: 'buyer', email: 'buyer@example.com', offer: 'full', label: 'Full Access', scope: 'full', duration: '14d' };
  const claim = await service.claimActivation(input);
  assert.equal(claim.replayed, false);
  assert.equal(claim.expiresAt, '2027-06-01T00:00:00.000Z');
  const replay = await service.claimActivation(input);
  assert.equal(replay.replayed, true);
  assert.equal(replay.expiresAt, '2027-06-01T00:00:00.000Z');
});

test('revoke reports whether anything was actually revoked', async () => {
  const { db, records, writes } = fixture();
  const service = createAccessService({ db });
  const keep = { id: 'b', scope: 'points' };
  records.set('Users/buyer', {
    tabGrants: [{ id: 'a', scope: 'bellsPalsy' }, keep],
    activeSubscriptionUntil: Timestamp.fromDate(new Date('2027-01-01T00:00:00.000Z')),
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
  assert.equal(writes.filter((write) => write.ref.path === 'Users/buyer').length, 3);
  await assert.rejects(service.revoke({ uid: 'ghost', scope: 'full' }), { status: 404 });
});
