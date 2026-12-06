/**
 * Cloudflare bindings + secrets available to the Worker.
 * Keep in sync with wrangler.jsonc and `wrangler secret` entries.
 */
export interface Env {
  // Bindings
  SHOPIFY_WEBHOOK_QUEUE: Queue;
  HYPERDRIVE?: Hyperdrive;
  ASSETS?: Fetcher;

  // Vars (wrangler.jsonc)
  /** Shopify App Pricing handle (admin.shopify.com/store/x/charges/<handle>/pricing_plans). */
  SHOPIFY_APP_HANDLE: string;
  /** App proxy subpath (storefront /<prefix>/<subpath>/...), if the app has one. */
  PROXY_SUBPATH?: string;
  APP_ENV?: string;

  // Secrets / .dev.vars
  DATABASE_URL?: string;
  SHOPIFY_API_KEY: string;
  SHOPIFY_API_SECRET: string;
  /** Comma-separated myshopify domains treated as subscribed (dev/test stores). */
  BILLING_EXEMPT_STORE_DOMAINS?: string;
  /** Bearer token for /ops/* (cutover tooling). Unset = /ops disabled. */
  OPS_TOKEN?: string;
}
