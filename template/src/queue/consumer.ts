/**
 * Queue consumer — Shopify webhooks (+ your app's background jobs).
 * Producer: src/index.ts (POST /webhooks, cron, app routes).
 */
import { eq } from "drizzle-orm";
import { createDb, type Db } from "../db/client";
import { shops, webhookEvents } from "../db/schema";
import type { Env } from "../env";

export interface WebhookMessage {
  webhookId: string;
  topic: string;
  shop: string; // X-Shopify-Shop-Domain
  apiVersion?: string;
  payload: Record<string, any>;
  receivedAt: string;
}

/** Add app job kinds here, e.g. `| { kind: "send_email"; id: number }`. */
export type QueueEnvelope = { kind: "webhook" } & WebhookMessage;

type Handler = (msg: WebhookMessage, env: Env, db: Db) => Promise<void>;

/**
 * One handler per webhook topic in the TOMLs. Payloads are REST snake_case.
 * Handlers must be idempotent (duplicate deliveries are deduped, retries are not).
 */
const handlers: Record<string, Handler> = {
  "app/uninstalled": async (msg, _env, db) => {
    await db
      .update(shops)
      .set({
        state: "uninstalled",
        uninstalledAt: new Date(),
        accessToken: null,
        accessTokenExpiresAt: null,
        refreshToken: null,
        refreshTokenExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(eq(shops.myshopifyDomain, msg.shop));
  },

  "shop/update": async (msg, _env, db) => {
    const p = msg.payload;
    await db
      .update(shops)
      .set({
        name: p.name,
        email: p.email,
        domain: p.domain,
        planName: p.plan_name,
        planDisplayName: p.plan_display_name,
        shopOwner: p.shop_owner,
        primaryLocale: p.primary_locale,
        ianaTimezone: p.iana_timezone,
        currency: p.currency,
        updatedAt: new Date(),
      })
      .where(eq(shops.myshopifyDomain, msg.shop));
  },

  // --- GDPR (compliance_topics) ---
  "customers/data_request": async (msg) => {
    console.log("GDPR customers/data_request", msg.shop, msg.payload?.customer?.id);
  },
  "customers/redact": async () => {
    // Delete/anonymise this customer's rows in your app tables
    // (msg.payload.customer.{id,email}, scoped to the shop).
  },
  "shop/redact": async (msg, _env, db) => {
    // 48h after uninstall. FK cascades remove the shop's app rows.
    await db.delete(shops).where(eq(shops.myshopifyDomain, msg.shop));
  },
};

async function handleWebhook(msg: WebhookMessage, env: Env, db: Db) {
  const inserted = await db
    .insert(webhookEvents)
    .values({ id: msg.webhookId, topic: msg.topic, shopDomain: msg.shop })
    .onConflictDoNothing()
    .returning({ id: webhookEvents.id });
  if (!inserted.length) {
    const existing = await db.query.webhookEvents.findFirst({ where: eq(webhookEvents.id, msg.webhookId) });
    if (existing?.status === "completed") return;
  }
  const handler = handlers[msg.topic];
  if (!handler) console.warn(`No handler for webhook topic ${msg.topic}`);
  else await handler(msg, env, db);
  await db
    .update(webhookEvents)
    .set({ status: "completed", completedAt: new Date() })
    .where(eq(webhookEvents.id, msg.webhookId));
}

export async function handleQueue(batch: MessageBatch<QueueEnvelope>, env: Env) {
  const db = createDb(env);
  for (const message of batch.messages) {
    const body = message.body;
    try {
      if (body.kind === "webhook") await handleWebhook(body, env, db);
      message.ack();
    } catch (err) {
      console.error(`queue ${body.kind} failed (attempt ${message.attempts})`, err);
      message.retry({ delaySeconds: Math.min(30 * 4 ** (message.attempts - 1), 3600) });
    }
  }
}
