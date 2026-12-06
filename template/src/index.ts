/**
 * __APP_NAME__ — Cloudflare Worker entry (replaces the Gadget app).
 *
 * Auth: Shopify managed installation (token exchange). No OAuth routes.
 *
 *   GET  /health      liveness
 *   POST /webhooks    Shopify webhooks -> HMAC -> queue -> 200
 *   /proxy/*          app proxy routes (verify with verifyAppProxySignature)
 *   /api/*            session-token-authenticated admin API (your app routes)
 *   /ops/*            OPS_TOKEN-authenticated cutover tooling (used by migrate.mjs)
 *   (assets)          embedded SPA (web/dist)
 *
 * Port each Gadget action / route / model read to an /api route below.
 */
import { Hono } from "hono";
import { eq, lt } from "drizzle-orm";
import { createDb, type Db } from "./db/client";
import { shops, webhookEvents } from "./db/schema";
import type { Env } from "./env";
import { timingSafeEqual, verifyWebhookHmac } from "./lib/shopify/hmac";
import { ensureAccessToken, tokenNeedsRefresh } from "./lib/shopify/refresh";
import { provisionShop } from "./lib/shopify/tokenExchange";
import { shopFromClaims, verifySessionToken } from "./lib/shopify/sessionToken";
import { handleQueue, type QueueEnvelope } from "./queue/consumer";
import { getShopSubscription } from "./services/subscription";
import opsRoutes from "./routes/ops";

type Vars = { shopId: number; shopDomain: string };
const app = new Hono<{ Bindings: Env; Variables: Vars }>();

app.get("/health", (c) => c.json({ ok: true, service: "__APP__", env: c.env.APP_ENV ?? "development" }));

// --- Webhooks ---------------------------------------------------------------
app.post("/webhooks", async (c) => {
  const rawBody = await c.req.text();
  const valid = await verifyWebhookHmac(rawBody, c.req.header("X-Shopify-Hmac-Sha256"), c.env.SHOPIFY_API_SECRET);
  if (!valid) return c.text("Unauthorized", 401);

  await c.env.SHOPIFY_WEBHOOK_QUEUE.send({
    kind: "webhook",
    webhookId: c.req.header("X-Shopify-Webhook-Id") ?? crypto.randomUUID(),
    topic: c.req.header("X-Shopify-Topic") ?? "",
    shop: c.req.header("X-Shopify-Shop-Domain") ?? "",
    apiVersion: c.req.header("X-Shopify-API-Version"),
    payload: JSON.parse(rawBody),
    receivedAt: new Date().toISOString(),
  } satisfies QueueEnvelope);
  return c.text("OK", 200);
});

// --- App proxy ---------------------------------------------------------------
// Example:
// app.post("/proxy/thing", async (c) => {
//   const url = new URL(c.req.url);
//   if (!(await verifyAppProxySignature(url.search.slice(1), c.env.SHOPIFY_API_SECRET)))
//     return c.json({ message: "Invalid signature" }, 401);
//   const shopDomain = url.searchParams.get("shop")!; // trust ONLY the signed param
//   ...
// });

// --- Cutover tooling ---------------------------------------------------------
app.use("/ops/*", async (c, next) => {
  const token = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  if (!c.env.OPS_TOKEN || !timingSafeEqual(token, c.env.OPS_TOKEN)) return c.json({ error: "Unauthorized" }, 401);
  await next();
});
app.route("/ops", opsRoutes);

// --- Embedded-app API ----------------------------------------------------------
app.use("/api/*", async (c, next) => {
  const token = c.req.header("Authorization")?.replace(/^Bearer\s+/i, "");
  if (!token) return c.json({ error: "Missing session token" }, 401);

  const claims = await verifySessionToken(token, c.env.SHOPIFY_API_KEY, c.env.SHOPIFY_API_SECRET);
  if (!claims) {
    c.header("X-Shopify-Retry-Invalid-Session-Request", "1");
    return c.json({ error: "Invalid session token" }, 401);
  }

  const shopDomain = shopFromClaims(claims);
  const db = createDb(c.env);
  let shop = await db.query.shops.findFirst({ where: eq(shops.myshopifyDomain, shopDomain) });

  // Self-heal: imported shops whose refresh chain is dead get a fresh
  // offline token via token exchange the moment the merchant opens the app.
  let needsProvision = !shop?.accessToken && !shop?.refreshToken;
  if (shop && !needsProvision && tokenNeedsRefresh(shop)) {
    try {
      await ensureAccessToken(db, c.env, shop);
    } catch (err) {
      console.warn(`refresh failed for ${shopDomain}, re-provisioning`, err);
      needsProvision = true;
    }
  }
  if (!shop || shop.state !== "installed" || needsProvision) {
    try {
      shop = await provisionShop(c.env, shopDomain, token, db);
    } catch (err) {
      console.error(`Provisioning failed for ${shopDomain}:`, err);
      return c.json({ error: "Could not provision shop" }, 502);
    }
    // Hook: re-queue app work that got stuck while the shop had no token.
  }

  c.set("shopId", shop!.id);
  c.set("shopDomain", shopDomain);
  await next();
});

export async function currentShop(db: Db, shopId: number) {
  const shop = await db.query.shops.findFirst({ where: eq(shops.id, shopId) });
  if (!shop) throw new Error(`shop ${shopId} vanished`);
  return shop;
}

/** Replaces useFindFirst(api.shopifyShop). */
app.get("/api/shop", async (c) => {
  const s = await currentShop(createDb(c.env), c.get("shopId"));
  return c.json({
    id: String(s.id),
    name: s.name,
    email: s.email,
    domain: s.domain,
    myshopifyDomain: s.myshopifyDomain,
    settings: s.settings,
  });
});

/** Static config the SPA used to get from GADGET_PUBLIC_* env vars. */
app.get("/api/config", (c) => c.json({ appHandle: c.env.SHOPIFY_APP_HANDLE, proxySubpath: c.env.PROXY_SUBPATH }));

/** Live App Pricing subscription. */
app.get("/api/subscription", async (c) => {
  const db = createDb(c.env);
  return c.json(await getShopSubscription(db, c.env, await currentShop(db, c.get("shopId"))));
});

// Your app routes here. Admin API calls:
//   shopifyClientFor(shop, { db, env: c.env }).graphql(query, vars)
// (pass the SAME shop object to every call in a request — refresh tokens rotate).

app.onError((err, c) => {
  console.error(err, (err as any).cause ?? "");
  return c.json({ error: "Internal Server Error" }, 500);
});

// SPA fallback.
app.get("*", (c) => (c.env.ASSETS ? c.env.ASSETS.fetch(c.req.raw) : c.text("Not found", 404)));

export default {
  fetch: app.fetch,
  queue: handleQueue,
  scheduled: async (_event, env, ctx) => {
    const db = createDb(env);
    ctx.waitUntil(
      (async () => {
        // Hook: sweep/retry app jobs here.
        await db
          .delete(webhookEvents)
          .where(lt(webhookEvents.receivedAt, new Date(Date.now() - 30 * 24 * 3600 * 1000)));
      })()
    );
  },
} satisfies ExportedHandler<Env, QueueEnvelope>;
