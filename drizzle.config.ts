import { defineConfig } from "drizzle-kit";

/**
 * Drizzle Kit (development tool only; never runs on Vercel).
 *   npm run db:generate  → writes a new SQL migration in drizzle/ from lib/db/schema.ts (no database needed)
 *   npm run db:migrate   → applies the migrations to the database in DATABASE_URL_UNPOOLED
 * Migrations use Neon's DIRECT (unpooled) connection string; the app itself uses the pooled DATABASE_URL.
 * The connection string is read from the environment only (never written into a file).
 */
export default defineConfig({
  dialect: "postgresql",
  schema: "./lib/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL ?? "" },
  strict: true,
  verbose: false,
});
