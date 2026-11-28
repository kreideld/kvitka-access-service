// Firestore REST client — the Workers replacement for firebase-admin/firestore.
// Supports exactly what access.mjs needs: single-doc reads, transactions with
// read-then-commit semantics, creates and masked updates. Timestamps decode to
// Date and document references to FirestoreRef; everything else to plain JS.

const FIRESTORE_ORIGIN = 'https://firestore.googleapis.com/v1';
const FETCH_TIMEOUT = 10_000;

export class FirestoreRef {
  constructor(name) {
    this.name = name;
  }
}

export function encodeValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new Error('Invalid Firestore date');
    return { timestampValue: value.toISOString() };
  }
  if (value instanceof FirestoreRef) return { referenceValue: value.name };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    // NaN/Infinity serialize to null and Google rejects the write outright.
    if (!Number.isFinite(value)) throw new Error('Non-finite Firestore number');
    return Number.isSafeInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encodeValue) } };
  if (typeof value === 'object') return { mapValue: { fields: encodeFields(value) } };
  throw new Error('Unsupported Firestore value: ' + typeof value);
}

export function encodeFields(data) {
  const fields = {};
  for (const [key, value] of Object.entries(data)) fields[key] = encodeValue(value);
  return fields;
}

export function decodeValue(value) {
  const entry = value && typeof value === 'object' && !Array.isArray(value)
    ? Object.entries(value)[0]
    : null;
  if (!entry) throw new Error('Malformed Firestore value');
  const [type, v] = entry;
  switch (type) {
    case 'nullValue': return null;
    case 'booleanValue': case 'doubleValue': case 'stringValue': case 'bytesValue':
    case 'geoPointValue': return v;
    // Decode references to the same class encodeValue consumes, so a
    // read-modify-write round trip keeps the field type. (A raw string here
    // once broke the grant replay comparison against real REST data.)
    case 'referenceValue': return new FirestoreRef(v);
    case 'integerValue': return Number(v);
    case 'timestampValue': return new Date(v);
    case 'arrayValue': return (v.values ?? []).map(decodeValue);
    case 'mapValue': return decodeFields(v.fields ?? {});
    default: return null;
  }
}

export function decodeFields(fields) {
  const data = {};
  for (const [key, value] of Object.entries(fields)) data[key] = decodeValue(value);
  return data;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function readError(response) {
  let detail = '';
  let status = undefined;
  try {
    const body = await response.json();
    detail = body.error?.message ?? '';
    status = body.error?.status;
  } catch {
    detail = await response.text().catch(() => '');
  }
  return Object.assign(new Error(`Firestore ${response.status}: ${detail}`), {
    code: response.status,
    grpcStatus: status,
  });
}

export function createFirestore({ projectId, auth }) {
  const base = `${FIRESTORE_ORIGIN}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents`;
  // Payload-side document names (update.name, referenceValue) are raw resource
  // paths; request URLs percent-encode every segment so a uid containing
  // '?', '#' or '%' cannot corrupt the path or the transaction query string.
  const docPath = (collection, id) =>
    `projects/${projectId}/databases/(default)/documents/${collection}/${id}`;
  const docUrl = (collection, id) =>
    `${FIRESTORE_ORIGIN}/projects/${encodeURIComponent(projectId)}/databases/(default)/documents/` +
    `${encodeURIComponent(collection)}/${encodeURIComponent(id)}`;
  const refName = docPath;

  async function call(url, init, token) {
    const headers = { ...(init.headers ?? {}), Authorization: `Bearer ${token}` };
    if (init.body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(FETCH_TIMEOUT) });
    if (!response.ok) throw await readError(response);
    return response.json();
  }

  async function getDoc(collection, id) {
    const token = await auth.accessToken();
    try {
      const doc = await call(docUrl(collection, id), {}, token);
      return { exists: true, data: decodeFields(doc.fields ?? {}), name: doc.name };
    } catch (error) {
      if (error.code !== 404) throw error;
      return { exists: false, data: null, name: docPath(collection, id) };
    }
  }

  // Releases the pessimistic locks a begun-but-never-committed transaction
  // would otherwise hold until the server timeout.
  async function rollback(transaction, token) {
    await call(`${base}:rollback`, { method: 'POST', body: JSON.stringify({ transaction }) }, token)
      .catch(() => {});
  }

  // Runs work against a Firestore transaction; retried when Google aborts the
  // transaction due to a race. A RequestError from work() is not retried.
  async function runTransaction(work, maxAttempts = 4) {
    const token = await auth.accessToken();
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const begun = await call(
        `${base}:beginTransaction`,
        { method: 'POST', body: JSON.stringify({ options: {} }) },
        token,
      );
      const reads = new Map();
      const writes = [];
      const tx = {
        async getDoc(collection, id) {
          const key = collection + '/' + id;
          if (reads.has(key)) return reads.get(key);
          let result;
          try {
            const doc = await call(
              `${docUrl(collection, id)}?transaction=${encodeURIComponent(begun.transaction)}`,
              {},
              token,
            );
            result = { exists: true, data: decodeFields(doc.fields ?? {}), name: doc.name };
          } catch (error) {
            if (error.code !== 404) throw error;
            result = { exists: false, data: null, name: docPath(collection, id) };
          }
          reads.set(key, result);
          return result;
        },
        // Creates the document, failing the whole transaction if it exists.
        // Created timestamps are concrete dates — REQUEST_TIME transforms on
        // create writes proved unreliable, while update-write transforms
        // (metadata.updatedAt) apply consistently.
        create(collection, id, data) {
          writes.push({
            update: { name: docPath(collection, id), fields: encodeFields(data) },
            currentDocument: { exists: false },
          });
        },
        // spec: { set?, mask?, transforms? } — mask lists the plain-set field
        // paths. Without a mask a REST update replaces the whole document, and
        // the update is an upsert unless the document is required to exist.
        update(collection, id, spec) {
          const write = {
            update: { name: docPath(collection, id), fields: encodeFields(spec.set ?? {}) },
            currentDocument: { exists: true },
          };
          if (spec.mask) write.updateMask = { fieldPaths: spec.mask };
          if (spec.transforms) {
            write.updateTransforms = spec.transforms.map((transform) =>
              ({ fieldPath: transform.fieldPath, setToServerValue: 'REQUEST_TIME' }));
          }
          writes.push(write);
        },
      };
      try {
        const result = await work(tx);
        await call(
          `${base}:commit`,
          { method: 'POST', body: JSON.stringify({ transaction: begun.transaction, writes }) },
          token,
        );
        return result;
      } catch (error) {
        // Roll the attempt back before deciding to retry so a failed
        // transaction never holds document locks; then back off with jitter
        // on contention aborts.
        await rollback(begun.transaction, token);
        const aborted = error.code === 409 || error.grpcStatus === 'ABORTED';
        if (!aborted || attempt === maxAttempts) throw error;
        await sleep(Math.round(50 * 2 ** (attempt - 1) * (1 + Math.random())));
      }
    }
  }

  return { base, refName, getDoc, runTransaction };
}
