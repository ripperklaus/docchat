import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { closePool, getPool } from "./pool.js";

const here = path.dirname(fileURLToPath(import.meta.url));

function migrationsDir(): string {
  // Works both from src/ (tsx) and dist/ (compiled; SQL copied next to it).
  for (const candidate of [path.join(here, "migrations"), path.join(here, "../../src/db/migrations")]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("migrations directory not found");
}

export async function migrate(): Promise<void> {
  const pool = getPool();
  const client = await pool.connect();
  try {
    // Serialise concurrent migrators (e.g. two API replicas starting at once).
    await client.query("SELECT pg_advisory_lock(727274)");
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set(
      (await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name),
    );
    const dir = migrationsDir();
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      const sql = fs.readFileSync(path.join(dir, file), "utf8").replaceAll("{{DIMS}}", String(config.ai.embeddingDims));
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        console.log(`[migrate] applied ${file}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(727274)").catch(() => {});
    client.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate()
    .then(() => closePool())
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
