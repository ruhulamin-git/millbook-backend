import { Pool, types, type PoolClient, type QueryResultRow } from "pg";
import { randomUUID } from "crypto";
import dotenv from "dotenv";

// Keep PostgreSQL DATE (OID 1082) as exact 'YYYY-MM-DD' strings so UTC+6 / Asia/Dhaka servers never shift dates
types.setTypeParser(1082, (val: string) => val);
// Parse BIGINT (OID 20) and NUMERIC/DECIMAL (OID 1700) into JS numbers cleanly
types.setTypeParser(20, (val: string) => {
  const n = Number(val);
  return Number.isSafeInteger(n) ? n : val;
});
types.setTypeParser(1700, (val: string) => parseFloat(val));

dotenv.config();

const connectionString = process.env.DATABASE_URL?.trim() || undefined;

function shouldUseSsl(url?: string): boolean {
  if (process.env.DATABASE_SSL === "true") return true;
  if (process.env.DATABASE_SSL === "false") return false;
  if (!url) return false;
  return !/localhost|127\.0\.0\.1/.test(url) || /sslmode=require/i.test(url);
}

const pool = new Pool(
  connectionString
    ? {
        connectionString,
        ssl: shouldUseSsl(connectionString) ? { rejectUnauthorized: false } : false,
        max: 20,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
      }
    : {
        host: process.env.DATABASE_HOST,
        port: process.env.DATABASE_PORT ? parseInt(process.env.DATABASE_PORT, 10) : undefined,
        database: process.env.DATABASE_NAME,
        user: process.env.DATABASE_USER,
        ...(process.env.DATABASE_PASSWORD ? { password: process.env.DATABASE_PASSWORD } : {}),
        ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : false,
        max: 20,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 10000,
      }
);

pool.on("error", (err) => {
  console.error("Database pool idle client error:", err.message);
});

export type DbClient = Pool | PoolClient;

export function newId(): string {
  return randomUUID();
}

export async function query<T extends QueryResultRow = Record<string, any>>(
  sql: string,
  params: unknown[] = [],
  client: DbClient = pool
): Promise<T[]> {
  const res = await client.query<T>(sql, params);
  return res.rows;
}

export async function queryOne<T extends QueryResultRow = Record<string, any>>(
  sql: string,
  params: unknown[] = [],
  client: DbClient = pool
): Promise<T | null> {
  const res = await client.query<T>(sql, params);
  return res.rows[0] ?? null;
}

export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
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

export default pool;
export { pool };

