/**
 * Shopify HMAC verification — all WebCrypto, no Node deps.
 *
 * Two flavours this app needs under managed install:
 *  - Webhooks:        base64(HMAC-SHA256(secret, rawBody)) in X-Shopify-Hmac-Sha256
 *  - App proxy:       hex(HMAC-SHA256(secret, sorted query)) in `signature` param
 *
 * (OAuth callback hmac verification went away with managed install — Shopify
 * never calls a redirect URI, auth is the session-token JWT + token exchange.)
 */

const enc = new TextEncoder();

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function toBase64(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Verify a webhook POST body against X-Shopify-Hmac-Sha256. */
export async function verifyWebhookHmac(
  rawBody: string,
  hmacHeader: string | null | undefined,
  secret: string
): Promise<boolean> {
  if (!hmacHeader) return false;
  const key = await hmacKey(secret);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(rawBody));
  return timingSafeEqual(toBase64(mac), hmacHeader);
}

/**
 * Verify the `signature` param on app-proxy requests.
 *
 * NOT the same construction as the OAuth hmac: Shopify decodes the params,
 * joins repeated keys' values with ",", builds "key=value" strings, sorts
 * them and concatenates with NO separator. hex(HMAC-SHA256(secret, that)).
 */
export async function verifyAppProxySignature(
  rawQuery: string,
  secret: string
): Promise<boolean> {
  const params = new URLSearchParams(rawQuery);
  const provided = params.get("signature");
  if (!provided) return false;
  const grouped = new Map<string, string[]>();
  for (const [k, v] of params) {
    if (k === "signature") continue;
    grouped.set(k, [...(grouped.get(k) ?? []), v]);
  }
  const message = [...grouped]
    .map(([k, vs]) => `${k}=${vs.join(",")}`)
    .sort()
    .join("");
  const key = await hmacKey(secret);
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return timingSafeEqual(toHex(mac), provided);
}
