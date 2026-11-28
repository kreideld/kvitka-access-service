// Shared helpers for the Cloudflare Workers build. Web APIs only — no Node
// built-ins — so the Worker runs on the free plan without nodejs_compat.

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function requireValue(condition, message) {
  if (!condition) throw new RequestError(400, message);
}

// SHA-256 hex of the JSON-joined fields — the same derivation as the Node
// service's hash(), async because Workers expose crypto.subtle only.
export async function hash(...fields) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(fields)),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Constant-time string comparison for the service bearer digest. Both inputs
// are 64-char hex digests, so the length is public and fixed.
export function timingSafeEqualStrings(a, b) {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
  return diff === 0;
}

export function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
