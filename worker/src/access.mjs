// Port of access.js to the Workers storage/identity layer. Every rule from
// the Node service is preserved: same validations, same deterministic ids,
// same idempotency and replay semantics, same document shapes.
import { FirestoreRef } from './firestore.mjs';
import { RequestError, requireValue, hash } from './util.mjs';
import { durationToExpiry } from '../../public/activation-params.js';

const languages = ['en', 'es', 'uk', 'de', 'fr', 'it', 'tr', 'ko', 'el'];
export const scopes = ['daily', 'rituals', 'points', 'practice', 'bellsPalsy'];
const UID_PATTERN = /^(?!\.{1,2}$)(?!__.*__$)[^/]{1,128}$/;

export function createAccessService({ store, identity }) {
  function validateUid(uid) {
    requireValue(typeof uid === 'string' && UID_PATTERN.test(uid), 'Invalid UID');
  }

  async function register({ email, password, displayName = null, language }, key) {
    email = typeof email === 'string' ? email.trim().toLowerCase() : '';
    requireValue(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254, 'Invalid email');
    requireValue(typeof password === 'string' && password.length >= 6 && password.length <= 4096, 'Invalid password length');
    requireValue(displayName === null || (typeof displayName === 'string' && displayName.length <= 128), 'Invalid display name');
    const uid = 'web_' + (await hash('registration', email, key));
    try {
      const result = await identity.signUp({ email, password, localId: uid, displayName });
      requireValue(result.uid === uid, 'Firebase rejected the requested user ID');
    } catch (error) {
      // Firebase reports the retry either as a taken email or as our
      // deterministic localId already existing; both finish the profile.
      if (!['EMAIL_EXISTS', 'LOCAL_ID_ALREADY_EXISTS', 'DUPLICATE_LOCAL_ID'].includes(error.code)) throw error;
      const existing = await identity.lookupByEmail(email);
      if (existing?.uid !== uid) throw new RequestError(409, 'Email already registered');
    }
    return ensureProfile({ uid, email, displayName, language });
  }

  async function ensureProfile({ uid, email, displayName = null, language }) {
    validateUid(uid);
    // Fast path: almost every buyer already has a profile; the transaction
    // below only runs when a profile has to be created.
    const preRead = await store.getDoc('Users', uid);
    if (preRead.exists) {
      if (preRead.data?.deletedAt != null) throw new RequestError(403, 'Account blocked');
      return { uid };
    }
    await store.runTransaction(async (tx) => {
      const existing = await tx.getDoc('Users', uid);
      if (existing.exists) {
        if (existing.data?.deletedAt != null) throw new RequestError(403, 'Account blocked');
        return;
      }
      tx.create('Users', uid, {
        uid, email, deletedAt: null, displayName, photoURL: null, provider: 'password',
        roles: ['user'], favorites: [], externalPurchases: [],
        preferences: {
          language: languages.includes(language) ? language : 'en',
          notifications: { reminders: true },
        },
        // Concrete dates instead of server-time transforms: REST commits
        // proved unreliable applying transforms on create writes, and the app
        // reads these as plain Firestore timestamps either way.
        metadata: { createdAt: new Date(), updatedAt: new Date(), lastLoginAt: null },
        passwordHash: null, activeSubscriptionUntil: null,
        subscription: { activeSubscriptionUntil: null, hasActiveSubscription: false },
        subscriptionSource: null, isTester: false, purchaseId: null, tabGrants: [],
      });
    });
    return { uid };
  }

  const subscriptionUpdate = (expiry) => ({
    set: {
      activeSubscriptionUntil: expiry,
      subscription: { activeSubscriptionUntil: expiry, hasActiveSubscription: expiry !== null },
    },
    mask: ['activeSubscriptionUntil', 'subscription.activeSubscriptionUntil', 'subscription.hasActiveSubscription'],
    transforms: [{ fieldPath: 'metadata.updatedAt', serverTime: true }],
  });

  async function grant({ uid, scope, expiresAt, productId }, key) {
    validateUid(uid);
    requireValue(scope === 'full' || scopes.includes(scope), 'Invalid scope');
    requireValue(typeof productId === 'string' && !!productId.trim() && productId.length <= 200, 'Invalid productId');
    const date = new Date(typeof expiresAt === 'string' ? expiresAt : NaN);
    requireValue(typeof expiresAt === 'string' && Number.isFinite(date.getTime()) &&
      date.toISOString() === expiresAt && date.getUTCFullYear() <= 9999, 'Use a UTC ISO timestamp with milliseconds');
    const purchaseId = 'web_' + (await hash('grant', key));
    const grantId = scope === 'full' ? null : 'grant_' + purchaseId;
    const uidRef = new FirestoreRef(store.refName('Users', uid));
    return store.runTransaction(async (tx) => {
      const prior = await tx.getDoc('Purchases', purchaseId);
      if (prior.exists) {
        const record = prior.data;
        if (record.uid?.name !== uidRef.name || record.scope !== scope ||
            record.productId !== productId || record.expirationDate?.getTime() !== date.getTime()) {
          throw new RequestError(409, 'Idempotency key already used for another grant');
        }
        return { purchaseId, grantId, replayed: true };
      }
      const user = await tx.getDoc('Users', uid);
      if (!user.exists) throw new RequestError(404, 'User profile not found');
      if (user.data?.deletedAt != null) throw new RequestError(409, 'Account blocked');
      const now = new Date();
      requireValue(date.getTime() > now.getTime(), 'Expiry must be in the future');
      if (scope === 'full') {
        // An earlier-dated grant must never shorten an active subscription:
        // keep the later of the current and requested expiries. Tab grants
        // are independent entries, so this single field is the only way a
        // grant can overwrite existing access.
        const current = user.data?.activeSubscriptionUntil;
        const effective = current instanceof Date && current.getTime() > date.getTime() ? current : date;
        tx.update('Users', uid, subscriptionUpdate(effective));
      } else {
        // A masked update touches only tabGrants — never the fields the app
        // owns. REST update replaces the whole document without a mask, and
        // writing the decoded document back would silently change field types
        // (references, bytes, nanosecond timestamps), so the grant list is
        // recomputed from the read and only the one field is written.
        const current = user.data ?? {};
        const grants = Array.isArray(current.tabGrants) ? current.tabGrants : [];
        const entry = { id: grantId, scope, expiresAt: date, source: 'web', createdAt: now };
        const withoutDuplicate = grants.filter((existingGrant) =>
          !(existingGrant && existingGrant.id === grantId && existingGrant.scope === scope));
        tx.update('Users', uid, {
          set: { tabGrants: [...withoutDuplicate, entry] },
          mask: ['tabGrants'],
          transforms: [{ fieldPath: 'metadata.updatedAt', serverTime: true }],
        });
      }
      tx.create('Purchases', purchaseId, {
        uid: uidRef, source: 'web', scope, productId,
        purchaseDate: now, expirationDate: date,
        transactionId: '', amount: '', rawData: '', createdAt: now,
      });
      return { purchaseId, grantId, replayed: false };
    });
  }

  // Buyer self-service activation from the /activate page: identical replay
  // semantics to the Node service — the same link can never stack access, and
  // a repeat activation answers without writing a second grant.
  async function claimActivation({ uid, email, offer, label, scope, duration }) {
    requireValue(durationToExpiry(duration) !== null, 'Invalid duration');
    await ensureProfile({ uid, email });
    const key = 'claim:' + uid + ':' + offer + ':' + duration;
    const purchaseId = 'web_' + (await hash('grant', key));
    // Full Access answers with the strongest expiry across the buyer's
    // claims: an earlier-dated link must never make the page show less
    // access than the account actually holds. Programme grants are
    // independent tabGrants entries, so the link's own expiry is their answer.
    const answerExpiry = async (purchased) => {
      const base = new Date(purchased);
      if (scope !== 'full') return base;
      const current = (await store.getDoc('Users', uid)).data?.activeSubscriptionUntil;
      return current instanceof Date && current.getTime() > base.getTime() ? current : base;
    };
    const answered = (record, replayed, expiresAt) => ({
      purchaseId,
      grantId: record.scope === 'full' ? null : 'grant_' + purchaseId,
      replayed, offer, label, scope, duration,
      expiresAt: expiresAt.toISOString(),
    });
    const prior = await store.getDoc('Purchases', purchaseId);
    if (prior.exists) {
      return answered(prior.data, true, await answerExpiry(prior.data.expirationDate));
    }
    const expiresAt = durationToExpiry(duration);
    try {
      await grant({ uid, scope, expiresAt, productId: label }, key);
    } catch (error) {
      // A simultaneous first activation of the same link lands in grant() with
      // a slightly later expiry; the audit row the winner wrote is the answer.
      if (!(error instanceof RequestError && error.status === 409)) throw error;
      const record = (await store.getDoc('Purchases', purchaseId)).data;
      if (!record) throw error;
      return answered(record, true, await answerExpiry(record.expirationDate));
    }
    return answered({ scope }, false, await answerExpiry(expiresAt));
  }

  async function revoke({ uid, scope, grantId }) {
    validateUid(uid);
    if (scope !== 'full') {
      requireValue(scopes.includes(scope), 'Invalid scope');
      requireValue(typeof grantId === 'string' && !!grantId && grantId.length <= 256, 'Invalid grantId');
    }
    let revoked = false;
    await store.runTransaction(async (tx) => {
      const user = await tx.getDoc('Users', uid);
      if (!user.exists) throw new RequestError(404, 'User profile not found');
      if (scope === 'full') {
        revoked = user.data?.activeSubscriptionUntil != null;
        tx.update('Users', uid, subscriptionUpdate(null));
        return;
      }
      const grants = user.data?.tabGrants ?? [];
      const remaining = grants.filter((entry) => entry?.id !== grantId || entry?.scope !== scope);
      if (remaining.length === grants.length) return;
      revoked = true;
      tx.update('Users', uid, {
        set: { tabGrants: remaining },
        mask: ['tabGrants'],
        transforms: [{ fieldPath: 'metadata.updatedAt', serverTime: true }],
      });
    });
    // revoked tells the caller whether anything actually changed — a repeat
    // revoke or an unknown grantId is no longer indistinguishable from success.
    return { uid, revoked };
  }

  async function lookup({ email }) {
    requireValue(typeof email === 'string' && email.trim().length > 0, 'Email required');
    const user = await identity.lookupByEmail(email.trim());
    if (!user) throw new RequestError(404, 'User not found');
    return { uid: user.uid };
  }

  return { register, ensureProfile, grant, claimActivation, revoke, lookup };
}
