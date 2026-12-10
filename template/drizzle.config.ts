import { defineConfig } from "drizzle-kit";
// @ts-ignore -- drizzle-kit (ts-expect-error fails once an app adds @types/node) runs in Node; worker tsconfig has no node types
import { readFileSync } from "node:fs";

// Fall back to .dev.vars so `npm run db:migrate` / `db:push` work without
// exporting DATABASE_URL first (it's already there for `wrangler dev`).
if (!process.env.DATABASE_URL) {
  try {
    const vars = readFileSync(".dev.vars", "utf8");
    const match = vars.match(/^DATABASE_URL=(.*)$/m);
    if (match) {
      process.env.DATABASE_URL = match[1].trim().replace(/^["']|["']$/g, "");
    }
  } catch {
    // .dev.vars missing — DATABASE_URL must come from the environment
  }
}

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
