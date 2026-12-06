/**
 * Import a Gadget shopifyShop export (CSV or JSON) -> shops.
 *
 *   DATABASE_URL=... node scripts/import-shops.mjs <export.csv> [--overwrite-credentials]
 *
 * Credentials: imports refreshToken (+expiry) AND plain accessToken shops —
 * older installs have a non-expiring shpat_ and no refresh token at all.
 *
 * Safe to re-run: existing rows keep their credentials unless
 * --overwrite-credentials is passed. (The worker rotates refresh tokens on
 * use; re-importing an old export would otherwise break the chain.)
 *
 * ORDER MATTERS: export from Gadget only AFTER the new TOML is deployed, so
 * Gadget no longer uses (and rotates) the refresh tokens.
 */
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { shops } from "../src/db/schema.ts";
import { maybeJson, readExport, requireDb, ts } from "./lib.mjs";

const file = process.argv[2];
const overwrite = process.argv.includes("--overwrite-credentials");
if (!file) {
  console.error("usage: DATABASE_URL=... node scripts/import-shops.mjs <export.csv|json> [--overwrite-credentials]");
  process.exit(1);
}
const db = drizzle(postgres(requireDb(), { prepare: false }), { schema: { shops } });
const rows = readExport(file);

const summary = { refresh: 0, offline: 0, uninstalled: 0, noCredentials: [], kept: 0 };
for (const r of rows) {
  const domain = r.myshopifyDomain;
  if (!domain) continue;
  const rawState = maybeJson(r.state);
  const state = (typeof rawState === "object" ? rawState?.created : rawState) === "uninstalled" ? "uninstalled" : "installed";

  const credentials =
    state === "installed"
      ? {
          accessToken: r.accessToken ?? null,
          accessTokenExpiresAt: ts(r.accessTokenExpiresAt),
          refreshToken: r.refreshToken ?? null,
          refreshTokenExpiresAt: ts(r.refreshTokenExpiresAt),
          scope: Array.isArray(r.grantedScopes) ? r.grantedScopes.join(",") : (r.grantedScopes ?? null),
        }
      : { accessToken: null, accessTokenExpiresAt: null, refreshToken: null, refreshTokenExpiresAt: null };

  if (state === "uninstalled") summary.uninstalled++;
  else if (credentials.refreshToken) summary.refresh++;
  else if (credentials.accessToken) summary.offline++;
  else summary.noCredentials.push(domain);

  const profile = {
    gadgetId: r.id ? String(r.id) : null,
    shopifyId: r.id ? String(r.id) : null,
    myshopifyDomain: domain,
    domain: r.domain ?? null,
    name: r.name ?? null,
    email: r.email ?? null,
    planName: r.planName ?? null,
    planDisplayName: r.planDisplayName ?? null,
    ianaTimezone: r.ianaTimezone ?? null,
    currency: r.currency ?? null,
    settings: maybeJson(r.settings),
    testShop: r.testShop == null ? null : String(r.testShop) === "true",
    state,
    shopifyCreatedAt: ts(r.shopifyCreatedAt),
    updatedAt: new Date(),
  };

  const [res] = await db
    .insert(shops)
    .values({ ...profile, ...credentials, createdAt: ts(r.createdAt) ?? new Date() })
    .onConflictDoUpdate({
      target: shops.myshopifyDomain,
      set: overwrite || state === "uninstalled" ? { ...profile, ...credentials } : profile,
    })
    .returning({ inserted: sql`xmax = 0` });
  if (!res.inserted && !overwrite && state === "installed") summary.kept++;
}

console.log(`rows: ${rows.length}`);
console.log(`  installed w/ refresh token : ${summary.refresh}`);
console.log(`  installed w/ offline token : ${summary.offline}`);
console.log(`  uninstalled                : ${summary.uninstalled}`);
if (summary.kept) console.log(`  existing rows, credentials KEPT (pass --overwrite-credentials to replace): ${summary.kept}`);
if (summary.noCredentials.length) {
  console.log(`  ⚠ installed but NO credentials (will self-heal when merchant opens app): ${summary.noCredentials.join(", ")}`);
}
await db.$client.end();
