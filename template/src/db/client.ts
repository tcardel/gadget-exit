import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Env } from "../env";
import * as schema from "./schema";

/**
 * Create a Drizzle client bound to this request's env.
 *
 * postgres-js over TCP — the only driver that works with Hyperdrive
 * (drizzle-orm/neon-http speaks Neon's HTTP API, which Hyperdrive's
 * postgres:// connection string is not). Works against a raw Neon URL too,
 * so one driver covers HYPERDRIVE (prod) and DATABASE_URL (local dev).
 * prepare:false is required through Hyperdrive's transaction-mode pooler.
 */
export function createDb(env: Env) {
  const connectionString = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      "No database connection string: bind HYPERDRIVE or set DATABASE_URL"
    );
  }
  return drizzle(postgres(workerSafeUrl(connectionString), { prepare: false }), { schema });
}

export type Db = ReturnType<typeof createDb>;

/**
 * Neon connection strings carry channel_binding=require (SCRAM-SHA-256-PLUS).
 * Channel binding needs the TLS server certificate, which Workers' socket API
 * doesn't expose — auth fails inside the Worker while the same URL works in
 * Node. sslmode=require still enforces TLS.
 */
export function workerSafeUrl(url: string) {
  try {
    const u = new URL(url);
    u.searchParams.delete("channel_binding");
    return u.toString();
  } catch {
    return url;
  }
}
