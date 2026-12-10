# gadget-exit

Move a live Shopify app off Gadget to **Cloudflare Workers + Neon Postgres + Drizzle** without
logging merchants out, losing webhooks, or rebuilding the admin UI.

It has been used on a production app with paying merchants. The pack has three parts:

- **A Worker template**: Shopify managed install (token exchange), session tokens, refresh-token
  rotation, webhook queue, app proxy signature, live App Pricing check. Your existing React +
  Polaris admin keeps working; only the Gadget client gets swapped for `fetch`.
- **A migration tool** (`npm run migrate -- <env>`). It exports shops and their tokens from
  Gadget's internal API and imports them into Postgres. It then deploys the new TOML, re-imports
  fresh tokens, checks that every shop works, deletes Gadget's leftover per-shop webhooks, and
  smoke-tests. It saves progress after each step, so you can resume, and it supports
  `status`, `redo <step>` and `rollback`.
- **Instructions for a coding agent** (`GADGET-EXIT.md`) to port the app-specific parts.

```
gadget-exit/
├── README.md           ← you are here
├── GADGET-EXIT.md      ← give this to your coding agent
└── template/           ← becomes <your-gadget-app>/cf
```

## Requirements

- Node 22+
- A Cloudflare account (`npx wrangler login`)
- A Neon project (`neon auth`)
- **In several Cloudflare accounts or Neon orgs?** Decide which one owns the app before you
  start, and tell your agent. `npx wrangler whoami` and `neon orgs list` show what you have access
  to. Set `"account_id"` in `cf/wrangler.jsonc` so deploys can't go to the wrong account.
- Shopify Partner access to the app (the template pins `@shopify/cli`)
- A **dev copy of the app** in Shopify. Every step runs there first.
- A Gadget API key with the **system-admin** role, one per Gadget environment
  (Gadget editor → Settings → API Keys)

## Quick start

Work inside your existing Gadget app's repo (the folder you `ggt` sync, with `api/`, `web/`,
`settings.gadget.ts` and your `shopify.app.*.toml` files). The new app lives next to the Gadget
code in a `cf/` folder, so both versions sit side by side until the cutover is done.

```sh
cd path/to/your-gadget-app
git checkout -b migrate-cloudflare && git add -A && git commit -m "Gadget baseline"   # rollback point

cp -R path/to/gadget-exit/template cf               # → your-gadget-app/cf
cp path/to/gadget-exit/GADGET-EXIT.md cf/            # instructions for your agent
cd cf
npm install && npm --prefix web install
npm run init        # app slug, client ids, Gadget slug, scopes, Neon project, …
npm test            # platform suite: must pass before you start
```

Resulting layout:

```
your-gadget-app/
├── api/ web/ settings.gadget.ts …   ← Gadget code, untouched (the agent reads it)
├── shopify.app.*.toml, extensions/  ← existing Shopify config (init asks where it is)
└── cf/                              ← the new Cloudflare app + migration tool
```

Then open a coding agent in `your-gadget-app/` and tell it: *"Follow cf/GADGET-EXIT.md."* It
inventories what's live, ports models, routes, webhooks and the frontend into `cf/`, writes the
import scripts and tests, and stops before anything is deployed. You can also follow it yourself.

## Test the tooling without touching anything

| Command | What it does |
|---|---|
| `npm test` | Runs the whole migration locally: the real import scripts and worker code against an in-process Postgres, a fake Shopify (with token rotation) and a fake Gadget. No network. |
| `GADGET_API_KEY=… npm run check-export -- dev` | Read-only export from Gadget, then a summary: shops, credentials, record counts. Never prints a token. Safe to run against prod. |
| `npm run migrate -- dev --dry-run` | Walks every real step. Deploys and writes are printed, not run. Imports go into a throwaway local database. |

## Migrate

```sh
npm run migrate -- dev           # the dev app: no real merchants
npm run migrate -- production    # once dev has gone smoothly
```

The tool stops when it needs you:
- the Shopify API secret
- the Gadget key
- confirming the IP allowlist
- typing the env name to cut over
- the smoke test questions

`template/RUNBOOK.md` explains every step and the rollback.

**Before production:** if the app limits Admin API access by IP (Dev Dashboard → app →
Settings), allow Cloudflare (AS13335, AS132892). Otherwise every shop fails with 403 after the
cutover.

**Cut Gadget off from Shopify during the cutover.** Gadget refreshes Shopify tokens on its own in
the background, even with no traffic and no scheduled actions, and every refresh kills the copy
the worker imported (a day later almost every shop fails with `401`). So right after the new TOML
is deployed and before the fresh import, go to the Gadget editor, switch to that environment, and
open Settings → Plugins → Shopify → your app → **Remove app**. That only removes Gadget's
connection; merchants keep the app. The tool asks you to confirm this. Removing the connection also stops
Gadget's scheduled actions from calling Shopify, so you don't have to edit or deploy Gadget
itself; just make sure each scheduled action has been ported to a cron in the worker.

**After cutover:** leave the Gadget env untouched for 2 weeks so you can roll back.

## Notes

- The Shopify TOMLs include `[network_access]`. Shopify requires it from 2026-12-08 for apps
  with an app proxy, theme extension, script tags or `write_themes`.
- `.migrate/` stores state and Gadget exports, and those contain live tokens. Both it and
  `.dev.vars` are gitignored. Never share them.
- The "Known traps" list at the end of `GADGET-EXIT.md` covers each problem hit in real runs.
  Read it.
