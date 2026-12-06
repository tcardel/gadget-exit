#!/bin/sh
# wrangler dev needs a Postgres string to emulate the HYPERDRIVE binding.
# Reuse the DATABASE_URL already stored in .dev.vars (dev Neon branch).
set -e
cd "$(dirname "$0")/.."

if [ -z "$CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE" ]; then
  export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="$(
    node -p "require('fs').readFileSync('.dev.vars','utf8').match(/^DATABASE_URL=(.*)$/m)?.[1]?.trim().replace(/^['\"]|['\"]$/g,'') ?? ''"
  )"
fi

exec npx wrangler dev "$@"
