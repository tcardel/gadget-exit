#!/usr/bin/env node
/**
 * Export records from Gadget's internal API (raw records, including the
 * Shopify credentials Gadget hides from its public API).
 *
 * As a CLI it's the READ-ONLY check: it exports, prints what would be
 * migrated, and never prints a token. Reading doesn't touch Shopify, so it
 * can't rotate anything and is safe to run against prod at any time.
 *
 *   GADGET_API_KEY=... npm run check-export -- <env> [--save]
 *
 * API key: Gadget editor → Settings → API Keys → new key with role
 * "system-admin" (the internal API needs it). One key per Gadget environment.
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Fetch every record of a model. Throws on any API error. */
export async function exportModel(gadgetUrl, apiKey, model) {
  const Cap = model[0].toUpperCase() + model.slice(1);
  const query = `query ($after: String) {
    internal { list${Cap}(first: 250, after: $after) {
      pageInfo { hasNextPage endCursor }
      edges { node }
    } }
  }`;
  const records = [];
  let after = null;
  do {
    const res = await fetch(`${gadgetUrl}/api/graphql`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ query, variables: { after } }),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || body?.errors?.length || !body?.data?.internal) {
      const msg = body?.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`;
      throw new Error(`Gadget export of ${model} failed: ${msg}` +
        (res.status === 401 || /permission|unauthori/i.test(msg) ? " (API key needs the system-admin role)" : ""));
    }
    const conn = body.data.internal[`list${Cap}`];
    records.push(...conn.edges.map((e) => e.node));
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
  } while (after);
  return records;
}

const stateOf = (r) => (typeof r.state === "object" && r.state ? r.state.created : r.state) ?? "installed";

/**
 * Sanity-check a shop export. Throws if credentials aren't in the records at
 * all (i.e. Gadget hid them): importing would silently strand every shop.
 */
export function summarizeShops(shops) {
  const installed = shops.filter((s) => stateOf(s) !== "uninstalled");
  const s = {
    total: shops.length,
    installed: installed.length,
    uninstalled: shops.length - installed.length,
    refresh: installed.filter((r) => r.refreshToken).length,
    offline: installed.filter((r) => !r.refreshToken && r.accessToken).length,
    noCredentials: installed.filter((r) => !r.refreshToken && !r.accessToken).map((r) => r.myshopifyDomain),
    refreshExpiringSoon: installed
      .filter((r) => r.refreshTokenExpiresAt && Date.parse(r.refreshTokenExpiresAt) < Date.now() + 7 * 864e5)
      .map((r) => `${r.myshopifyDomain} (${r.refreshTokenExpiresAt})`),
  };
  if (installed.length && installed.every((r) => !("accessToken" in r) && !("refreshToken" in r))) {
    throw new Error("Gadget returned shops WITHOUT accessToken/refreshToken fields — credentials are hidden from this API key.");
  }
  return s;
}

export function summarizeLinks(shops, children) {
  const ids = new Set(shops.map((s) => String(s.id)));
  const shopIdOf = (r) => String(r.shopId ?? (typeof r.shop === "object" ? r.shop?.id : r.shop));
  return { total: children.length, orphans: children.filter((r) => !ids.has(shopIdOf(r))).map((r) => r.id) };
}

/** Write an export with owner-only permissions (it contains live credentials). */
export function saveExport(dir, envName, model, records) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${envName}-${model}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify(records, null, 2), { mode: 0o600 });
  chmodSync(file, 0o600);
  return file;
}

// ------------------------------------------------------------------ CLI ---
if (import.meta.url === `file://${process.argv[1]}`) {
  const ROOT = resolve(import.meta.dirname, "..");
  const config = JSON.parse(readFileSync(join(ROOT, "migrate.config.json"), "utf8"));
  const [envName] = process.argv.slice(2);
  const env = config.envs[envName];
  if (env && process.env.GADGET_API_URL) env.gadgetApi = process.env.GADGET_API_URL; // test hook
  if (!env || !process.env.GADGET_API_KEY) {
    console.log(`usage: GADGET_API_KEY=... npm run check-export -- <${Object.keys(config.envs).join("|")}> [--save]`);
    process.exit(1);
  }
  try {
    const data = {};
    for (const imp of config.imports) {
      data[imp.model] = await exportModel(env.gadgetApi, process.env.GADGET_API_KEY, imp.model);
    }
    const shops = data.shopifyShop;
    const s = summarizeShops(shops);
    console.log(`\n${env.gadgetApi}  (read-only)\n`);
    console.log(`shops: ${s.total}  (installed ${s.installed}, uninstalled ${s.uninstalled})`);
    console.log(`  with refresh token : ${s.refresh}`);
    console.log(`  with offline token : ${s.offline}`);
    if (s.noCredentials.length) console.log(`  ⚠ NO credentials   : ${s.noCredentials.join(", ")}`);
    if (s.refreshExpiringSoon.length) console.log(`  ⚠ refresh token expires within 7 days: ${s.refreshExpiringSoon.join(", ")}`);
    for (const imp of config.imports.filter((i) => i.model !== "shopifyShop")) {
      const l = summarizeLinks(shops, data[imp.model]);
      console.log(`${imp.model}: ${l.total}${l.orphans.length ? `  ⚠ ${l.orphans.length} without a matching shop` : ""}`);
    }
    const sample = Object.keys(shops[0] ?? {}).sort();
    console.log(`\nshop record fields (${sample.length}): ${sample.join(", ")}`);
    if (process.argv.includes("--save")) {
      for (const [model, recs] of Object.entries(data)) console.log(`saved ${saveExport(join(ROOT, ".migrate", "exports"), envName, model, recs)}`);
    }
    console.log("\n✓ export OK");
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
}
