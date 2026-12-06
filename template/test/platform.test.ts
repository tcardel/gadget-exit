/**
 * Platform migration rehearsal, locally: real import scripts, real worker code,
 * real Postgres (PGlite), fake Shopify + fake Gadget. Nothing leaves the machine.
 *
 * Tests run in order and share state — read top to bottom as one cutover.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../src/db/schema";
import { startLocalDb } from "../scripts/localdb.mjs";
import { exportModel, summarizeShops } from "../scripts/gadget-export.mjs";
import {
  API_KEY, API_SECRET, fakeGadget, fakeShopify, sessionToken, webhookHmac,
} from "./fakes";

const run = promisify(execFile);
const CF = resolve(import.meta.dirname, "..");

// One shared DB client for the worker code (the worker makes one per request).
let local: Awaited<ReturnType<typeof startLocalDb>>;
let db: ReturnType<typeof drizzle<typeof schema>>;
vi.mock("../src/db/client", () => ({ createDb: () => db }));

const shopify = fakeShopify();
const GADGET = "https://my-app--development.gadget.app";
const GADGET_KEY = "gadget-system-admin-key";
let gadgetData: Record<string, any[]> = {};

// ---------------------------------------------------------------- harness ---
const queue: any[] = [];
const env: any = {
  SHOPIFY_API_KEY: API_KEY,
  SHOPIFY_API_SECRET: API_SECRET,
  OPS_TOKEN: "ops-secret",
  SHOPIFY_APP_HANDLE: "my-app-development",
  PROXY_SUBPATH: "my-app-dev",
  SHOPIFY_WEBHOOK_QUEUE: { send: async (m: any) => void queue.push(m) },
};
let worker: typeof import("../src/index").default;

async function call(path: string, init: RequestInit = {}) {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} };
  const res = await worker.fetch(new Request(`https://worker.test${path}`, init) as any, env, ctx as any);
  await Promise.all(pending);
  return res;
}
const admin = (shop: string, path: string, init: RequestInit = {}) =>
  call(path, { ...init, headers: { Authorization: `Bearer ${sessionToken(shop)}`, ...(init.headers ?? {}) } });
const ops = (path: string, init: RequestInit = {}) =>
  call(`/ops${path}`, { ...init, headers: { Authorization: "Bearer ops-secret" } });
async function webhook(topic: string, shop: string, payload: unknown, id = crypto.randomUUID()) {
  const body = JSON.stringify(payload);
  return call("/webhooks", {
    method: "POST",
    body,
    headers: { "X-Shopify-Topic": topic, "X-Shopify-Shop-Domain": shop, "X-Shopify-Webhook-Id": id, "X-Shopify-Hmac-Sha256": webhookHmac(body) },
  });
}
/** Deliver everything queued (like the Cloudflare consumer). Returns how many failed. */
async function drainQueue() {
  const { handleQueue } = await import("../src/queue/consumer");
  let failed = 0;
  const batch = queue.splice(0).map((body) => ({
    body, attempts: 1, ack() {}, retry() { failed++; },
  }));
  if (batch.length) await handleQueue({ messages: batch } as any, env);
  return failed;
}
const shopRow = (domain: string) => db.query.shops.findFirst({ where: (s, { eq }) => eq(s.myshopifyDomain, domain) });

async function importFile(script: string, records: unknown[], ...flags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "gadget-exit-test-"));
  const file = join(dir, "export.json");
  writeFileSync(file, JSON.stringify(records));
  const { stdout } = await run("node", [script, file, ...flags], { cwd: CF, env: { ...process.env, DATABASE_URL: local.url } });
  return stdout;
}

// ------------------------------------------------------------ the shops ---
// A: expiring token + refresh chain (Gadget default)   B: legacy offline token
// C: uninstalled                                       D: installed, no credentials
// E: refresh chain that's already dead (Gadget rotated it after export)
const A = "alpha.myshopify.com", B = "bravo.myshopify.com", C = "charlie.myshopify.com",
  D = "delta.myshopify.com", E = "echo.myshopify.com";

beforeAll(async () => {
  local = await startLocalDb();
  db = drizzle(postgres(local.url, { prepare: false, max: 1 }), { schema });

  const gadgetHooks = (shop: string) => [
    { id: `${shop}-1`, topic: "APP_UNINSTALLED", uri: "https://my-app--development.gadget.app/api/webhooks/shopify" },
    { id: `${shop}-2`, topic: "SHOP_UPDATE", uri: "https://my-app--development.gadget.app/api/webhooks/shopify" },
  ];
  shopify.add(A, { refreshToken: "shprt_A0", accessTokens: new Set(), subscriptions: [{ name: "Pro Monthly", status: "ACTIVE" }], webhooks: [...gadgetHooks(A), { id: "keep", topic: "ORDERS_CREATE", uri: "https://example.com/other" }] });
  shopify.add(B, { accessTokens: new Set(["shpat_B_offline"]), webhooks: gadgetHooks(B) });
  shopify.add(C);
  shopify.add(D);
  shopify.add(E, { refreshToken: "shprt_E_rotated_by_gadget" });

  const past = new Date(Date.now() - 3600e3).toISOString();
  gadgetData = {
    shopifyShop: [
      { id: "101", myshopifyDomain: A, state: { created: "installed" }, accessToken: "shpat_A_expired", accessTokenExpiresAt: past, refreshToken: "shprt_A0", refreshTokenExpiresAt: new Date(Date.now() + 80 * 864e5).toISOString(), grantedScopes: ["write_orders", "write_products"], name: "Alpha" },
      { id: "102", myshopifyDomain: B, state: { created: "installed" }, accessToken: "shpat_B_offline", grantedScopes: "read_orders,write_orders,read_products,write_products", name: "Bravo" },
      { id: "103", myshopifyDomain: C, state: { created: "uninstalled" }, accessToken: null },
      { id: "104", myshopifyDomain: D, state: { created: "installed" }, accessToken: null, refreshToken: null },
      { id: "105", myshopifyDomain: E, state: { created: "installed" }, accessToken: "shpat_E_expired", accessTokenExpiresAt: past, refreshToken: "shprt_E_stale" },
    ],
  };

  const gadget = fakeGadget(GADGET_KEY, gadgetData);
  vi.stubGlobal("fetch", async (input: any, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url);
    if (url.host.endsWith(".myshopify.com")) return shopify.handle(url, init);
    if (url.origin === GADGET) return gadget(url, init);
    throw new Error(`test tried to reach the network: ${url}`);
  });
  worker = (await import("../src/index")).default;
});

afterAll(async () => {
  await db?.$client.end();
  await local?.stop();
});

// ================================================================ tests ===
describe("1. export from Gadget (internal API)", () => {
  it("pages through every record", async () => {
    expect(await exportModel(GADGET, GADGET_KEY, "shopifyShop")).toHaveLength(5);
  });
  it("fails loudly with a bad key", async () => {
    await expect(exportModel(GADGET, "wrong", "shopifyShop")).rejects.toThrow(/system-admin/);
  });
  it("summarizes credentials and refuses exports with hidden token fields", () => {
    const s = summarizeShops(gadgetData.shopifyShop);
    expect(s).toMatchObject({ total: 5, installed: 4, uninstalled: 1, refresh: 2, offline: 1 });
    expect(s.noCredentials).toEqual([D]);
    expect(() => summarizeShops([{ myshopifyDomain: A, state: "installed" }])).toThrow(/hidden/);
  });
});

describe("2. shop import", () => {
  it("imports refresh-chain, offline-token, uninstalled and credential-less shops", async () => {
    const out = await importFile("scripts/import-shops.mjs", gadgetData.shopifyShop);
    expect(out).toMatch(/refresh token : 2/);
    expect(out).toMatch(/offline token : 1/);
    expect((await shopRow(A))!.scope).toBe("write_orders,write_products");
    expect((await shopRow(C))!.state).toBe("uninstalled");
  });
  it("re-running keeps credentials unless --overwrite-credentials", async () => {
    const changed = gadgetData.shopifyShop.map((s) => (s.myshopifyDomain === B ? { ...s, accessToken: "shpat_other" } : s));
    await importFile("scripts/import-shops.mjs", changed);
    expect((await shopRow(B))!.accessToken).toBe("shpat_B_offline");
    await importFile("scripts/import-shops.mjs", changed, "--overwrite-credentials");
    expect((await shopRow(B))!.accessToken).toBe("shpat_other");
    await importFile("scripts/import-shops.mjs", gadgetData.shopifyShop, "--overwrite-credentials");
  });
});

describe("3. tokens after import", () => {
  it("refreshes an expired imported token and persists the ROTATED refresh token", async () => {
    const res = await admin(A, "/api/subscription");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ plan: "pro", hasSubscription: true });
    const row = (await shopRow(A))!;
    expect(row.refreshToken).not.toBe("shprt_A0");
    expect(row.refreshToken).toBe(shopify.shops.get(A)!.refreshToken);
  });
  it("no credentials: opening the app provisions via token exchange", async () => {
    expect((await admin(D, "/api/shop")).status).toBe(200);
    expect((await shopRow(D))!.accessToken).toBeTruthy();
  });
  it("dead refresh chain: opening the app re-provisions and CLEARS the dead chain", async () => {
    expect((await admin(E, "/api/shop")).status).toBe(200);
    const row = (await shopRow(E))!;
    expect(row.refreshToken).toBeNull();
    expect(row.accessTokenExpiresAt).toBeNull();
    expect((await admin(E, "/api/subscription")).status).toBe(200);
  });
});

describe("4. embedded admin API", () => {
  it("rejects bad session tokens with the App Bridge retry header", async () => {
    const res = await call("/api/shop", { headers: { Authorization: `Bearer ${sessionToken(A, { secret: "nope" })}` } });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Shopify-Retry-Invalid-Session-Request")).toBe("1");
  });
  it("shop, subscription, config", async () => {
    expect(await (await admin(B, "/api/shop")).json()).toMatchObject({ myshopifyDomain: B, name: "Bravo" });
    expect(await (await admin(B, "/api/subscription")).json()).toMatchObject({ hasSubscription: false });
    expect(await (await admin(A, "/api/config")).json()).toEqual({ appHandle: "my-app-development", proxySubpath: "my-app-dev" });
  });
});

describe("5. cutover tooling (/ops)", () => {
  it("requires the ops token", async () => {
    expect((await call("/ops/shops")).status).toBe(401);
  });
  it("/ops/shops verifies every installed shop and lists leftover Gadget webhooks", async () => {
    const r = await (await ops("/shops")).json();
    expect(r.failed).toBe(0);
    const a = r.shops.find((s: any) => s.domain === A);
    expect(a).toMatchObject({ tokenOk: true, plan: "pro", otherShopWebhooks: 1 });
    expect(a.gadgetWebhooks).toHaveLength(2);
    expect(r.shops.find((s: any) => s.domain === C)).toBeUndefined();
  });
  it("cleanup: dry run deletes nothing, real run deletes only gadget.app webhooks", async () => {
    const dry = await (await ops("/cleanup-webhooks", { method: "POST", body: "{}" })).json();
    expect(dry.dryRun).toBe(true);
    expect(shopify.shops.get(A)!.webhooks).toHaveLength(3);
    await ops("/cleanup-webhooks", { method: "POST", body: JSON.stringify({ dryRun: false }) });
    expect(shopify.shops.get(A)!.webhooks.map((w) => w.id)).toEqual(["keep"]);
    expect(shopify.shops.get(B)!.webhooks).toHaveLength(0);
  });
});

describe("6. webhooks", () => {
  it("rejects a bad HMAC", async () => {
    const res = await call("/webhooks", { method: "POST", body: "{}", headers: { "X-Shopify-Hmac-Sha256": "nope" } });
    expect(res.status).toBe(401);
  });
  it("shop/update, duplicate deliveries processed once", async () => {
    await webhook("shop/update", A, { name: "Alpha Renamed" }, "dup-1");
    await webhook("shop/update", A, { name: "SHOULD NOT APPLY" }, "dup-1");
    expect(await drainQueue()).toBe(0);
    expect((await shopRow(A))!.name).toBe("Alpha Renamed");
  });
  it("app/uninstalled wipes credentials; reopening the app reinstalls via token exchange", async () => {
    await webhook("app/uninstalled", B, {});
    await drainQueue();
    expect(await shopRow(B)).toMatchObject({ state: "uninstalled", accessToken: null });
    expect((await admin(B, "/api/shop")).status).toBe(200);
    expect((await shopRow(B))!.state).toBe("installed");
  });
  it("shop/redact deletes the shop", async () => {
    await webhook("shop/redact", C, {});
    await drainQueue();
    expect(await shopRow(C)).toBeUndefined();
  });
});
