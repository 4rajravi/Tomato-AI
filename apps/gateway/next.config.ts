import type { NextConfig } from "next";

const config: NextConfig = {
  // @tomato/core is TypeScript source inside the monorepo; Next compiles it.
  transpilePackages: ["@tomato/core"],
  // PGlite (in-process Postgres for local dev) is loaded at runtime only when
  // DATABASE_URL is missing, so it must not be bundled.
  serverExternalPackages: ["@electric-sql/pglite", "@electric-sql/pglite-pgvector"],
};

export default config;
