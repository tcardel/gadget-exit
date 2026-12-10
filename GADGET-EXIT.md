# Moving a Gadget Shopify app to Cloudflare: instructions for a coding agent

You are porting a Shopify app off Gadget onto Cloudflare Workers + Neon + Drizzle. The app has
**live merchants**, so nothing is allowed to break for them during the switch.

**This pack** (the folder this file is in):
- `template/`: the platform layer: worker skeleton, Shopify auth, migration tool, tests. Copy it
  to `<app repo>/cf/` and run `npm run init` to fill the placeholders.

Your job is the app-specific part. The cutover itself (export, import, deploy, verify, rollback)
is already automated by `scripts/migrate.mjs`, and the human runs it.

## 0. Ground rules

- **Confirm the accounts/orgs before creating anything.** The human may belong to several
  Cloudflare accounts, Neon orgs and Shopify orgs (personal + company + clients). Check
  `npx wrangler whoami` (lists every account), `neon orgs list` / `neon me`, and
  `shopify app info`, then **ask the human which one the app belongs to**. Never assume the
  default. Then pin it: `"account_id"` in `wrangler.jsonc` (top level; it's not a secret),
  `--org-id` on Neon commands that create things, and the Neon project id in
  `migrate.config.json`.

- **Never deploy a TOML, run `shopify app deploy`, or run `npm run migrate` without `--dry-run`.**
  Those move live merchant traffic. The human does them.
- Work in a new folder `cf/` inside the app repo, on a branch. Commit the current Gadget state
  first, so there is a clean version to roll back to.
- Keep the existing admin UI (React + Polaris version as-is). Only swap the Gadget client for
  fetch calls. **Do not rewrite it in newer Polaris.**
- Keep scopes identical to the Gadget app's (`settings.gadget.ts`), or merchants get a
  re-consent prompt.
- Every TOML needs a `[network_access]` section (required by Shopify from 2026-12-08 for apps with
  an app proxy, theme app extension, script tags or `write_themes`). `allowed_sources` lists every
  external origin the app's **storefront** code loads from or calls (a theme extension calling the
  backend directly means listing the worker URL; leave out the app proxy and Shopify-served
  assets). `allowed_navigation_hosts` lists external sites the storefront links to. Use `[]` when
  there are none. If the app is still on Gadget when the deadline hits, add it to the Gadget TOMLs
  too, with the gadget.app origin if storefront code calls it directly.

## 1. Inventory: what is actually live?

Gadget apps accumulate dead code. Before porting anything, find what is used:

- Frontend: the routes in `web/App.jsx`. Follow each page's imports and list every `api.*`,
  `useFindMany`, `useFindFirst`, `useAction` and `useGlobalAction` call.
- Backend (also list every Gadget `scheduler` trigger: each one must be ported to a cron):
  - `api/routes/*`: storefront, app proxy and public endpoints.
  - Actions and model actions reachable from those, from webhooks, or from schedulers
    (`options.triggers` with `scheduler` / `shopify`).
- `settings.gadget.ts` → `enabledModels`: the Shopify models Gadget syncs over webhooks.
  Each one means webhook topics you must now handle (or drop if unused).
- The app's TOMLs: app proxy subpath, webhooks, compliance topics.
- `extensions/`: Flow triggers, UI extensions. Note which call back into the backend.

**Write down the list and show it to the human before porting.** Ask about anything ambiguous,
for example whether prod merchants still use an old feature.

## 2. Set up `cf/` from `template/`

```sh
cp -R <pack>/template <app repo>/cf && cd <app repo>/cf && npm install && npm --prefix web install
npm run init      # asks for app slug, client ids, Gadget slug, scopes, Neon project, ...
npm test          # the platform suite must pass before you change anything
```

What you get, and what to touch:

| File | Action |
|---|---|
| `src/lib/shopify/*`, `src/db/client.ts`, `src/routes/ops.ts`, `scripts/*` | don't edit (unless you find a bug; then fix it in the pack too) |
| `src/index.ts` | keep `/health`, `/webhooks`, `/ops`, the `/api/*` middleware (provision + self-heal), SPA fallback, cron; add app routes at the marked spots |
| `src/queue/consumer.ts` | keep the structure; add handlers and job kinds |
| `src/db/schema.ts` | keep `shops` + `webhook_events`; add app tables |
| `migrate.config.json`, `wrangler.jsonc`, `shopify/*.toml` | filled by init; add app imports, webhooks, crons, proxy |
| `test/platform.test.ts` | keep; add `test/migration.test.ts` for the app parts |
| `web/` | minimal Polaris 12 shell; replace with the app's real frontend (step 5) |

## 3. Schema (`src/db/schema.ts`)

- Keep `shops` and `webhook_events` exactly as the template has them. Add app-specific columns to
  `shops` from the Gadget `shopifyShop` custom `fields` the live code reads.
- One table per **live** Gadget model you're migrating. Port only the fields the live code uses.
  Gadget type → Drizzle:

  | Gadget | Drizzle |
  |---|---|
  | `string`, `email`, `url`, `enum`, `color` | `text` |
  | `text`, `richText`, `json`, `roleList`, `file`, `vector`, enum with `acceptMultipleSelections` | `jsonb` |
  | `number` | `integer` / `numeric` / `doublePrecision` (check `decimals`) |
  | `boolean` | `boolean` |
  | `dateTime` | `timestamp(..., { withTimezone: true })` |
  | `belongsTo` | `bigint("<field>_id")` with an FK to the parent (`shops.id` for `shop`) |
  | `encryptedString`, `password` | `text` (it's stored in plain text now; flag this to the human) |
  | `hasMany`, `hasOne`, `hasManyThrough` | no column (it's a relation) |
  | `computed` (gelly) | no column; becomes a query where needed |

- App-model ids: `bigserial`. Imports keep the Gadget id. Afterwards the importer sets the
  sequence to `greatest(max(id), 1000000)` so new rows can never collide with a later delta
  import.
- Every query must filter by `shopId` from the session/proxy/webhook context. Gadget's gelly
  tenancy filters are gone, and forgetting this leaks data between shops.
- Regenerate the migration after editing the schema: `rm -rf drizzle && npx drizzle-kit generate`
  (the template ships one for the platform tables only; before first deploy, one migration is fine).

## 4. Config + import scripts

`migrate.config.json`: set the app name, Neon project, envs (worker URLs, Shopify client ids,
Gadget URLs, TOML names, queues), `scopes`, `imports`, and optionally `smokeTests`: the
yes/no questions the human answers after cutover. List every Gadget environment variable the
app needs under `appSecrets` (`name`, `required`, `description`); the migrate tool sets them as
worker secrets. Write them for this app's real features. The
defaults are generic. **`imports` lists exactly the Gadget
models to migrate, in dependency order** (`shopifyShop` first, always with `"credentials": true`).

Use `scripts/import-shops.mjs` as-is. For each other model, write
`scripts/import-<model>.mjs` modelled on `scripts/import-shops.mjs`:

- Input is the JSON array from Gadget's internal API (`gadget-export.mjs`). Field names are the
  Gadget API identifiers. `belongsTo` arrives as `<field>Id`, or as an object/id under `<field>`.
  Handle both.
- Resolve shop links through `shops.gadget_id`.
- Insert with the Gadget id and `onConflictDoNothing`, so the script is idempotent and safe to
  run as both the bulk import and the delta import.
- Self-references or cycles: insert with the FK null first, then a second pass of updates.
- **Mark side effects as already done.** If a row has a "sent", "triggered" or "processed" state
  that the new code's retry/sweep logic looks at, set it on import. Otherwise the new system
  re-fires (emails, Flow triggers, charges) for things Gadget already handled.

## 5. Port the app logic

- **Admin API**: one `/api/*` route per frontend call from the inventory. Keep the response shapes
  the frontend expects. Get the shop with `c.get("shopId")` and call Shopify through
  `shopifyClientFor(shop, { db, env })`. Never hand-roll Shopify fetches; the client handles
  token refresh.
- **Frontend**: copy only the live files into `cf/web/`. Rewrite `api.js` as a fetch wrapper
  that keeps the same method names as the Gadget client (`template/web/api.js` and
  `hooks/useApi.js`). Replace `GadgetProvider`/`useGadget` with the App Bridge CDN script and
  `window.shopify.idToken()`. Replace `process.env.GADGET_PUBLIC_*` with `/api/config`.
- **Storefront / app proxy routes**: mount them under `/proxy/*` and verify them with
  `verifyAppProxySignature`. Take the shop from the **signed `shop` query param**, never from the
  request body.
- **Webhooks**:
  - Every topic the live code needs goes in the TOMLs (`shopify/*-cf.toml`) and gets a handler in
    `queue/consumer.ts`.
  - Handlers must be idempotent (`webhook_events` dedup exists already).
  - Payloads are REST snake_case; GraphQL results are camelCase.
  - `enabledModels` that were only there for Gadget's sync and that nothing reads: drop them.
- **Work that must not be lost**: anything a customer or merchant triggers that calls Shopify
  (e.g. a storefront form that looks up an order) must survive a missing or dead token.
  Store it with status `pending`, enqueue a job kind in `queue/consumer.ts`, retry with
  backoff there, sweep unfinished rows from the `scheduled` handler, and re-enqueue the shop's
  pending rows at the "Hook" in the `/api/*` middleware after `provisionShop`. Pending rows are
  always eligible; rows with an inline attempt in flight need a minimum age (e.g. 5 min)
  so the sweep doesn't double-fire.
- **Billing**: if the app uses Shopify App Pricing, read
  `currentAppInstallation.activeSubscriptions` live (`src/services/subscription.ts`, already in the template). Don't sync a
  subscription table.
- **Schedulers**: Gadget `scheduler` triggers become `triggers.crons` in `wrangler.jsonc` plus
  the `scheduled` handler.
- **Secrets in Gadget code** (hardcoded tokens and keys): move them to `wrangler secret`, and
  tell the human to rotate them.

## 6. Tests (required before handing over)

Keep `test/platform.test.ts` passing and add `test/migration.test.ts` modelled on
the structure of `test/platform.test.ts` (same harness: `call`, `admin`, `webhook`, `drainQueue`,
`importFile`). It must use the real import scripts and
the real worker code against `startLocalDb()` with `fakeShopify()`/`fakeGadget()`, and cover:

1. Export paging, a bad key, and the hidden-credential refusal.
2. Imports: refresh-chain, offline-token, uninstalled and credential-less shops; re-run keeps
   credentials; `--overwrite-credentials` replaces them; every app model is idempotent; side
   effects are marked as done.
3. Every app route and webhook handler, including shop scoping (shop B must never see shop A's
   rows).
4. An expired imported token gets refreshed **and the rotated refresh token is persisted**, and
   a second Shopify call in the same request does not refresh again.
5. A shop with no or dead credentials: the work is kept as pending, the merchant opens the app,
   token exchange runs, and the pending work completes. The dead refresh chain is cleared.
6. `/ops/shops` and `/ops/cleanup-webhooks` (the dry run deletes nothing; the real run deletes
   only `gadget.app` hooks).

Done means:
- `npm run typecheck` passes.
- `npm test` passes.
- `npm --prefix web run build` passes.
- `npm run migrate -- dev --dry-run` gets through every step (it needs `GADGET_API_KEY`; ask the
  human, or check against a local fake Gadget via `GADGET_API_URL`).

## 7. Hand over to the human

Report:
- What's live and what was ported.
- What was dropped and why.
- Anything you couldn't verify.

Remind the human: right after the TOML cutover and before the fresh import, remove the Shopify
connection in that Gadget env, or Gadget keeps rotating every shop's token in the background.

The human then runs:

```sh
cd cf
GADGET_API_KEY=… npm run check-export -- dev        # read-only sanity check
npm run migrate -- dev --dry-run                     # walk-through
npm run migrate -- dev                               # real dev cutover (rehearsal)
npm run migrate -- production                        # after dev is boring
```

## Known traps (each one cost real debugging)

- **Gadget keeps refreshing tokens after cutover, even with no traffic and no schedules.** Gadget
  refreshes expiring Shopify tokens on its own in the background (observed: one batch refreshing
  every shop within seconds, ~12h after the import, with all app schedulers removed). Each refresh
  rotates the chain and kills the copy the worker imported. Symptom: hours to a day after cutover,
  almost every shop fails with `Token refresh failed …: 401`.
  **Fix: after the TOML cutover and BEFORE the fresh import, remove the Shopify connection in that
  Gadget env** (editor → switch env → Settings → Plugins → Shopify → the app → "Remove app"). That
  only removes Gadget's side; merchants keep the app. Removing it unregisters Gadget's webhooks
  (one last token use), so export after it. The tool asks for this in `fresh-import`.
  This also stops Gadget's scheduled actions from calling Shopify, so Gadget's code doesn't
  need editing or deploying (port each `scheduler` trigger to a cron in the worker). Recovery if shops already broke: remove the connection, then
  `npm run migrate -- <env> redo fresh-import` and `redo verify` (Gadget's DB holds the newest
  tokens), and verify again the next day. Rollback to Gadget afterwards means re-adding the
  connection; merchants re-auth when they open the app.
- **IP allowlist (Dev Dashboard → app → Settings).** If the app restricts Admin API access by IP
  (typically to Gadget's addresses), every Shopify call from the worker gets a 403 "IP restrictions"
  error after cutover. Allow Cloudflare (AS13335 + AS132892) or turn it off BEFORE the cutover. The
  tool asks for this, but check every env, since prod and dev apps have separate settings.

- **Refresh tokens rotate on every use.**
  - Export credentials only after the new TOML is live, because Gadget stops using them then.
  - Never re-import old credentials (that's why `--overwrite-credentials` is opt-in).
  - Always pass the same shop object through `adminGraphql`, so a second call sees the rotated
    token.
- **Token exchange gives non-expiring offline tokens.** `provisionShop` must clear any imported
  refresh chain, or the app keeps trying the dead one.
- **Old installs may have only a non-expiring `accessToken` and no `refreshToken`.** Import them.
- **App-proxy signature** = decoded `k=v` pairs (repeated keys joined with `,`), sorted,
  concatenated with **no separator**, hex HMAC. That's not the OAuth `&` form.
- **Gadget registers webhooks per shop via the API.** The TOML doesn't replace them;
  `/ops/cleanup-webhooks` does.
- **`grantedScopes`** comes back from the API as an array (the CSV export had a string).
- **Hyperdrive** needs `postgres-js` with `prepare: false`, not `neon-http`.
- **Neon URLs include `channel_binding=require`.** It works from Node but fails inside a Worker
  (no TLS channel binding there). `db/client.ts` strips it; keep `workerSafeUrl`.
- **`use_legacy_install_flow = false`** goes under `[access_scopes]`, and the CLI still wants
  `[auth] redirect_urls`.
- **Deploy TOMLs from the folder that holds `extensions/`.** Otherwise the deploy removes the
  extensions from the app version.
- **Workers `fetch` sends no `User-Agent`.** Some Shopify endpoints (e.g. the App Events API on
  `api.shopify.com`) answer an HTML 403 "Access denied" without one. Set a `User-Agent` on every
  outbound call to Shopify outside the Admin GraphQL client, and make the test fetch stub reject
  requests without one.
- **In-process PGlite + `spawnSync` = deadlock.** Spawn imports asynchronously.
- **Use the pinned Shopify CLI** (`@shopify/cli` in devDependencies, called by absolute path `cf/node_modules/.bin/shopify`; `npx` from `extensions/` falls back to the global one). Shopify
  rejects old global versions (it needed >= 3.84.1 in Dec 2026), and a pin keeps the tool working
  for whoever runs it.
- **Shopify CLI ignores the working directory under `npm run`.** It reads npm's `INIT_CWD`. Always
  pass `--path <app dir>`.
- **Multiple Cloudflare accounts / Neon orgs.** Without `account_id` in `wrangler.jsonc`, wrangler
  either prompts or picks the account it last used, so workers, queues and secrets can land in
  the wrong account (e.g. a personal one) and `wrangler tail` then can't find the worker. Neon
  creates projects in the default org unless given `--org-id`. Decide both with the human first.
