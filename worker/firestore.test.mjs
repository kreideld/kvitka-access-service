import assert from 'node:assert/strict';
import test from 'node:test';
import { createFirestore, encodeValue, encodeFields, decodeFields, FirestoreRef } from './src/firestore.mjs';
import { RequestError } from './src/util.mjs';

// The REST client decodes document fields into the shapes access.mjs reads and
// re-encodes — the round trip must be type-faithful, or reads and writes
// disagree. A string-decoded referenceValue once broke grant replays.
test('Firestore REST values round-trip without changing field types', () => {
  const when = new Date('2026-11-28T10:00:00.000Z');
  const ref = new FirestoreRef('projects/p/databases/(default)/documents/Users/u1');
  const decoded = decodeFields(encodeFields({
    when, who: ref, count: 42, price: 1.5, tags: ['a', 'b'],
    nested: { flag: true, none: null },
  }));
  assert.equal(decoded.when.toISOString(), when.toISOString());
  assert.ok(decoded.who instanceof FirestoreRef);
  assert.equal(decoded.who.name, ref.name);
  assert.equal(decoded.count, 42);
  assert.equal(decoded.price, 1.5);
  assert.deepEqual(decoded.tags, ['a', 'b']);
  assert.deepEqual(decoded.nested, { flag: true, none: null });
  assert.equal(encodeValue(decoded.who).referenceValue, ref.name);
});

// The transaction REST flow is the only path that mutates documents: reads go
// through ?transaction=, writes commit atomically, and a failed commit must
// roll back the locks it holds instead of leaving them to the server timeout.
function transactionFetch(handlers) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const entry = {
      url: String(url),
      method: init.method ?? 'GET',
      body: init.body ? JSON.parse(init.body) : null,
    };
    calls.push(entry);
    if (entry.url.includes(':beginTransaction')) {
      return Response.json({ transaction: `tx-${calls.filter((call) => call.url.includes(':beginTransaction')).length}` });
    }
    if (entry.url.includes(':rollback')) return Response.json({});
    return handlers(entry, calls);
  };
  return calls;
}

const store = () => createFirestore({ projectId: 'p', auth: { accessToken: async () => 'google-token' } });

test('runTransaction commits creates and masked updates with preconditions', async () => {
  const calls = transactionFetch((entry) => {
    if (entry.url.includes('?transaction=')) return Response.json({ fields: {} });
    if (entry.url.includes(':commit')) return Response.json({});
    throw new Error('unexpected fetch ' + entry.url);
  });
  await store().runTransaction(async (tx) => {
    await tx.getDoc('Users', 'buyer');
    tx.create('Users', 'new', { email: 'a@b.c', when: new Date(0), none: null });
    tx.update('Users', 'buyer', {
      set: { tabGrants: ['one'] },
      mask: ['tabGrants'],
      transforms: [{ fieldPath: 'metadata.updatedAt', serverTime: true }],
    });
  });
  const commit = calls.find((call) => call.url.includes(':commit'));
  const [created, updated] = commit.body.writes;
  assert.equal(commit.body.transaction, 'tx-1');
  assert.equal(created.currentDocument.exists, false);
  assert.equal(created.update.name, 'projects/p/databases/(default)/documents/Users/new');
  assert.equal(created.update.fields.email.stringValue, 'a@b.c');
  assert.equal(created.update.fields.when.timestampValue, '1970-01-01T00:00:00.000Z');
  assert.equal(created.update.fields.none.nullValue, null);
  assert.equal(updated.currentDocument.exists, true);
  assert.deepEqual(updated.updateMask, { fieldPaths: ['tabGrants'] });
  assert.deepEqual(updated.updateTransforms, [{ fieldPath: 'metadata.updatedAt', setToServerValue: 'REQUEST_TIME' }]);
  assert.ok(calls.some((call) => call.url.includes('/documents/Users/buyer?transaction=tx-1')));
});

test('runTransaction rolls back an aborted commit and retries with a fresh transaction', async () => {
  let commits = 0;
  const calls = transactionFetch((entry) => {
    if (entry.url.includes('?transaction=')) return Response.json({ fields: {} });
    if (entry.url.includes(':commit')) {
      commits++;
      if (commits === 1) return Response.json({ error: { message: 'contended', status: 'ABORTED' } }, { status: 409 });
      return Response.json({});
    }
    throw new Error('unexpected fetch ' + entry.url);
  });
  const result = await store().runTransaction(async (tx) => {
    await tx.getDoc('Users', 'buyer');
    return 'done';
  }, 3);
  assert.equal(result, 'done');
  assert.equal(commits, 2);
  assert.ok(calls.some((call) => call.url.includes(':rollback')));
  assert.equal(calls.filter((call) => call.url.includes(':beginTransaction')).length, 2);
  assert.ok(calls.some((call) => call.url.includes(':commit') && call.body.transaction === 'tx-2'));
});

test('runTransaction rejects request errors without retrying', async () => {
  const calls = transactionFetch(() => {
    throw new Error('no fetch should happen for a request error');
  });
  await assert.rejects(
    store().runTransaction(async () => { throw new RequestError(400, 'Invalid scope'); }),
    { status: 400 },
  );
  assert.equal(calls.filter((call) => call.url.includes(':beginTransaction')).length, 1);
  assert.ok(calls.some((call) => call.url.includes(':rollback')));
});
