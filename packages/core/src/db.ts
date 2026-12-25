import { neon } from "@neondatabase/serverless";
import { SCHEMA_SQL } from "./schema";

// One tiny interface over Postgres, so the same SQL runs on:
//   - Neon (production, via its HTTP driver: no connection pool needed on serverless)
//   - PGlite (Postgres compiled to WebAssembly, in-process: tests and local dev
//     without a DATABASE_URL). PGlite also ships pgvector, so the semantic cache
//     runs locally exactly as it does in production.
// The schema is created on first use (every statement is idempotent).

/** The one database interface: run SQL with $1-style parameters and get rows back. */
export interface Db {
  /**
   * Runs one SQL statement.
   * @param text - SQL with $1, $2... placeholders.
   * @param params - Values for the placeholders.
   * @returns The result rows.
   */
  query<T = Record<string, any>>(text: string, params?: unknown[]): Promise<T[]>;
}

/**
 * Wraps a raw query function so the schema is created before the first query.
 * If creating the schema fails, the next query tries again.
 * @param raw - A function that runs SQL and returns rows.
 * @returns A Db that runs the schema once, then passes queries through.
 */
export function withSchema(raw: (text: string, params?: unknown[]) => Promise<any[]>): Db {
  let ready: Promise<void> | null = null;
  /**
   * Runs the schema statements once and remembers the result.
   * @returns A promise that resolves when the schema exists.
   */
  const ensure = () => {
    ready ??= (async () => {
      for (const stmt of SCHEMA_SQL) await raw(stmt);
    })().catch((e) => {
      ready = null; // try again on the next query
      throw e;
    });
    return ready;
  };
  return {
    /**
     * Runs a query after making sure the schema exists.
     * @param text - SQL text.
     * @param params - Placeholder values.
     * @returns The result rows.
     */
    async query(text, params) {
      await ensure();
      return raw(text, params);
    },
  };
}

/**
 * Connects to Neon Postgres over its HTTP driver (no connection pool needed on serverless).
 * @param databaseUrl - The Postgres connection string (DATABASE_URL).
 * @returns A Db with the schema applied.
 */
export function neonDb(databaseUrl: string): Db {
  const sql = neon(databaseUrl);
  return withSchema((text, params) => sql.query(text, params ?? []) as Promise<any[]>);
}

/**
 * In-process Postgres (PGlite with pgvector) for tests and local development.
 * Loaded lazily, so production (Neon) never loads the WebAssembly build.
 * @returns A Db with the schema applied.
 */
export function pgliteDb(): Db {
  let pg: Promise<any> | null = null;
  /**
   * Starts PGlite on first use and reuses it afterwards.
   * @returns A promise of the PGlite instance.
   */
  const open = () =>
    (pg ??= (async () => {
      // Module names in variables keep bundlers from pulling PGlite into the Vercel build.
      const pgliteName = "@electric-sql/pglite";
      const vectorName = "@electric-sql/pglite-pgvector";
      const { PGlite } = await import(/* webpackIgnore: true */ pgliteName);
      const { vector } = await import(/* webpackIgnore: true */ vectorName);
      return PGlite.create({ extensions: { vector } });
    })());
  return withSchema(async (text, params) => {
    const db = await open();
    const res = await db.query(text, params ?? []);
    return res.rows;
  });
}
