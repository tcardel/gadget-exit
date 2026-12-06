/** Minimal Shopify Admin GraphQL client for a shop's offline access token. */
import type { Db } from "../../db/client";
import type { Env } from "../../env";
import { ensureAccessToken } from "./refresh";

export interface AdminGraphqlOpts {
  db?: Db;
  env?: Env;
}

const API_VERSION = "2026-04"; // keep in sync with shopify.app.toml api_version

export async function adminGraphql<T = unknown>(
  shop: {
    id?: number;
    myshopifyDomain: string;
    accessToken: string | null;
    accessTokenExpiresAt?: Date | null;
    refreshToken?: string | null;
  },
  query: string,
  variables?: Record<string, unknown>,
  opts?: AdminGraphqlOpts
): Promise<T> {
  // Imported expiring tokens: refresh via stored shprt_ when db+env are given.
  // Pass the SAME object: ensureAccessToken writes the new access token,
  // expiry and ROTATED refresh token back onto it. With a copy, the next call
  // in the same request still sees the old expiry and refreshes again with the
  // already-rotated refresh token -> invalid_grant (and a broken chain).
  if (opts?.db && opts.env && shop.id != null) {
    shop.accessTokenExpiresAt ??= null;
    shop.refreshToken ??= null;
    await ensureAccessToken(opts.db, opts.env, shop as typeof shop & {
      id: number;
      accessTokenExpiresAt: Date | null;
      refreshToken: string | null;
    });
  }
  if (!shop.accessToken) throw new Error(`No access token for ${shop.myshopifyDomain}`);
  const res = await fetch(
    `https://${shop.myshopifyDomain}/admin/api/${API_VERSION}/graphql.json`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": shop.accessToken,
      },
      body: JSON.stringify({ query, variables }),
    }
  );
  if (!res.ok) {
    throw new Error(`Shopify GraphQL ${res.status}: ${await res.text()}`);
  }
  const json = (await res.json()) as { data: T; errors?: { message: string }[] };
  if (json.errors?.length) {
    throw new Error(`Shopify GraphQL errors: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}
