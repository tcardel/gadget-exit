/**
 * Plan status read live from Shopify (replaces the Gadget-synced
 * shopifyAppSubscription model + api/lib/subscription.js).
 *
 * Single-plan app: any ACTIVE subscription grants full access. The plan
 * handle is the first whitespace token of the subscription name, lowercased —
 * same rule the Gadget version used.
 */
import type { Db } from "../db/client";
import type { Env } from "../env";
import { shopifyClientFor } from "../lib/shopify/client";

type ShopRow = {
  id: number;
  myshopifyDomain: string;
  accessToken: string | null;
  accessTokenExpiresAt: Date | null;
  refreshToken: string | null;
};

export interface SubscriptionStatus {
  plan: string | null;
  hasSubscription: boolean;
  source: "shopify_subscription" | "no_subscription" | "billing_exempt";
}

function isExempt(env: Env, domain: string) {
  return (env.BILLING_EXEMPT_STORE_DOMAINS ?? "")
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean)
    .includes(domain.toLowerCase());
}

export async function getShopSubscription(
  db: Db,
  env: Env,
  shop: ShopRow
): Promise<SubscriptionStatus> {
  if (isExempt(env, shop.myshopifyDomain)) {
    return { plan: "exempt", hasSubscription: true, source: "billing_exempt" };
  }

  const data = await shopifyClientFor(shop, { db, env }).graphql<{
    currentAppInstallation: {
      activeSubscriptions: { name: string; status: string }[];
    };
  }>(`{ currentAppInstallation { activeSubscriptions { name status } } }`);

  const active = data.currentAppInstallation.activeSubscriptions.find(
    (s) => s.status === "ACTIVE"
  );
  const plan = active?.name?.trim().toLowerCase().split(/\s+/)[0] || null;
  return {
    plan,
    hasSubscription: Boolean(plan),
    source: plan ? "shopify_subscription" : "no_subscription",
  };
}
