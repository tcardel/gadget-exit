# __APP_NAME__: Gadget → Cloudflare cutover runbook

> **Use the tool:** `npm run migrate -- dev` (then `-- production`). It runs every step below in
> order, remembers progress in `.migrate/<env>.json`, and stops only where you're needed: the
> Shopify API secret, the Gadget API key (system-admin; exports run over Gadget's internal API), the
> typed cutover confirmation, and the smoke test.
> `status` / `redo <step>` / `rollback` are available. App-specific values live in
> `migrate.config.json`.
> The rest of this file explains what each step does and why.
>
> **Testing the tooling without touching anything:**
> - `npm test`: simulates the full migration locally (real import scripts and worker code, a local
>   Postgres, a fake Shopify with refresh-token rotation, and a fake Gadget). No network.
> - `GADGET_API_KEY=… npm run check-export -- dev|production`: read-only Gadget export and summary.
>   Safe on prod at any time; it never prints a token.
> - `npm run migrate -- dev --dry-run`: walks every real step. Deploys and writes are printed, not
>   run. The Gadget export is real but read-only, and imports go into a throwaway local Postgres.

This runbook covers a live app with installed merchants. **Run the whole thing on dev first**,
more than once if needed, until it's boring.

| | Dev | Prod |
|---|---|---|
| Shopify app | `__DEV_CLIENT_ID__` | `__PROD_CLIENT_ID__` |
| Gadget env | `__GADGET_SLUG__--development.gadget.app` | `__GADGET_SLUG__.gadget.app` |
| Worker | `__APP__-dev.__CF_SUBDOMAIN__.workers.dev` | `__APP__-prod.__CF_SUBDOMAIN__.workers.dev` (`--env production`) |
| Neon | project `__NEON_PROJECT__`, branch `dev` | same project, branch `main` |
| Queue | `__APP__-webhooks-dev` (+ `-dlq`) | `__APP__-webhooks-prod` (+ `-dlq`) |
| TOML | `cf/shopify/shopify.app.dev-cf.toml` | `cf/shopify/shopify.app.production-cf.toml` |

## How it works / what changed

- **Install**: managed install (token exchange). No OAuth routes. The first `/api/*` call from a
  new shop provisions it.
- **Imported shops** keep their Gadget credentials:
  - refresh-token shops: `ensureAccessToken()` refreshes and persists the **rotated** `shprt_`
    every time
  - offline-token shops: used as-is
- **Self-heal**: if an imported shop's credentials are dead, the next time the merchant opens the
  app the worker re-provisions it through token exchange and clears the refresh chain.
- **Customer-triggered work is never dropped** (if the app has any): saved as `pending`, retried
  by the queue with backoff, swept by the cron, and finished once the shop has a token.
- **App proxy is verified**: the shop comes from the signed `shop` query param, never the body.
- **Billing**: read live from `currentAppInstallation.activeSubscriptions`, so there's no
  subscription table to sync.
- **Webhooks registered by Gadget**: Gadget registered webhooks per shop through the Admin API.
  The TOML does NOT replace them, and they keep firing at gadget.app until
  `POST /ops/cleanup-webhooks` deletes them.

## 0. One-time setup (per env; prod shown with `--env production`)

```sh
cd cf && npm i && npm --prefix web i
# Neon: dev branch + connection strings
neon branches create --project-id __NEON_PROJECT__ --name dev
neon connection-string dev  --project-id __NEON_PROJECT__   # -> .dev.vars DATABASE_URL
neon connection-string main --project-id __NEON_PROJECT__   # -> prod secret
cp .dev.vars.example .dev.vars   # fill DATABASE_URL, SHOPIFY_API_SECRET (dev app), OPS_TOKEN
npm run db:migrate               # uses .dev.vars DATABASE_URL; for prod: DATABASE_URL=<main> npm run db:migrate

npx wrangler queues create __APP__-webhooks-dev && npx wrangler queues create __APP__-webhooks-dev-dlq
npm run deploy                   # creates the worker (secrets attach to an existing worker)
for s in DATABASE_URL SHOPIFY_API_KEY SHOPIFY_API_SECRET OPS_TOKEN; do npx wrangler secret put $s; done
# optional: BILLING_EXEMPT_STORE_DOMAINS (comma list of dev stores)
curl https://__APP__-dev.__CF_SUBDOMAIN__.workers.dev/health
```

Prod is the same with `-prod` queue names, `npm run deploy:prod`, and `--env production` on every
`secret put`. Optional: add Hyperdrive and uncomment it in `wrangler.jsonc`.

**IP allowlist**: if the app has one in the Dev Dashboard, add Cloudflare ASNs `132892` and
`13335`.

## 1. Dev rehearsal setup (Gadget dev still live)

1. Install the dev app on 2 dev stores through the **Gadget dev env**. Subscribe on one, leave the
   other unsubscribed or billing-exempt.
2. Create some real app data on each (the things merchants and customers do in prod).
3. Leave one store's admin closed afterwards. This exercises the "merchant never opens the app"
   path.

## 2. Cutover (dev first, then prod: identical steps)

**Pre-flight (no traffic impact, can be done days before):**

- [ ] **Stop Gadget calling Shopify.** Remove every `scheduler` trigger (e.g. `scheduledShopifySync`)
      and other background code using `connections.shopify`, and deploy that to this Gadget env (editor edits only change development; production needs **Deploy**).
      Otherwise Gadget keeps refreshing tokens after cutover and kills the worker's copies.

- [ ] Worker deployed, `/health` OK, secrets set, DB migrated.
- [ ] `cd extensions && shopify app config pull --config <env>`. Diff the scopes against
      `cf/shopify/*-cf.toml`; they must match exactly or merchants get a re-consent banner.
- [ ] Bulk import from Gadget's internal API, using a system-admin API key from Gadget editor →
      Settings → API Keys. The tool exports into `.migrate/exports/` (files are 0600 and
      gitignored) and runs the import scripts. The shop credentials will be stale by cutover;
      step 3 replaces them.
- [ ] Pick a quiet hour.

**Cutover (about 15 min):**

1. **Deploy the TOML.** From the folder holding `extensions/` (deploying from elsewhere would
   remove the extensions from the app version):
   ```sh
   cp ../cf/shopify/shopify.app.<env>-cf.toml . && shopify app deploy --config <env>-cf
   ```
   From this moment the admin, the proxy and the TOML webhooks go to the worker.
2. **Remove the Shopify connection in this Gadget env** (editor → switch env → Settings → Plugins →
   Shopify → the app → Remove app). Gadget refreshes tokens in the background on its own; until
   its connection is gone it will rotate the worker's copies. Merchants keep the app.
3. **Export from Gadget's API again, right now.** Gadget no longer gets admin or proxy traffic,
   so it stops using (and rotating) the refresh tokens.
4. **Import with fresh credentials**:
   (The tool does this step: export → `import-shops --overwrite-credentials` → delta of app models.)
   Never pass `--overwrite-credentials` again after this: the worker rotates tokens from here on.
5. **Verify every shop** (and again the next day):
   ```sh
   curl -H "Authorization: Bearer $OPS_TOKEN" https://<worker>/ops/shops | jq
   ```
   Expect `failed: 0`, a `plan` on each shop that pays, and `gadgetWebhooks` listing the leftover
   Gadget subscriptions.
6. **Remove the Gadget webhooks**, dry run first:
   ```sh
   curl -X POST -H "Authorization: Bearer $OPS_TOKEN" https://<worker>/ops/cleanup-webhooks -d '{}'
   curl -X POST -H "Authorization: Bearer $OPS_TOKEN" https://<worker>/ops/cleanup-webhooks -d '{"dryRun":false}'
   ```
   Re-run `/ops/shops` and check that `gadgetWebhooks` is empty everywhere.
7. **Smoke test** (the tool asks the questions from `smokeTests` in `migrate.config.json`):
   - Open the app on 1–2 stores and use its main screens, plans/paywall included.
   - Trigger the app's storefront / webhook features for real.
   - `npx wrangler tail` (prod: `npx wrangler tail --env production`) shows no errors.
8. **Any shop red in `/ops/shops`**: it self-heals when the merchant opens the app. If it's a
   paying merchant, email them to open the app. Closed/frozen stores show as `–` and can be ignored.

## 3. Rollback

`npm run migrate -- <env> rollback` (redeploys the old Gadget TOML). It
takes effect immediately. Keep Gadget prod untouched for **2 weeks**.

- Data the worker created in the meantime exists only in Neon. Re-create it in Gadget if needed.
- Shops whose refresh token the worker already rotated have stale credentials in Gadget. Gadget
  re-runs OAuth when the merchant opens the app.
- Step 5 deleted Gadget's per-shop webhooks. That's deliberate: if Gadget keeps handling them,
  it may refresh a token and rotate it out from under the worker. On rollback, re-register them
  in Gadget (Shopify connection → re-register webhooks), or they come back when merchants reopen
  the app.

## 4. After 2 weeks

- Delete the Gadget env, and move `gadget/` to an archive branch.
- Make the `-cf` TOMLs the default configs in the Shopify app folder.
