import { neon } from "@neondatabase/serverless";
import { SCHEMA_SQL } from "./schema";

// One tiny interface over Postgres, so the same SQL runs on:
//   - Neon (production, via its HTTP driver: no connection pool needed on serverless)
//   - PGlite (Postgres compiled to WebAssembly, in-process: tests and local dev
//     without a DATABASE_URL). PGlite also ships pgvector, so the semantic cache
//     runs locally exactly as it does in production.
// The schema is created on first use (every statement is idempotent).

export interface Db {
  query<T = Record<string, any>>(text: string, params?: unknown[]): Promise<T[]>;
}

/** Wraps a raw query function so the schema exists before the first query. */
export function withSchema(raw: (text: string, params?: unknown[]) => Promise<any[]>): Db {
  let ready: Promise<void> | null = null;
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
    async query(text, params) {
      await ensure();
      return raw(text, params);
    },
  };
}

export function neonDb(databaseUrl: string): Db {
  const sql = neon(databaseUrl);
  return withSchema((text, params) => sql.query(text, params ?? []) as Promise<any[]>);
}

/**
 * In-process Postgres for tests and local development. Loaded lazily, so
 * production (Neon) never loads the WebAssembly build.
 */
export function pgliteDb(): Db {
  let pg: Promise<any> | null = null;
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
