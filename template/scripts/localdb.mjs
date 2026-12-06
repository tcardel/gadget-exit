// Throwaway in-process Postgres (PGlite over a TCP socket) with the real
// drizzle migrations applied. Used by the test suite and --dry-run.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";

const DRIZZLE_DIR = resolve(import.meta.dirname, "..", "drizzle");

export async function startLocalDb() {
  const db = await PGlite.create();
  for (const f of readdirSync(DRIZZLE_DIR).filter((f) => f.endsWith(".sql")).sort()) {
    for (const stmt of readFileSync(join(DRIZZLE_DIR, f), "utf8").split("--> statement-breakpoint")) {
      if (stmt.trim()) await db.exec(stmt);
    }
  }
  const port = 15000 + Math.floor(Math.random() * 20000);
  const server = new PGLiteSocketServer({ db, port, host: "127.0.0.1", maxConnections: 20 });
  await server.start();
  return {
    url: `postgres://postgres:postgres@127.0.0.1:${port}/postgres?sslmode=disable`,
    pg: db,
    async stop() {
      await server.stop();
      await db.close();
    },
  };
}
