/**
 * Drizzle schema (Neon Postgres).
 *
 * `shops` and `webhook_events` are platform tables used by src/lib/shopify,
 * the import scripts and /ops — keep their columns. Add app-specific shop
 * columns at the bottom of `shops`, and one table per live Gadget model below
 * (see GADGET-EXIT.md §3 for the Gadget → Drizzle type map).
 */
import { pgTable, text, bigserial, boolean, jsonb, timestamp, index, uniqueIndex } from "drizzle-orm/pg-core";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
};

// ---------------------------------------------------------------- shops ----
export const shops = pgTable(
  "shops",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** Gadget shopifyShop.id (= Shopify shop id) for imported shops. */
    gadgetId: text("gadget_id"),
    shopifyId: text("shopify_id"),
    myshopifyDomain: text("myshopify_domain").notNull(),
    domain: text("domain"),
    // -- credentials --
    accessToken: text("access_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshToken: text("refresh_token"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scope: text("scope"),
    state: text("state").notNull().default("installed"), // installed | uninstalled
    uninstalledAt: timestamp("uninstalled_at", { withTimezone: true }),
    // -- shop fields --
    name: text("name"),
    email: text("email"),
    shopOwner: text("shop_owner"),
    planName: text("plan_name"),
    planDisplayName: text("plan_display_name"),
    primaryLocale: text("primary_locale"),
    ianaTimezone: text("iana_timezone"),
    currency: text("currency"),
    shopifyCreatedAt: timestamp("shopify_created_at", { withTimezone: true }),
    shopifyUpdatedAt: timestamp("shopify_updated_at", { withTimezone: true }),
    // -- app fields (Gadget shopifyShop custom fields) --
    settings: jsonb("settings"),
    testShop: boolean("test_shop"),
    ...timestamps,
  },
  (t) => [uniqueIndex("shops_myshopify_domain_idx").on(t.myshopifyDomain)]
);

// ------------------------------------------------------- webhook_events ----
/** Idempotency for at-least-once webhook delivery (X-Shopify-Webhook-Id). */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: text("id").primaryKey(),
    topic: text("topic").notNull(),
    shopDomain: text("shop_domain"),
    status: text("status").notNull().default("processing"), // processing|completed|failed
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => [index("webhook_events_received_idx").on(t.receivedAt)]
);

// --------------------------------------------------------- app models ----
// Example:
//
// export const widgets = pgTable("widgets", {
//   id: bigserial("id", { mode: "number" }).primaryKey(),   // keeps the Gadget id on import
//   shopId: bigint("shop_id", { mode: "number" }).notNull().references(() => shops.id, { onDelete: "cascade" }),
//   title: text("title"),
//   ...timestamps,
// });
