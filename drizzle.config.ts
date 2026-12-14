import { defineConfig } from "drizzle-kit";

/**
 * Drizzle Kit config for the AdminBolt PostgreSQL database.
 * lib/db/schema.ts was originally generated from a pg_dump
 * (scripts/gen-drizzle-schema.mjs); check constraints, indexes, triggers
 * (scripts/cutover/triggers.sql) and functions live in SQL, not Drizzle.
 * Never run `drizzle-kit push` against production without a fresh backup
 * (docs/BACKUP_PLAN.md) and a reviewed diff.
 */
export default defineConfig({
  dialect: "postgresql",
  schema: "./lib/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "postgresql://linklazy_user@localhost:5432/linklazy_db",
  },
});
