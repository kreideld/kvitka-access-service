import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { createAccessService, RequestError } from './access.js';
import { offers, parseActivationParams } from './public/activation-params.js';

const { FIREBASE_PROJECT_ID, SERVICE_TOKEN, HOST = '127.0.0.1', PORT = '8080' } = process.env;
if (!FIREBASE_PROJECT_ID || !SERVICE_TOKEN || !/^[a-f0-9]{64}$/.test(SERVICE_TOKEN)) {
  throw new Error('Set FIREBASE_PROJECT_ID and SERVICE_TOKEN (64 lowercase hex characters)');
}
// A relative GOOGLE_APPLICATION_CREDENTIALS path resolves against the project root,
// so the service works no matter which directory it is launched from.
if (process.env.GOOGLE_APPLICATION_CREDENTIALS && !isAbsolute(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
  process.env.GOOGLE_APPLICATION_CREDENTIALS = resolve(
    dirname(fileURLToPath(import.meta.url)),
    process.env.GOOGLE_APPLICATION_CREDENTIALS,
  );
}
const app = initializeApp({ projectId: FIREBASE_PROJECT_ID, credential: applicationDefault() });
const auth = getAuth(app);
const service = createAccessService({ auth, db: getFirestore(app) });

async function grantOffer({ offer, uid, expiresAt }, key) {
  const selected = offers.get(offer);
  if (!selected) throw new RequestError(400, 'Unknown offer');
  return service.grant({ uid, scope: selected.scope, expiresAt, productId: selected.label }, key);
}

const routes = new Map([
  ['/v1/users/register', service.register],
  ['/v1/users/lookup', service.lookup],
  ['/v1/access/grant', service.grant],
  ['/v1/offers/grant', grantOffer],
  ['/v1/access/revoke', service.revoke],
]);
const digest = (value) => createHash('sha256').update(value).digest();
const expected = digest('Bearer ' + SERVICE_TOKEN);

const publicFiles = new Map([
  ['/activate', ['activate.html', 'text/html']],
  ['/activate.js', ['activate.js', 'text/javascript']],
  ['/activation-params.js', ['activation-params.js', 'text/javascript']],
  ['/activate.css', ['activate.css', 'text/css']],
]);
const invalidTokenCodes = new Set([
  'auth/argument-error', 'auth/invalid-id-token', 'auth/id-token-expired',
  'auth/id-token-revoked', 'auth/user-disabled', 'auth/user-not-found',
]);

// Buyer routes trust a freshly verified Firebase ID token instead of the
// service bearer token; only email/password sessions may activate access.
async function verifyBuyer(req) {
  const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
  if (!token) throw new RequestError(401, 'Sign-in required');
  let identity;
  try {
    identity = await auth.verifyIdToken(token, true);
  } catch (error) {
    if (invalidTokenCodes.has(error.code)) throw new RequestError(401, 'Sign in again');
    throw error;
  }
  if (!identity.email || identity.firebase.sign_in_provider !== 'password') {
    throw new RequestError(403, 'Email and password sign-in required');
  }
  return identity;
}

async function readJsonBody(req, res) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new RequestError(415, 'Use application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8192) {
      res.setHeader('Connection', 'close');
      throw new RequestError(413, 'Request too large');
    }
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new RequestError(400, 'Invalid JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, 'Expected a JSON object');
  return body;
}

const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  try {
    const url = new URL(req.url, 'http://localhost');
    const asset = publicFiles.get(url.pathname);
    if (req.method === 'GET' && asset) {
      const [name, type] = asset;
      const content = await readFile(new URL('./public/' + name, import.meta.url));
      res.writeHead(200, {
        'Content-Type': type + '; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
      });
      return res.end(content);
    }
    if (req.method === 'GET' && url.pathname === '/v1/offers/claim') {
      // Availability probe: the checkout page expects 2xx once the origin is
      // set — keep the local integration contract identical to the Worker's.
      return send(200, { ok: true, service: 'kvitka-access' });
    }
    if (req.method === 'POST' && url.pathname === '/v1/account/profile') {
      const identity = await verifyBuyer(req);
      return send(200, await service.ensureProfile({ uid: identity.uid, email: identity.email }));
    }
    if (req.method === 'POST' && url.pathname === '/v1/offers/claim') {
      const identity = await verifyBuyer(req);
      const body = await readJsonBody(req, res);
      const parsed = parseActivationParams(new URLSearchParams({
        offer: typeof body.offer === 'string' ? body.offer : '',
        duration: typeof body.duration === 'string' ? body.duration : '',
      }));
      if (!parsed) throw new RequestError(400, 'Unknown activation link');
      const selected = offers.get(parsed.offer);
      return send(200, await service.claimActivation({
        uid: identity.uid, email: identity.email,
        offer: parsed.offer, duration: parsed.duration,
        label: selected.label, scope: selected.scope,
      }));
    }
    if (!timingSafeEqual(expected, digest(req.headers.authorization ?? ''))) {
      throw new RequestError(401, 'Unauthorized');
    }
    const handler = routes.get(req.url);
    if (req.method !== 'POST' || !handler) throw new RequestError(404, 'Route not found');
    const key = req.headers['idempotency-key'];
    if ((handler === service.register || handler === service.grant || handler === grantOffer) &&
        (typeof key !== 'string' || !/^[a-zA-Z0-9_.:-]{16,200}$/.test(key))) {
      throw new RequestError(400, 'A valid Idempotency-Key header is required');
    }
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      throw new RequestError(415, 'Use application/json');
    }
    const body = await readJsonBody(req, res);
    send(200, await handler(body, key));
  } catch (error) {
    if (error instanceof RequestError) return send(error.status, { error: error.message });
    if (['auth/invalid-email', 'auth/invalid-password', 'auth/invalid-display-name', 'auth/weak-password'].includes(error.code)) {
      return send(400, { error: 'Firebase rejected the account details' });
    }
    console.error('Request failed', error.code ?? error.name);
    send(500, { error: 'Operation failed' });
  }
});
server.listen(Number(PORT), HOST, () => console.log('Kvitka Access Service listening'));
