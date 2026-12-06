/**
 * Expiring-token support — Gadget/Shopify already issue ~24h access tokens
 * backed by ~90d refresh tokens (shprt_). Imported shops carry both; our own
 * managed-install provisions get non-expiring offline tokens so expiry cols
 * stay null and this is a no-op for them.
 *
 * Shopify ROTATES the refresh token on each grant use — always persist the
 * returned one or the chain breaks.
 */
import { eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { shops } from "../../db/schema";
import type { Env } from "../../env";

const REFRESH_MARGIN_MS = 5 * 60 * 1000; // refresh when <5min left

export function tokenNeedsRefresh(shop: {
  accessToken: string | null;
  accessTokenExpiresAt: Date | null;
  refreshToken: string | null;
}) {
  if (!shop.refreshToken) return false; // managed-install offline token — no expiry
  return (
    !shop.accessToken ||
    !shop.accessTokenExpiresAt ||
    shop.accessTokenExpiresAt.getTime() < Date.now() + REFRESH_MARGIN_MS
  );
}

/** Return a valid access token, running the refresh grant when needed. */
export async function ensureAccessToken(
  db: Db,
  env: Env,
  shop: {
    id: number;
    myshopifyDomain: string;
    accessToken: string | null;
    accessTokenExpiresAt: Date | null;
    refreshToken: string | null;
  }
): Promise<string> {
  if (!tokenNeedsRefresh(shop)) {
    if (!shop.accessToken) throw new Error(`No access token for ${shop.myshopifyDomain}`);
    return shop.accessToken;
  }

  const res = await fetch(
    `https://${shop.myshopifyDomain}/admin/oauth/access_token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: env.SHOPIFY_API_KEY,
        client_secret: env.SHOPIFY_API_SECRET,
        grant_type: "refresh_token",
        refresh_token: shop.refreshToken,
      }),
    }
  );
  const data = (await res.json().catch(() => null)) as {
    access_token?: string;
    expires_in?: number;
    refresh_token?: string;
    refresh_token_expires_in?: number;
    errors?: unknown;
  } | null;
  if (!res.ok || !data?.access_token) {
    throw new Error(
      `Token refresh failed for ${shop.myshopifyDomain}: ${res.status} ${JSON.stringify(data)}`
    );
  }

  const accessTokenExpiresAt = data.expires_in
    ? new Date(Date.now() + data.expires_in * 1000)
    : null;
  const refreshToken = data.refresh_token ?? shop.refreshToken; // rotated? persist it
  const refreshTokenExpiresAt = data.refresh_token_expires_in
    ? new Date(Date.now() + data.refresh_token_expires_in * 1000)
    : undefined;

  await db
    .update(shops)
    .set({
      accessToken: data.access_token,
      accessTokenExpiresAt,
      refreshToken,
      ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
      updatedAt: new Date(),
    })
    .where(eq(shops.id, shop.id));

  shop.accessToken = data.access_token;
  shop.accessTokenExpiresAt = accessTokenExpiresAt;
  shop.refreshToken = refreshToken;
  return data.access_token;
}
