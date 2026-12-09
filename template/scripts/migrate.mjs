#!/usr/bin/env node
/**
 * Gadget → Cloudflare migration tool. Runs RUNBOOK.md as a resumable program.
 *
 *   npm run migrate -- <env>              run the next pending steps
 *   npm run migrate -- <env> status       show progress
 *   npm run migrate -- <env> redo <step>  re-run one step
 *   npm run migrate -- <env> rollback     point the Shopify app back at Gadget
 *   npm run migrate -- <env> --dry-run    walk every step without changing anything:
 *       deploys/writes are printed, the Gadget export is real (read-only) and
 *       imports go into a throwaway local Postgres
 *
 * Needs GADGET_API_KEY (system-admin key of that Gadget env) or asks for it.
 *
 * App-specific values live in migrate.config.json, so other apps reuse this
 * file and change only the config. Progress (plus the generated OPS_TOKEN) is
 * kept in .migrate/<env>.json (gitignored), so you can stop at any point and
 * re-run the command.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, basename } from "node:path";
import { createInterface } from "node:readline/promises";
import { randomBytes } from "node:crypto";
import { exportModel, saveExport, summarizeShops } from "./gadget-export.mjs";
import { startLocalDb } from "./localdb.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const config = JSON.parse(readFileSync(join(ROOT, "migrate.config.json"), "utf8"));
const DRY = process.argv.includes("--dry-run");
const [envName, command = "run", arg] = process.argv.slice(2).filter((a) => a !== "--dry-run");
const env = config.envs[envName];
if (!env) {
  console.log(`usage: npm run migrate -- <${Object.keys(config.envs).join("|")}> [status|redo <step>|rollback]`);
  process.exit(1);
}
const appDir = resolve(ROOT, config.shopifyAppDir);
// Pinned Shopify CLI by absolute path. `npx shopify` resolves from the cwd
// (extensions/) and falls back to whatever global version is on PATH.
const SHOPIFY = join(ROOT, "node_modules", ".bin", "shopify");
// With a handler installed, Ctrl-C during a blocking spawnSync kills only the
// child; sh() then reports its output (see res.signal). Elsewhere: just quit.
process.on("SIGINT", () => {
  console.error("\ninterrupted");
  process.exit(130);
});
// Test hook: point the export at another Gadget-compatible endpoint.
if (process.env.GADGET_API_URL) env.gadgetApi = process.env.GADGET_API_URL;
const wenv = env.wranglerEnv ? ["--env", env.wranglerEnv] : [];

// ------------------------------------------------------------- utilities ---
const c = { b: (s) => `\x1b[1m${s}\x1b[0m`, g: (s) => `\x1b[32m${s}\x1b[0m`, r: (s) => `\x1b[31m${s}\x1b[0m`, y: (s) => `\x1b[33m${s}\x1b[0m`, d: (s) => `\x1b[2m${s}\x1b[0m` };
// A fresh readline per question, closed right after. A long-lived one shares
// the TTY with inherited child processes (wrangler, shopify) and breaks after
// they exit.
async function ask(q) {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  try {
    return await rl.question(q);
  } finally {
    rl.close();
  }
}

/**
 * Hidden input without readline: raw mode, nothing echoed. (readline both
 * erased a same-line prompt and still echoed characters on some paths.)
 */
function askHidden(q) {
  console.log(q.trimEnd());
  process.stdout.write(c.d("  (input is hidden: paste, then press Enter) "));
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((res) => {
      let buf = "";
      stdin.setEncoding("utf8");
      const onData = (d) => {
        buf += d;
        if (buf.includes("\n")) { stdin.off("data", onData); stdin.pause(); res(buf.split("\n")[0]); }
      };
      stdin.on("data", onData);
      stdin.on("end", () => res(buf));
      stdin.resume();
    });
  }
  return new Promise((res) => {
    let value = "";
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    const done = () => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") { done(); return res(value); }
        if (ch === "\u0003") { done(); console.error("interrupted"); process.exit(130); }
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    stdin.on("data", onData);
    stdin.resume();
  });
}

async function confirm(q) {
  if (DRY) {
    console.log(c.y(`${q} [dry-run: would ask; continuing]`));
    return true;
  }
  return /^y(es)?$/i.test((await ask(`${q} ${c.d("[y/N]")} `)).trim());
}
const askSecret = async (q) => (await askHidden(q)).trim();

/** Run a command. inherit = show its output / let it prompt the user. */
function sh(cmd, args, { cwd = ROOT, input, inherit = false, envVars, allowFail = false, mutates = false } = {}) {
  if (DRY && mutates) {
    console.log(c.y(`  [dry-run] would run: ${cmd} ${args.join(" ")}${input != null ? " <<< (secret)" : ""}`) + c.d(cwd !== ROOT ? `  (in ${cwd})` : ""));
    return { ok: true, out: "", err: "" };
  }
  if (inherit) console.log(c.d(`$ ${cmd} ${args.join(" ")}`));
  const res = spawnSync(cmd, args, {
    cwd,
    input,
    encoding: "utf8",
    // Background commands get NO stdin: a CLI that wants to ask something
    // (re-login, pick an option) fails fast instead of waiting invisibly.
    stdio: inherit
      ? [input != null ? "pipe" : "inherit", "inherit", "inherit"]
      : [input != null ? "pipe" : "ignore", "pipe", "pipe"],
    timeout: inherit ? undefined : 90_000,
    env: { ...process.env, INIT_CWD: cwd, ...(inherit ? {} : { CI: "1" }), ...envVars },
  });
  if (res.signal === "SIGINT" || res.status === 130) {
    // Ctrl-C while a hidden command ran: show what it was doing before exiting.
    console.error(`\n${c.r("✗")} interrupted: ${cmd} ${args.join(" ")}`);
    console.error(`Its output so far:\n${res.stderr || res.stdout || "(none)"}`);
    process.exit(130);
  }
  if (res.error?.code === "ETIMEDOUT") {
    throw new Error(`${cmd} ${args.join(" ")} timed out after 90s. Its output:\n${res.stderr || res.stdout || "(none)"}\nRun it yourself to see what it's waiting for.`);
  }
  if (res.status !== 0 && !allowFail) {
    throw new Error(`${cmd} ${args.join(" ")} failed:\n${res.stderr || res.stdout || ""}`);
  }
  return { ok: res.status === 0, out: (res.stdout || "").trim(), err: (res.stderr || "").trim() };
}

const stateDir = join(ROOT, ".migrate");
const stateFile = join(stateDir, `${envName}${DRY ? ".dry-run" : ""}.json`);
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { done: {} };
const save = () => {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(stateFile, JSON.stringify(state, null, 2));
};

let localDb;
async function databaseUrl() {
  if (DRY) return (localDb ||= await startLocalDb()).url;
  console.log(c.d(`  fetching ${env.neonBranch} connection string from Neon…`));
  return sh("neon", ["connection-string", env.neonBranch, "--project-id", config.neonProject]).out;
}

let gadgetKey = process.env.GADGET_API_KEY;
let dryExportDir;
/** Export all configured models from Gadget's internal API and save them (0600). */
async function exportFromGadget() {
  gadgetKey ||= await askSecret(`  Gadget API key for ${env.gadgetApi} (Settings → API Keys, role system-admin): `);
  const files = {};
  for (const imp of config.imports) {
    const records = await exportModel(env.gadgetApi, gadgetKey, imp.model);
    if (imp.model === "shopifyShop") {
      const s = summarizeShops(records); // throws if credentials are hidden
      console.log(`  ${c.g("✓")} shopifyShop: ${s.installed} installed (${s.refresh} refresh, ${s.offline} offline), ${s.uninstalled} uninstalled`);
      if (s.noCredentials.length) console.log(c.y(`  ⚠ no credentials (self-heal on app open): ${s.noCredentials.join(", ")}`));
      files.records = records;
    } else console.log(`  ${c.g("✓")} ${imp.model}: ${records.length}`);
    // Exports hold live credentials. Dry runs keep them in a temp dir that's deleted on exit.
    files[imp.model] = saveExport(DRY ? (dryExportDir ||= mkdtempSync(join(tmpdir(), "migrate-dry-"))) : join(stateDir, "exports"), envName, imp.model, records);
  }
  return files;
}

async function ops(path, init = {}) {
  if (DRY) {
    console.log(c.y(`  [dry-run] would call ${init.method ?? "GET"} ${env.worker}${path}`));
    return { total: 0, failed: 0, shops: [] };
  }
  const res = await fetch(`${env.worker}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${state.opsToken}`, "Content-Type": "application/json" },
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

/** Warn about shops whose granted scopes don't cover the TOML scopes (→ re-consent banner). */
function checkScopes(records) {
  const want = config.scopes.split(",").map((s) => s.trim());
  const problems = [];
  for (const r of records) {
    if (JSON.stringify(r.state ?? "").includes("uninstalled") || !r.grantedScopes) continue;
    const list = Array.isArray(r.grantedScopes) ? r.grantedScopes : String(r.grantedScopes).split(",");
    const granted = new Set(list.map((s) => String(s).trim()));
    for (const s of [...granted]) if (s.startsWith("write_")) granted.add(s.replace("write_", "read_"));
    const missing = want.filter((s) => !granted.has(s));
    if (missing.length) problems.push(`${r.myshopifyDomain}: missing ${missing.join(", ")}`);
  }
  return problems;
}

async function runImports(files, { overwrite }) {
  const url = await databaseUrl();
  if (DRY) console.log(c.y("  [dry-run] importing into a throwaway local Postgres"));
  for (const imp of config.imports) {
    const args = [imp.script, files[imp.model]];
    if (overwrite && imp.credentials) args.push("--overwrite-credentials");
    console.log(c.b(`\n  import ${imp.model}`));
    // async spawn: in dry-run the local Postgres lives in THIS process, so a
    // blocking spawnSync would deadlock it.
    const code = await new Promise((res) =>
      spawn("node", args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, DATABASE_URL: url } }).on("close", res)
    );
    if (code !== 0) throw new Error(`import ${imp.model} failed (exit ${code})`);
  }
}

/** Stores that are closed, frozen, being terminated or deleted — not migration failures. */
const INACTIVE = /Unavailable Shop|SHOP_PENDING_TERMINATION|refresh failed[^:]*: (403|404)/;

function printShops(result) {
  let inactive = 0;
  for (const s of result.shops) {
    const dead = !s.tokenOk && INACTIVE.test(s.error ?? "");
    if (dead) inactive++;
    const mark = s.tokenOk ? c.g("✓") : dead ? c.d("–") : c.r("✗");
    const extra = s.tokenOk
      ? `plan=${s.plan ?? "—"}  gadget-webhooks=${s.gadgetWebhooks.length}`
      : dead ? c.d(`inactive store (closed/frozen/deleted): ${s.error.slice(0, 80)}`) : c.r(s.error);
    console.log(`  ${mark} ${s.domain.padEnd(40)} ${c.d(s.credential.padEnd(22))} ${extra}`);
  }
  const ok = result.total - result.failed;
  console.log(`  ${ok}/${result.total - inactive} active shops OK${inactive ? c.d(` (+${inactive} inactive stores skipped)`) : ""}`);
  result.realFailures = result.failed - inactive;
  if (result.shops.filter((s) => /Token refresh failed.*: 40[01]/.test(s.error ?? "")).length > 1) {
    console.log(c.r("  ⚠ Several refresh chains are rejected: something else (usually Gadget's scheduled sync) is"));
    console.log(c.r("    still refreshing these tokens. Disable Gadget's schedulers, DEPLOY to that env (editor edits only hit development), or better remove Gadget's Shopify connection in that env, then `redo fresh-import`."));
  }
  if (result.shops.some((s) => /IP restrictions/.test(s.error ?? ""))) {
    console.log(c.r("  ⚠ Shopify is blocking the worker's IP: the app has an IP allowlist in the Dev Dashboard."));
    console.log(c.r("    Add Cloudflare (AS13335 + AS132892) or turn the restriction off, then re-run this step."));
  }
}

// ----------------------------------------------------------------- steps ---
const steps = [
  {
    id: "tools",
    phase: "setup",
    title: "Check CLIs are installed and logged in",
    async run() {
      sh("npx", ["wrangler", "whoami"]);
      sh("neon", ["projects", "get", config.neonProject]);
      const v = sh(SHOPIFY, ["version"]).out.split("\n").pop();
      console.log(`  ${c.g("✓")} shopify cli ${v} (pinned in cf/node_modules)`);
      if (!existsSync(join(appDir, `shopify.app.${env.oldConfigName}.toml`))) {
        throw new Error(`rollback TOML missing: ${appDir}/shopify.app.${env.oldConfigName}.toml`);
      }
      sh("npm", ["install", "--silent"], { mutates: true });
      sh("npm", ["--prefix", "web", "install", "--silent"], { mutates: true });
    },
  },
  {
    id: "database",
    phase: "setup",
    title: `Neon branch "${env.neonBranch}" + schema`,
    async run() {
      const branches = sh("neon", ["branches", "list", "--project-id", config.neonProject]).out;
      if (!branches.includes(` ${env.neonBranch} `) && !branches.includes(`${env.neonBranch}\n`)) {
        sh("neon", ["branches", "create", "--project-id", config.neonProject, "--name", env.neonBranch], { inherit: true, mutates: true });
      }
      if (DRY) return void sh("npx", ["drizzle-kit", "migrate"], { mutates: true });
      sh("npx", ["drizzle-kit", "migrate"], { inherit: true, envVars: { DATABASE_URL: await databaseUrl() } });
    },
  },
  {
    id: "queues",
    phase: "setup",
    title: "Cloudflare queues",
    async run() {
      for (const q of env.queues) {
        const r = sh("npx", ["wrangler", "queues", "create", q], { allowFail: true, mutates: true });
        if (!r.ok && !/already (exists|taken)/i.test(r.err + r.out)) throw new Error(r.err);
        console.log(`  ${c.g("✓")} ${q}`);
      }
    },
  },
  {
    id: "worker",
    phase: "setup",
    title: "Deploy worker + secrets",
    async run() {
      sh("npm", ["run", env.wranglerEnv ? "deploy:prod" : "deploy"], { inherit: true, mutates: true });
      state.opsToken ||= randomBytes(24).toString("hex");
      save();
      const secrets = {
        DATABASE_URL: DRY ? "(neon url)" : await databaseUrl(),
        SHOPIFY_API_KEY: env.shopifyApiKey,
        SHOPIFY_API_SECRET: DRY ? "(asked)" : process.env.SHOPIFY_API_SECRET || await askSecret(`  Shopify API secret for ${env.shopifyApiKey} (Dev Dashboard → app → Settings): `),
        OPS_TOKEN: state.opsToken,
      };
      for (const [k, v] of Object.entries(secrets)) {
        if (!v) throw new Error(`${k} is empty`);
        console.log(c.d(`  setting ${k}…`));
        sh("npx", ["wrangler", "secret", "put", k, ...wenv], { input: v, mutates: true });
        console.log(`  ${c.g("✓")} secret ${k}`);
      }
    },
  },
  {
    id: "health",
    phase: "setup",
    title: "Worker health + ops auth",
    async run() {
      if (DRY) {
        const r = await fetch(`${env.worker}/health`).catch(() => null);
        return console.log(r?.ok ? `  ${c.g("✓")} worker already up: ${await r.text()}` : c.y(`  [dry-run] worker not deployed yet (${env.worker}), fine`));
      }
      const h = await (await fetch(`${env.worker}/health`)).json();
      console.log(`  ${c.g("✓")} ${JSON.stringify(h)}`);
      // Fresh secrets take a few seconds to reach every Cloudflare location;
      // right after the worker step the old (or no) OPS_TOKEN can answer 401.
      let r;
      for (let attempt = 1; ; attempt++) {
        try {
          r = await ops("/ops/shops");
          break;
        } catch (err) {
          if (!/: 401 /.test(err.message) || attempt >= 12) throw err;
          if (attempt === 1) console.log(c.d("  waiting for new secrets to propagate…"));
          await new Promise((res) => setTimeout(res, 5000));
        }
      }
      console.log(`  ${c.g("✓")} ops reachable (${r.total} shops in db)`);
    },
  },
  {
    id: "bulk-import",
    phase: "before cutover",
    title: "Bulk import from Gadget (no traffic impact)",
    async run() {
      const files = await exportFromGadget();
      const scopeProblems = checkScopes(files.records);
      if (scopeProblems.length) {
        console.log(c.y(`  ⚠ these shops would see a re-consent banner with the new TOML scopes:`));
        scopeProblems.forEach((p) => console.log(c.y(`    ${p}`)));
        if (!(await confirm("  Continue anyway?"))) throw new Error("scope mismatch — fix config.scopes / TOML first");
      } else console.log(`  ${c.g("✓")} every installed shop already granted: ${config.scopes}`);
      // After cutover the worker owns the refresh chain — never clobber it with an old export.
      if (state.cutoverAt) console.log(c.y("  Already cut over: importing profiles and app data only, credentials kept."));
      await runImports(files, { overwrite: !state.cutoverAt });
    },
  },
  {
    id: "cutover",
    phase: "CUTOVER",
    title: "Deploy new TOML — Shopify traffic moves to the worker",
    async run() {
      console.log(c.y(`\n  From here, ${envName} merchants are served by ${env.worker}.`));
      console.log(c.y(`  Rollback any time: npm run migrate -- ${envName} rollback\n`));
      console.log(c.y(`  Dev Dashboard → this app → Settings → IP allowlist: if the app restricts Admin API`));
      console.log(c.y(`  access by IP, Cloudflare (AS13335 + AS132892) MUST be allowed, or every Shopify call`));
      console.log(c.y(`  from the worker fails with 403 right after cutover.`));
      if (!(await confirm("  Is the IP allowlist off, or does it include Cloudflare?"))) throw new Error("fix the IP allowlist first");
      console.log(c.y(`\n  Gadget ${envName} must make NO Shopify API calls after cutover. Every call refreshes a`));
      console.log(c.y(`  token and rotates it, which kills the copy the worker imports. The usual culprit is a`));
      console.log(c.y(`  scheduled action (e.g. scheduledShopifySync / globalShopifySync, "every: day"), but also`));
      console.log(c.y(`  check any background/scheduled action that touches connections.shopify. Remove those`));
      console.log(c.y(`  scheduler triggers and deploy that to Gadget ${envName} BEFORE cutting over.`));
      console.log(c.y(`  Editing in the Gadget editor only changes the DEVELOPMENT env: for production you must`));
      console.log(c.y(`  also click Deploy (or \`ggt deploy\`), then check the action in the production env.`));
      console.log(c.y(`  Keep the Gadget env itself (data, rollback) for 2 weeks; just stop it calling Shopify.`));
      if (!(await confirm(`  Are all Gadget ${envName} schedulers / background Shopify calls disabled and deployed?`))) throw new Error("disable Gadget's scheduled Shopify calls first");
      if (!DRY) {
        const typed = await ask(`  Type "${envName}" to cut over: `);
        if (typed.trim() !== envName) throw new Error("cancelled");
        copyFileSync(join(ROOT, env.newToml), join(appDir, basename(env.newToml)));
      } else console.log(c.y(`  [dry-run] would copy ${env.newToml} → ${appDir}/`));
      sh(SHOPIFY, ["app", "deploy", "--config", env.newConfigName, "--path", appDir], { cwd: appDir, inherit: true, mutates: true });
      state.cutoverAt = new Date().toISOString();
      save();
    },
  },
  {
    id: "fresh-import",
    phase: "CUTOVER",
    title: "Re-export from Gadget NOW and import fresh credentials",
    async run() {
      if (state.credentialsImportedAt) {
        console.log(c.r(`  Credentials were already imported at ${state.credentialsImportedAt}.`));
        console.log(c.r("  The worker has likely rotated refresh tokens since; re-importing an export from BEFORE that breaks them."));
        if (!(await confirm("  Only continue if this export is newer than the worker's last use. Continue?"))) throw new Error("cancelled");
      }
      console.log(c.y(`  Gadget refreshes Shopify tokens on its own in the background (a batch every so often,`));
      console.log(c.y(`  independent of your app code). Every refresh rotates the chain and kills the worker's copy.`));
      console.log(c.y(`  So BEFORE this export, cut Gadget ${envName} off from Shopify for good:`));
      console.log(c.y(`    Gadget editor → switch to the ${envName} env → Settings → Plugins → Shopify →`));
      console.log(c.y(`    this app → "Remove app" (only removes Gadget's connection; merchants keep the app).`));
      console.log(c.y(`  Removing it unregisters Gadget's webhooks (one last token use), which is why the export runs after.`));
      if (!(await confirm(`  Is the Shopify connection removed in Gadget ${envName}?`))) throw new Error("remove the Gadget Shopify connection first");
      const files = await exportFromGadget();
      await runImports(files, { overwrite: true });
      state.credentialsImportedAt = new Date().toISOString();
      save();
    },
  },
  {
    id: "verify",
    phase: "CUTOVER",
    title: "Verify every shop through the worker",
    async run() {
      const r = await ops("/ops/shops");
      printShops(r);
      if (r.realFailures) {
        console.log(c.y("  Failed shops self-heal when the merchant opens the app; work for them waits as pending."));
        if (!(await confirm("  Continue?"))) throw new Error("stopped at verify");
      }
    },
  },
  {
    id: "cleanup-webhooks",
    phase: "CUTOVER",
    title: "Delete Gadget's per-shop webhooks",
    async run() {
      const dry = await ops("/ops/cleanup-webhooks", { method: "POST", body: "{}" });
      const total = dry.shops.reduce((n, s) => n + (s.matched?.length ?? 0), 0);
      dry.shops.forEach((s) => console.log(`  ${s.domain}: ${s.error ? (INACTIVE.test(s.error) ? c.d("inactive store, skipped") : c.r(s.error)) : s.matched.join(", ") || c.d("none")}`));
      if (!total) return console.log(`  ${c.g("✓")} nothing to delete`);
      if (!(await confirm(`  Delete these ${total} webhook subscriptions?`))) throw new Error("skipped");
      const res = await ops("/ops/cleanup-webhooks", { method: "POST", body: JSON.stringify({ dryRun: false }) });
      const errs = res.shops
        .flatMap((s) => s.errors ?? (s.error ? [`${s.domain}: ${s.error}`] : []))
        .filter((e) => !INACTIVE.test(e)); // closed/deleted stores can't be cleaned and don't matter
      if (errs.length) throw new Error(errs.join("\n"));
      console.log(`  ${c.g("✓")} deleted`);
    },
  },
  {
    id: "smoke",
    phase: "CUTOVER",
    title: "Smoke test",
    async run() {
      if (DRY) return console.log(c.y("  [dry-run] would ask the smoke-test questions"));
      // App-specific questions can live in migrate.config.json "smokeTests".
      const checks = config.smokeTests ?? [
        "Open the app in a store admin: does every page load without errors",
        "Does the paywall / plan selection behave as before for an unsubscribed store",
        "Does the app's main storefront or customer-facing feature work end to end",
        "Do the app's background effects still happen (emails, Flow runs, webhooks, syncs)",
      ];
      for (const q of checks) if (!(await confirm(`  ${q}?`))) throw new Error(`smoke failed: ${q}. Check: npx wrangler tail ${wenv.join(" ")}`);
      const r = await ops("/ops/shops");
      printShops(r);
      console.log(c.g(`\n  ${envName} is on Cloudflare. Keep Gadget untouched for 2 weeks (rollback window).`));
    },
  },
];

// ------------------------------------------------------------------ main ---
async function runStep(step) {
  console.log(`\n${c.b(`▶ ${step.title}`)} ${c.d(`[${step.id}]`)}`);
  await step.run();
  state.done[step.id] = new Date().toISOString();
  save();
}

function status() {
  console.log(c.b(`\n${config.app} → ${envName}  (${env.worker})`));
  let phase;
  for (const s of steps) {
    if (s.phase !== phase) console.log(c.d(`\n  ${(phase = s.phase)}`));
    console.log(`  ${state.done[s.id] ? c.g("✓") : "·"} ${s.id.padEnd(17)} ${s.title}`);
  }
}

try {
  if (command === "status") status();
  else if (command === "redo") {
    const step = steps.find((s) => s.id === arg);
    if (!step) throw new Error(`unknown step "${arg}" — one of: ${steps.map((s) => s.id).join(", ")}`);
    await runStep(step);
  } else if (command === "rollback") {
    console.log(c.y(`Points the ${envName} Shopify app back at Gadget (shopify.app.${env.oldConfigName}.toml).`));
    if (state.done["cleanup-webhooks"]) console.log(c.y("Gadget's per-shop webhooks were deleted — re-register them in Gadget's Shopify connection afterwards."));
    if (await confirm("Roll back?")) {
      sh(SHOPIFY, ["app", "deploy", "--config", env.oldConfigName, "--path", appDir], { cwd: appDir, inherit: true, mutates: true });
      for (const id of ["cutover", "fresh-import", "verify", "cleanup-webhooks", "smoke"]) delete state.done[id];
      save();
    }
  } else {
    if (DRY) {
      console.log(c.y("\nDRY RUN: nothing is deployed or written. Gadget is only read."));
      for (const k of Object.keys(state)) delete state[k]; // fresh every dry run
      state.done = {};
    }
    status();
    for (const step of steps) {
      if (state.done[step.id]) continue;
      if (step.id === "cutover" && !DRY) {
        console.log(c.b(`\nSetup and bulk import for ${envName} are done. Nothing so far changed what stores see.`));
        console.log(`The cutover switches the ${c.b(envName)} Shopify app (${env.shopifyApiKey}) to the worker.`);
        console.log(`It affects only stores with that app installed. Other environments are untouched.`);
        if (!(await confirm(`Start the ${envName} cutover now?`))) break;
      }
      await runStep(step);
    }
  }
} catch (err) {
  if (err.name === "AbortError") err.message = "interrupted at a prompt (Ctrl-C)";
  console.error(`\n${c.r("✗")} ${err.message}`);
  console.error(c.d(`Fix it and re-run: npm run migrate -- ${envName}`));
  process.exitCode = 1;
} finally {
  if (dryExportDir) rmSync(dryExportDir, { recursive: true, force: true });
  if (localDb) {
    const count = async (t) => (await localDb.pg.query(`select count(*)::int as n from ${t}`)).rows[0].n;
    const tables = (await localDb.pg.query("select table_name as t from information_schema.tables where table_schema='public' order by 1")).rows;
    const counts = [];
    for (const { t } of tables) counts.push(`${t}=${await count(`"${t}"`)}`);
    console.log(c.d(`\n[dry-run] local db ended with ${counts.join(", ")}; discarded.`));
    await localDb.stop();
  }
}
