import { defineConfig } from "drizzle-kit";

/**
 * Drizzle Kit config for the AdminBolt PostgreSQL migration.
 * Schema source of truth during migration is the pg_dump SQL file;
 * lib/db/schema.ts is generated from it (scripts/gen-drizzle-schema.mjs).
 * Do not run `drizzle-kit push` against production until cutover —
 * see docs/migration-runbook.md.
 */
export default defineConfig({
  dialect: "postgresql",
  schema: "./lib/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgresql://linklazy_user@localhost:5432/linklazy_db",
  },
});
