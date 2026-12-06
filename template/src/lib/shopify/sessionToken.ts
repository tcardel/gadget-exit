/**
 * App Bridge session token (JWT) verification — HS256, signed with
 * SHOPIFY_API_SECRET. Replaces Gadget's shopify-app-users role auth.
 */

const enc = new TextEncoder();

function b64url(input: string): Uint8Array {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export interface SessionClaims {
  iss: string; // https://{shop}.myshopify.com/admin
  dest: string; // https://{shop}.myshopify.com
  aud: string; // api key
  sub: string;
  exp: number;
  nbf: number;
  iat: number;
  sid: string;
}

export async function verifySessionToken(
  token: string,
  apiKey: string,
  apiSecret: string
): Promise<SessionClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;

  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    b64url(parts[2]),
    enc.encode(`${parts[0]}.${parts[1]}`)
  );
  if (!valid) return null;

  const claims = JSON.parse(
    new TextDecoder().decode(b64url(parts[1]))
  ) as SessionClaims;

  const now = Math.floor(Date.now() / 1000);
  if (claims.exp <= now || claims.nbf > now) return null;
  if (claims.aud !== apiKey) return null;
  if (!claims.dest?.endsWith(".myshopify.com")) return null;

  return claims;
}

/** Extract "shop.myshopify.com" from claims.dest. */
export function shopFromClaims(claims: SessionClaims): string {
  return new URL(claims.dest).host;
}
