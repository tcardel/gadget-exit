/**
 * Shopify managed installation — token exchange.
 *
 * No OAuth redirect flow exists. Shopify installs the app, App Bridge sends
 * a session-token JWT on every request, and we exchange it for a permanent
 * offline access token on first sight of a shop.
 */
import { eq } from "drizzle-orm";
import { createDb, type Db } from "../../db/client";
import { shops } from "../../db/schema";
import type { Env } from "../../env";
import { adminGraphql } from "./admin";

interface TokenExchangeResponse {
  access_token: string;
  scope: string;
}

/** Exchange an App Bridge session token for an offline access token. */
export async function exchangeOfflineToken(
  env: Env,
  shopDomain: string,
  sessionToken: string
): Promise<TokenExchangeResponse> {
  const res = await fetch(`https://${shopDomain}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.SHOPIFY_API_KEY,
      client_secret: env.SHOPIFY_API_SECRET,
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: sessionToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      requested_token_type:
        "urn:shopify:params:oauth:token-type:offline-access-token",
    }),
  });
  if (!res.ok) {
    throw new Error(`Token exchange ${res.status}: ${await res.text()}`);
  }
  return (await res.json()) as TokenExchangeResponse;
}

/**
 * Provision (or re-provision on reinstall) a shop: token exchange -> fetch
 * shop identity -> upsert. Called when a valid session token arrives for a
 * shop that has no stored access token (first open, reinstall, or a stub row
 * created by an early webhook).
 */
export async function provisionShop(
  env: Env,
  shopDomain: string,
  sessionToken: string,
  db: Db = createDb(env)
) {
  const { access_token, scope } = await exchangeOfflineToken(
    env,
    shopDomain,
    sessionToken
  );

  const data = await adminGraphql<{
    shop: {
      id: string;
      myshopifyDomain: string;
      primaryDomain: { host: string } | null;
      name: string;
      email: string | null;
      contactEmail: string | null;
      plan: { displayName: string } | null;
      ianaTimezone: string | null;
      currencyCode: string | null;
      createdAt: string;
      updatedAt: string;
    };
  }>(
    { myshopifyDomain: shopDomain, accessToken: access_token },
    `{
      shop {
        id myshopifyDomain name email contactEmail
        primaryDomain { host }
        plan { displayName }
        ianaTimezone currencyCode
        createdAt updatedAt
      }
    }`
  );

  const record = {
    shopifyId: data.shop.id.replace("gid://shopify/Shop/", ""),
    myshopifyDomain: data.shop.myshopifyDomain,
    domain: data.shop.primaryDomain?.host ?? null,
    accessToken: access_token,
    // Token exchange mints a non-expiring offline token. Clear any imported
    // Gadget refresh chain, otherwise ensureAccessToken() keeps trying the
    // old (possibly dead) shprt_ instead of using this token.
    accessTokenExpiresAt: null,
    refreshToken: null,
    refreshTokenExpiresAt: null,
    scope,
    state: "installed",
    uninstalledAt: null,
    name: data.shop.name,
    email: data.shop.email ?? data.shop.contactEmail,
    shopOwner: null,
    planDisplayName: data.shop.plan?.displayName ?? null,
    primaryLocale: null,
    ianaTimezone: data.shop.ianaTimezone,
    currency: data.shop.currencyCode,
    shopifyCreatedAt: new Date(data.shop.createdAt),
    shopifyUpdatedAt: new Date(data.shop.updatedAt),
    updatedAt: new Date(),
  };

  const [shop] = await db
    .insert(shops)
    .values({ ...record, createdAt: new Date() })
    .onConflictDoUpdate({ target: shops.myshopifyDomain, set: record })
    .returning();

  // App-specific first-install side effects (welcome email, default data,
  // Slack notice…) go here — port them from Gadget's shopifyShop install/reinstall actions.

  return shop;
}
