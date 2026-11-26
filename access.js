import { createHash } from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { durationToExpiry } from './public/activation-params.js';

export const scopes = ['daily', 'rituals', 'points', 'practice', 'bellsPalsy'];
const languages = ['en', 'es', 'uk', 'de', 'fr', 'it', 'tr', 'ko', 'el'];

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireValue(condition, message) {
  if (!condition) throw new RequestError(400, message);
}

function hash(...fields) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function createAccessService({ auth, db }) {
  function userRef(uid) {
    requireValue(typeof uid === 'string' && /^(?!\.{1,2}$)(?!__.*__$)[^/]{1,128}$/.test(uid), 'Invalid UID');
    return db.collection('Users').doc(uid);
  }

  async function register({ email, password, displayName = null, language }, key) {
    email = typeof email === 'string' ? email.trim().toLowerCase() : '';
    requireValue(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254, 'Invalid email');
    requireValue(typeof password === 'string' && password.length >= 6 && password.length <= 4096, 'Invalid password length');
    requireValue(displayName === null || (typeof displayName === 'string' && displayName.length <= 128), 'Invalid display name');
    const uid = 'web_' + hash('registration', email, key);
    try {
      await auth.createUser({ uid, email, password, displayName: displayName ?? undefined });
    } catch (error) {
      if (!['auth/email-already-exists', 'auth/uid-already-exists'].includes(error.code)) throw error;
      const existing = await auth.getUserByEmail(email);
      if (existing.uid !== uid) throw new RequestError(409, 'Email already registered');
    }
    return ensureProfile({ uid, email, displayName, language });
  }

  async function ensureProfile({ uid, email, displayName = null, language }) {
    const ref = userRef(uid);
    await db.runTransaction(async (tx) => {
      const existing = await tx.get(ref);
      if (existing.exists) {
        if (existing.get('deletedAt') != null) throw new RequestError(403, 'Account blocked');
        return;
      }
      tx.create(ref, {
        uid, email, deletedAt: null, displayName, photoURL: null, provider: 'password',
        roles: ['user'], favorites: [], externalPurchases: [],
        preferences: {
          language: languages.includes(language) ? language : 'en',
          notifications: { reminders: true },
        },
        metadata: {
          createdAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
          lastLoginAt: null,
        },
        passwordHash: null, activeSubscriptionUntil: null,
        subscription: { activeSubscriptionUntil: null, hasActiveSubscription: false },
        subscriptionSource: null, isTester: false, purchaseId: null, tabGrants: [],
      });
    });
    return { uid };
  }

  function subscriptionUpdate(expiry) {
    return {
      activeSubscriptionUntil: expiry,
      'subscription.activeSubscriptionUntil': expiry,
      'subscription.hasActiveSubscription': expiry !== null,
      'metadata.updatedAt': FieldValue.serverTimestamp(),
    };
  }

  async function grant({ uid, scope, expiresAt, productId }, key) {
    const ref = userRef(uid);
    requireValue(scope === 'full' || scopes.includes(scope), 'Invalid scope');
    requireValue(typeof productId === 'string' && !!productId.trim() && productId.length <= 200, 'Invalid productId');
    const date = new Date(typeof expiresAt === 'string' ? expiresAt : NaN);
    requireValue(typeof expiresAt === 'string' && Number.isFinite(date.getTime()) &&
      date.toISOString() === expiresAt && date.getUTCFullYear() <= 9999, 'Use a UTC ISO timestamp with milliseconds');
    const expiry = Timestamp.fromDate(date);
    const purchaseId = 'web_' + hash('grant', key);
    const audit = db.collection('Purchases').doc(purchaseId);
    const grantId = scope === 'full' ? null : 'grant_' + purchaseId;
    return db.runTransaction(async (tx) => {
      const prior = await tx.get(audit);
      if (prior.exists) {
        const record = prior.data();
        if (record.uid?.path !== ref.path || record.scope !== scope ||
            record.productId !== productId || !expiry.isEqual(record.expirationDate)) {
          throw new RequestError(409, 'Idempotency key already used for another grant');
        }
        return { purchaseId, grantId, replayed: true };
      }
      const user = await tx.get(ref);
      if (!user.exists) throw new RequestError(404, 'User profile not found');
      if (user.get('deletedAt') != null) throw new RequestError(409, 'Account blocked');
      const now = Timestamp.now();
      requireValue(date.getTime() > now.toMillis(), 'Expiry must be in the future');
      tx.update(ref, scope === 'full' ? subscriptionUpdate(expiry) : {
        tabGrants: FieldValue.arrayUnion({
          id: grantId, scope, expiresAt: expiry, source: 'web', createdAt: now,
        }),
        'metadata.updatedAt': FieldValue.serverTimestamp(),
      });
      tx.create(audit, {
        uid: ref, source: 'web', scope, productId, purchaseDate: now, expirationDate: expiry,
        transactionId: '', amount: '', rawData: '', createdAt: FieldValue.serverTimestamp(),
      });
      return { purchaseId, grantId, replayed: false };
    });
  }

  // Buyer self-service activation from the /activate page: the server resolves
  // the offer/duration pair (already validated against the shared activation
  // list) into the caller-supplied label and scope, derives the idempotency key
  // from the account and the link so the same link can never stack access, and
  // answers a repeat activation with the original expiry instead of extending.
  async function claimActivation({ uid, email, offer, label, scope, duration }) {
    requireValue(durationToExpiry(duration) !== null, 'Invalid duration');
    await ensureProfile({ uid, email });
    const key = 'claim:' + uid + ':' + offer + ':' + duration;
    const purchaseId = 'web_' + hash('grant', key);
    const audit = db.collection('Purchases').doc(purchaseId);
    const answered = (record, replayed) => ({
      purchaseId,
      grantId: record.scope === 'full' ? null : 'grant_' + purchaseId,
      replayed, offer, label, scope, duration,
      expiresAt: record.expirationDate.toDate().toISOString(),
    });
    const prior = await audit.get();
    if (prior.exists) return answered(prior.data(), true);
    const expiresAt = durationToExpiry(duration);
    try {
      await grant({ uid, scope, expiresAt, productId: label }, key);
    } catch (error) {
      // A simultaneous first activation of the same link lands in grant() with a
      // slightly later expiry; the audit row the winner wrote is the answer.
      if (!(error instanceof RequestError && error.status === 409)) throw error;
      const record = (await audit.get()).data();
      if (!record) throw error;
      return answered(record, true);
    }
    return { purchaseId, grantId: scope === 'full' ? null : 'grant_' + purchaseId,
      replayed: false, offer, label, scope, duration, expiresAt };
  }

  async function revoke({ uid, scope, grantId }) {
    const ref = userRef(uid);
    if (scope !== 'full') {
      requireValue(scopes.includes(scope), 'Invalid scope');
      requireValue(typeof grantId === 'string' && !!grantId && grantId.length <= 256, 'Invalid grantId');
    }
    await db.runTransaction(async (tx) => {
      const user = await tx.get(ref);
      if (!user.exists) throw new RequestError(404, 'User profile not found');
      if (scope === 'full') {
        tx.update(ref, subscriptionUpdate(null));
        return;
      }
      const grants = user.get('tabGrants') ?? [];
      const remaining = grants.filter((entry) => entry?.id !== grantId || entry.scope !== scope);
      if (remaining.length === grants.length) return;
      tx.update(ref, { tabGrants: remaining, 'metadata.updatedAt': FieldValue.serverTimestamp() });
    });
    return { uid };
  }

  async function lookup({ email }) {
    requireValue(typeof email === 'string' && email.trim().length > 0, 'Email required');
    try {
      return { uid: (await auth.getUserByEmail(email.trim())).uid };
    } catch (error) {
      if (error.code === 'auth/user-not-found') throw new RequestError(404, 'User not found');
      throw error;
    }
  }

  return { register, ensureProfile, grant, claimActivation, revoke, lookup };
}
