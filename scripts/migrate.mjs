// Optional: create the schema up front. The gateway also does this on first use.
// Usage: DATABASE_URL=... npm run db:migrate
import { neon } from "@neondatabase/serverless";
import { readFileSync } from "node:fs";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const sql = neon(url);
const src = readFileSync(new URL("../packages/core/src/schema.ts", import.meta.url), "utf8");
const statements = [...src.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
for (const s of statements) await sql.query(s);
console.log(`applied ${statements.length} statements`);
