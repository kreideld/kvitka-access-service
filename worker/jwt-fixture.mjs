// Shared RSA/WebCrypto fixtures for the token-verification tests. A real
// keypair is generated once per process; the public half becomes a JWKS entry
// and tokens are signed with the private half, so the tests exercise the exact
// RSASSA-PKCS1-v1_5 path the Worker uses in production — no mocking of the
// verifier itself.
const keyPairPromise = crypto.subtle.generateKey(
  {
    name: 'RSASSA-PKCS1-v1_5',
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: 'SHA-256',
  },
  true,
  ['sign', 'verify'],
);

export function base64urlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export async function signToken(payload, { alg = 'RS256', kid = 'test-key' } = {}) {
  const { privateKey } = await keyPairPromise;
  const head = base64urlJson({ typ: 'JWT', alg, ...(kid ? { kid } : {}) });
  const body = base64urlJson(payload);
  const signature = new Uint8Array(await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    privateKey,
    new TextEncoder().encode(`${head}.${body}`),
  ));
  return `${head}.${body}.${Buffer.from(signature).toString('base64url')}`;
}

export async function jwksResponse() {
  const { publicKey } = await keyPairPromise;
  const jwk = await crypto.subtle.exportKey('jwk', publicKey);
  return Response.json(
    { keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] },
    { headers: { 'cache-control': 'public, max-age=3600' } },
  );
}

// A PKCS#8 PEM the Google auth layer can import, minted from the same keypair.
export async function serviceAccountPem() {
  const { privateKey } = await keyPairPromise;
  const der = Buffer.from(await crypto.subtle.exportKey('pkcs8', privateKey)).toString('base64');
  return `-----BEGIN PRIVATE KEY-----\n${(der.match(/.{1,64}/g) ?? []).join('\n')}\n-----END PRIVATE KEY-----\n`;
}
