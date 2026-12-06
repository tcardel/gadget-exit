/**
 * Gadget shopify-client adapter — gives ported services the same surface they
 * were written against (`shopify.graphql(query, variables)`) backed by the
 * shop's offline token via adminGraphql().
 */
import { eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { shops } from "../../db/schema";
import type { Env } from "../../env";
import { adminGraphql } from "./admin";

export interface ShopifyClient {
  graphql<T = any>(
    query: string,
    variables?: Record<string, unknown>
  ): Promise<T>;
}

export function shopifyClientFor(
  shop: {
    id?: number;
    myshopifyDomain: string;
    accessToken: string | null;
    accessTokenExpiresAt?: Date | null;
    refreshToken?: string | null;
  },
  opts?: { db?: Db; env?: Env }
): ShopifyClient {
  return {
    graphql: (query, variables) =>
      adminGraphql(shop, query, variables, { db: opts?.db, env: opts?.env }),
  };
}

/** Load a shop row and return a client — the `connections.shopify.forShopId` analogue. */
export async function shopifyClientForShopId(
  db: Db,
  shopId: number,
  env?: Env
): Promise<ShopifyClient> {
  const shop = await db.query.shops.findFirst({
    where: eq(shops.id, shopId),
  });
  if (!shop?.accessToken && !shop?.refreshToken) {
    throw new Error(`No credentials for shop ${shopId}`);
  }
  return shopifyClientFor(shop, { db, env });
}
