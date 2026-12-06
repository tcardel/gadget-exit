#!/usr/bin/env node
/**
 * Fill in the template placeholders (__APP__ etc.) once, after copying
 * template/ into <your-app>/cf.   npm run init
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

const ROOT = resolve(import.meta.dirname, "..");
const FIELDS = [
  ["__APP__", "Short app slug (worker/queue names, lowercase-dashes)", "my-app"],
  ["__APP_NAME__", "App display name", "My App"],
  ["__GADGET_SLUG__", "Gadget app slug (<slug>.gadget.app)", null],
  ["__DEV_CLIENT_ID__", "DEV Shopify app client id", null],
  ["__PROD_CLIENT_ID__", "PROD Shopify app client id", null],
  ["__DEV_APP_HANDLE__", "DEV app handle (App Pricing URL)", null],
  ["__PROD_APP_HANDLE__", "PROD app handle", null],
  ["__SCOPES__", "Access scopes (comma-separated, same as Gadget)", null],
  ["__CF_SUBDOMAIN__", "Cloudflare workers.dev subdomain (<x>.workers.dev)", null],
  ["__NEON_PROJECT__", "Neon project id", null],
  ["__SHOPIFY_APP_DIR__", "Folder with the existing shopify.app.*.toml files, relative to cf/", ".."],
  ["__OLD_DEV_CONFIG__", "Gadget DEV config name (shopify.app.<name>.toml)", "development"],
  ["__OLD_PROD_CONFIG__", "Gadget PROD config name", "production"],
  ["__PROXY_SUBPATH__", "App proxy subpath (blank if none)", ""],
];

// Line queue (readline/promises drops lines when stdin is piped).
const rl = createInterface({ input: process.stdin });
const lines = [], waiters = [];
let closed = false;
rl.on("line", (l) => (waiters.length ? waiters.shift()(l) : lines.push(l)));
rl.on("close", () => { closed = true; while (waiters.length) waiters.shift()(""); });
const question = (q) => {
  process.stdout.write(q);
  if (lines.length) return Promise.resolve(lines.shift());
  if (closed) return Promise.resolve("");
  return new Promise((r) => waiters.push(r));
};
const values = {};
for (const [key, label, def] of FIELDS) {
  let v = "";
  while (!v) {
    v = (await question(`${label}${def != null ? ` [${def}]` : ""}: `)).trim() || def || "";
    if (def === "" || (closed && !lines.length && !v)) break;
  }
  if (!v && def !== "") { console.error(`\n✗ ${label} is required`); process.exit(1); }
  values[key] = v;
}
rl.close();

const SKIP = new Set(["node_modules", ".git", "dist", ".migrate"]);
let changed = 0;
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { walk(p); continue; }
    if (p.endsWith("init.mjs")) continue;
    const before = readFileSync(p, "utf8");
    if (!before.includes("__")) continue;
    let after = before;
    for (const [k, v] of Object.entries(values)) after = after.split(k).join(v);
    if (after !== before) { writeFileSync(p, after); changed++; }
  }
})(ROOT);
console.log(`\n✓ filled placeholders in ${changed} files.`);
if (!values.__PROXY_SUBPATH__) console.log("  No app proxy: delete [app_proxy] from shopify/*.toml and PROXY_SUBPATH from wrangler.jsonc.");
console.log("Next: GADGET-EXIT.md step 2 (port your models), then npm test.");
