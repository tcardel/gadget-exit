/**
 * Cutover tooling — Bearer OPS_TOKEN (see index.ts). Runs through the same
 * token/refresh code the app uses, so a green /ops/shops means the real
 * runtime path works for every shop.
 *
 *   GET  /ops/shops[?domain=x]            verify token, plan, leftover webhooks
 *   POST /ops/cleanup-webhooks[?domain=x] delete shop-level webhook
 *        { dryRun?: boolean,               subscriptions whose callback
 *          match?: string }                contains `match` (default "gadget.app")
 *
 * Why cleanup is needed: Gadget registers webhooks per shop via the Admin
 * API. Those are NOT replaced by the TOML subscriptions — they keep firing at
 * gadget.app after cutover until deleted.
 */
import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { createDb } from "../db/client";
import { shops } from "../db/schema";
import type { Env } from "../env";
import { shopifyClientFor } from "../lib/shopify/client";
import { getShopSubscription } from "../services/subscription";

const ops = new Hono<{ Bindings: Env }>();

type Hook = { id: string; topic: string; uri: string };

async function listWebhooks(client: ReturnType<typeof shopifyClientFor>) {
  const hooks: Hook[] = [];
  let after: string | null = null;
  do {
    const data: any = await client.graphql(
      `query($after: String) {
        webhookSubscriptions(first: 100, after: $after) {
          pageInfo { hasNextPage endCursor }
          nodes { id topic uri }
        }
      }`,
      { after }
    );
    hooks.push(...data.webhookSubscriptions.nodes);
    after = data.webhookSubscriptions.pageInfo.hasNextPage ? data.webhookSubscriptions.pageInfo.endCursor : null;
  } while (after);
  return hooks;
}

async function installedShops(env: Env, domain?: string) {
  const db = createDb(env);
  const rows = await db.query.shops.findMany({
    where: and(eq(shops.state, "installed"), domain ? eq(shops.myshopifyDomain, domain) : undefined),
  });
  return { db, rows };
}

ops.get("/shops", async (c) => {
  const { db, rows } = await installedShops(c.env, c.req.query("domain"));
  const results = [];
  for (const shop of rows) {
    const r: Record<string, unknown> = {
      domain: shop.myshopifyDomain,
      credential: shop.refreshToken ? "imported-refresh-chain" : shop.accessToken ? "offline-token" : "none",
    };
    try {
      const client = shopifyClientFor(shop, { db, env: c.env });
      const data = await client.graphql<{ shop: { name: string } }>(`{ shop { name } }`);
      r.tokenOk = true;
      r.name = data.shop.name;
      r.plan = (await getShopSubscription(db, c.env, shop)).plan;
      const hooks = await listWebhooks(client);
      r.gadgetWebhooks = hooks.filter((h) => h.uri.includes("gadget.app")).map((h) => `${h.topic} -> ${h.uri}`);
      r.otherShopWebhooks = hooks.filter((h) => !h.uri.includes("gadget.app")).length;
    } catch (err) {
      r.tokenOk = false;
      r.error = String(err).slice(0, 300);
    }
    results.push(r);
  }
  const failed = results.filter((r) => !r.tokenOk).length;
  return c.json({ total: results.length, failed, shops: results });
});

ops.post("/cleanup-webhooks", async (c) => {
  const body = await c.req.json<{ dryRun?: boolean; match?: string }>().catch(() => ({}) as any);
  const dryRun = body.dryRun !== false; // default: dry run
  const match = body.match || "gadget.app";
  const { db, rows } = await installedShops(c.env, c.req.query("domain"));
  const results = [];
  for (const shop of rows) {
    try {
      const client = shopifyClientFor(shop, { db, env: c.env });
      const targets = (await listWebhooks(client)).filter((h) => h.uri.includes(match));
      const deleted: string[] = [];
      const errors: string[] = [];
      for (const h of targets) {
        if (dryRun) continue;
        const res: any = await client.graphql(
          `mutation($id: ID!) { webhookSubscriptionDelete(id: $id) { deletedWebhookSubscriptionId userErrors { message } } }`,
          { id: h.id }
        );
        const errs = res.webhookSubscriptionDelete.userErrors;
        if (errs.length) errors.push(`${h.topic}: ${errs.map((e: any) => e.message).join("; ")}`);
        else deleted.push(h.topic);
      }
      results.push({ domain: shop.myshopifyDomain, matched: targets.map((h) => h.topic), deleted, errors });
    } catch (err) {
      results.push({ domain: shop.myshopifyDomain, error: String(err).slice(0, 300) });
    }
  }
  return c.json({ dryRun, match, shops: results });
});

export default ops;
