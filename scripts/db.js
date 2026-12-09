/**
 * Shared PostgreSQL pool for CLI scripts (migrate / seed / clean / reset).
 * Matches the real estate project pattern: uses DATABASE_URL when present,
 * otherwise individual DATABASE_* env vars.
 */

const { Pool } = require('pg');
require('dotenv').config();

const connectionString = process.env.DATABASE_URL ? process.env.DATABASE_URL.trim() : '';

function shouldUseSsl(url) {
  if (process.env.DATABASE_SSL === 'true') return true;
  if (process.env.DATABASE_SSL === 'false') return false;
  if (!url) return false;
  return !/localhost|127\.0\.0\.1/.test(url) || /sslmode=require/i.test(url);
}

const pool = new Pool(
  connectionString
    ? {
        connectionString,
        ssl: shouldUseSsl(connectionString) ? { rejectUnauthorized: false } : false,
      }
    : {
        host: process.env.DATABASE_HOST,
        port: process.env.DATABASE_PORT ? parseInt(process.env.DATABASE_PORT, 10) : undefined,
        database: process.env.DATABASE_NAME,
        user: process.env.DATABASE_USER,
        ...(process.env.DATABASE_PASSWORD ? { password: process.env.DATABASE_PASSWORD } : {}),
        ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : false,
      }
);

/**
 * Run a callback inside a transaction and always release the pool.
 */
const runInTransaction = async (name, fn) => {
  const client = await pool.connect();
  try {
    console.log(`Starting ${name}...\n`);
    await client.query('BEGIN');
    await fn(client);
    await client.query('COMMIT');
    console.log(`\n${name} completed successfully!`);
  } catch (error) {
    await client.query('ROLLBACK');
    console.error(`\n${name} failed:`, error.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
};

module.exports = { pool, runInTransaction };

