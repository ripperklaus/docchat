import pg from "pg";
import pgvector from "pgvector/pg";
import { config } from "../config.js";

export type Db = pg.PoolClient;

let pool: pg.Pool | null = null;

export function getPool(): pg.Pool {
  if (!pool) {
    // Vectors are sent as text literals ('[0.1,0.2,...]') and never read back, so no type registration needed.
    pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = null;
    await p.end();
  }
}

async function tx<T>(fn: (db: Db) => Promise<T>, setup?: (db: Db) => Promise<void>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    if (setup) await setup(client);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Runs `fn` in a transaction as the restricted `docchat_app` role with `app.user_id` set.
 * Postgres Row-Level Security then hides every row that belongs to another user,
 * even if a query forgets its `WHERE user_id = ...` clause.
 */
export function withUser<T>(userId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  if (!/^[0-9a-f-]{36}$/i.test(userId)) throw new Error("withUser: invalid user id");
  return tx(fn, async (db) => {
    await db.query("SET LOCAL ROLE docchat_app");
    await db.query("SELECT set_config('app.user_id', $1, true)", [userId]);
  });
}

/** System-level transaction (auth lookups, job claiming). Bypasses RLS: keep usage minimal. */
export function withSystem<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return tx(fn);
}

export function toVector(v: number[]): string {
  return pgvector.toSql(v) as string;
}
