import { Router, type Request, type Response } from "express";
import { spawn } from "child_process";
import bcrypt from "bcryptjs";
import pool, { newId } from "../../config/database";
import { AppError, asyncHandler, forbidden } from "../../lib/errors";
import { requireOwner } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

export const backupRouter = Router();

/**
 * Tables preserved during Factory Reset so the Owner stays logged in and
 * the mill retains its organization profile, RBAC roles, settings, and base units.
 */
const PRESERVED_TABLES = [
  "Organization",
  "User",
  "Membership",
  "CustomRole",
  "AppSetting",
  "Unit",
  "UnitConversion",
] as const;

/**
 * Format timestamp for backup filename: YYYYMMDD-HHMMSS
 */
function formatStamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Escape a JS value into a safe PostgreSQL SQL literal
 */
function toSqlLiteral(val: unknown, udtName: string): string {
  if (val === null || val === undefined) return "NULL";
  if (typeof val === "boolean") return val ? "TRUE" : "FALSE";
  if (typeof val === "bigint") return val.toString();
  if (typeof val === "number") return Number.isFinite(val) ? String(val) : "NULL";
  if (Buffer.isBuffer(val)) {
    return `'\\x${val.toString("hex")}'::bytea`;
  }
  if (val instanceof Date) {
    return `'${val.toISOString().replace(/'/g, "''")}'`;
  }
  // PostgreSQL array columns (udt_name starts with '_')
  if (Array.isArray(val) && udtName.startsWith("_")) {
    const items = val.map((item) => {
      if (item === null || item === undefined) return "NULL";
      const s = String(item).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      return `"${s}"`;
    });
    const arrayLiteral = `{${items.join(",")}}`;
    return `'${arrayLiteral.replace(/'/g, "''")}'`;
  }
  // JSON / JSONB or plain objects/arrays
  if (udtName === "json" || udtName === "jsonb" || typeof val === "object") {
    const jsonStr = typeof val === "string" ? val : JSON.stringify(val);
    return `'${jsonStr.replace(/'/g, "''")}'::${udtName === "json" ? "json" : "jsonb"}`;
  }
  const str = String(val);
  if (str.includes("\n") || str.includes("\r") || str.includes("\\")) {
    const escaped = str
      .replace(/\\/g, "\\\\")
      .replace(/'/g, "''")
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n");
    return `E'${escaped}'`;
  }
  return `'${str.replace(/'/g, "''")}'`;
}

/**
 * Try running native `pg_dump`. Resolves with full SQL Buffer on success,
 * or null if `pg_dump` is unavailable or incompatible (triggers pure-SQL fallback).
 */
function tryPgDump(): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const args: string[] = [
      "--no-owner",
      "--no-acl",
      "--clean",
      "--if-exists",
      "--inserts",
      "--encoding=UTF8",
    ];

    const env: NodeJS.ProcessEnv = { ...process.env };

    if (process.env.DATABASE_URL) {
      args.push(process.env.DATABASE_URL);
    } else {
      if (process.env.DATABASE_HOST) args.push("-h", process.env.DATABASE_HOST);
      if (process.env.DATABASE_PORT) args.push("-p", process.env.DATABASE_PORT);
      if (process.env.DATABASE_USER) args.push("-U", process.env.DATABASE_USER);
      if (process.env.DATABASE_NAME) args.push("-d", process.env.DATABASE_NAME);
      if (process.env.DATABASE_PASSWORD) env.PGPASSWORD = process.env.DATABASE_PASSWORD;
    }

    const child = spawn("pg_dump", args, { env });
    const chunks: Buffer[] = [];
    let settled = false;

    const done = (buf: Buffer | null) => {
      if (!settled) {
        settled = true;
        resolve(buf);
      }
    };

    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", () => done(null));
    child.on("close", (code) => {
      if (code === 0 && chunks.length > 0) {
        done(Buffer.concat(chunks));
      } else {
        done(null);
      }
    });
  });
}

/**
 * Pure-Node consistent PostgreSQL SQL dump fallback (works in any container without pg_dump
 * or when local pg_dump version differs from managed PostgreSQL like Neon).
 */
async function generatePureSqlDump(): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");

    const dbRes = await client.query<{ db_name: string }>("SELECT current_database() AS db_name");
    const dbName = dbRes.rows[0]?.db_name || "millbooks";

    const tablesRes = await client.query<{ tablename: string }>(`
      SELECT tablename
      FROM pg_tables
      WHERE schemaname = 'public'
      ORDER BY tablename ASC
    `);
    const tableNames = tablesRes.rows.map((r) => r.tablename);

    const lines: string[] = [
      `-- ============================================================`,
      `-- MillBooks Full Database Backup (Point-in-Time Consistent SQL Dump)`,
      `-- Database : ${dbName}`,
      `-- Exported : ${new Date().toISOString()}`,
      `-- Tables   : ${tableNames.length}`,
      `-- Restore  : psql -U postgres -d ${dbName} < <backup-file.sql>`,
      `-- ============================================================`,
      ``,
      `BEGIN;`,
      `SET session_replication_role = 'replica';`,
      ``,
    ];

    if (tableNames.length > 0) {
      const quotedAll = tableNames.map((t) => `"public"."${t}"`).join(", ");
      lines.push(`TRUNCATE TABLE ${quotedAll} RESTART IDENTITY CASCADE;`);
      lines.push(``);
    }

    for (const table of tableNames) {
      const colRes = await client.query<{
        column_name: string;
        udt_name: string;
        column_default: string | null;
      }>(
        `SELECT column_name, udt_name, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1
         ORDER BY ordinal_position ASC`,
        [table]
      );
      const cols = colRes.rows;
      if (cols.length === 0) continue;

      const dataRes = await client.query<Record<string, unknown>>(`SELECT * FROM "public"."${table}"`);
      lines.push(`-- Table: ${table} (${dataRes.rows.length} rows)`);

      if (dataRes.rows.length > 0) {
        const colList = cols.map((c) => `"${c.column_name}"`).join(", ");
        for (const row of dataRes.rows) {
          const vals = cols.map((c) => toSqlLiteral(row[c.column_name], c.udt_name)).join(", ");
          lines.push(`INSERT INTO "public"."${table}" (${colList}) VALUES (${vals});`);
        }
      }

      for (const c of cols) {
        if (c.column_default && c.column_default.includes("nextval(")) {
          lines.push(
            `SELECT setval(pg_get_serial_sequence('"public"."${table}"', '${c.column_name}'), COALESCE((SELECT MAX("${c.column_name}") FROM "public"."${table}"), 1), EXISTS(SELECT 1 FROM "public"."${table}"));`
          );
        }
      }

      lines.push(``);
    }

    lines.push(`SET session_replication_role = 'origin';`);
    lines.push(`COMMIT;`);
    lines.push(``);

    await client.query("COMMIT");
    return lines.join("\n");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Strictly verify caller holds the active Owner (Super Admin) role in DB
 * and return their password hash when needed.
 */
async function getActiveSuperAdmin(
  userId?: string,
  orgId?: string
): Promise<{ id: string; orgId: string; passwordHash: string } | null> {
  if (!userId || !orgId) return null;
  const res = await pool.query<{ id: string; passwordHash: string; role: string }>(
    `SELECT u."id", u."passwordHash", m."role"
     FROM "User" u
     JOIN "Membership" m ON m."userId" = u."id"
     WHERE u."id" = $1
       AND m."organizationId" = $2
       AND u."isActive" = true
       AND u."deletedAt" IS NULL
       AND m."role" = 'OWNER'
     LIMIT 1`,
    [userId, orgId]
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    orgId,
    passwordHash: String(row.passwordHash || ""),
  };
}

/**
 * GET /api/v1/backup/download
 * Streams/downloads a complete PostgreSQL .sql backup of the entire database.
 * Access: Owner (Super Admin) ONLY (not allowed while previewing as Manager).
 */
backupRouter.get(
  "/download",
  requireOwner,
  asyncHandler(async (req: Request, res: Response) => {
    if (req.authUser.viewingAs || !(await getActiveSuperAdmin(req.authUser.id, req.authUser.orgId))) {
      throw forbidden("Only Owner (Super Admin) can download full database backups");
    }

    const filename = `millbooks-db-backup-${formatStamp(new Date())}.sql`;

    let dumpBuffer = await tryPgDump();
    let engine = "pg_dump";

    if (!dumpBuffer) {
      const sqlText = await generatePureSqlDump();
      dumpBuffer = Buffer.from(sqlText, "utf8");
      engine = "sql-snapshot";
    }

    res.setHeader("Content-Type", "application/sql; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("Content-Length", String(dumpBuffer.byteLength));
    res.setHeader("X-Backup-Engine", engine);
    res.setHeader("Access-Control-Expose-Headers", "Content-Disposition, X-Backup-Engine");
    res.setHeader("Cache-Control", "no-store");
    res.send(dumpBuffer);
  })
);

/**
 * POST /api/v1/backup/reset
 * Permanently wipes all mill operational, inventory, customer/supplier, category/CoA,
 * financial, investor, governance & (optionally) non-Owner staff data.
 * Preserves Owner account(s), Organization profile, RBAC CustomRoles, guardrails/settings,
 * and base Units, and restores fresh ৳0 Cash & Bank accounts.
 * Access: Owner (Super Admin) ONLY + current login password + confirmation phrase ("RESET ALL DATA").
 */
backupRouter.post(
  "/reset",
  requireOwner,
  asyncHandler(async (req: Request, res: Response) => {
    if (req.authUser.viewingAs) {
      throw forbidden("Exit Manager Preview before resetting the system database");
    }

    const admin = await getActiveSuperAdmin(req.authUser.id, req.authUser.orgId);
    if (!admin) {
      throw forbidden("Only Owner (Super Admin) can reset the system database");
    }

    const password = String(req.body?.password || "");
    if (!password) {
      throw new AppError("Owner password is required to reset the system", 400, "PASSWORD_REQUIRED");
    }

    const passwordValid = await bcrypt.compare(password, admin.passwordHash);
    if (!passwordValid) {
      throw new AppError("Incorrect Owner password", 400, "INVALID_PASSWORD");
    }

    const confirmation = String(req.body?.confirmation || "").trim();
    if (confirmation !== "RESET ALL DATA") {
      throw new AppError(
        'Please type "RESET ALL DATA" exactly to confirm permanent system reset',
        400,
        "INVALID_CONFIRMATION"
      );
    }

    const keepOtherStaff = Boolean(req.body?.keepOtherStaff);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Discover all public business tables (excluding core preserved system/config tables)
      const tablesRes = await client.query<{ tablename: string }>(
        `SELECT tablename
         FROM pg_tables
         WHERE schemaname = 'public'
           AND tablename <> ALL($1::text[])
         ORDER BY tablename ASC`,
        [PRESERVED_TABLES]
      );
      const businessTables = tablesRes.rows.map((r) => r.tablename);

      if (businessTables.length > 0) {
        const quoted = businessTables.map((t) => `"public"."${t}"`).join(", ");
        await client.query(`TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`);
      }

      // Clear stale product pricing profiles stored in AppSetting
      await client.query(`DELETE FROM "AppSetting" WHERE "key" LIKE 'PRICING_%'`);

      // Re-create clean zero-balance default Cash & Bank accounts for each preserved organization
      const orgsRes = await client.query<{ id: string }>(`SELECT "id" FROM "Organization"`);
      for (const org of orgsRes.rows) {
        await client.query(
          `INSERT INTO "FinancialAccount" ("id", "organizationId", "name", "type", "openingPaisa")
           VALUES ($1, $2, 'Cash in hand', 'CASH'::"AccountType", 0),
                  ($3, $2, 'Bank account', 'BANK'::"AccountType", 0)
           ON CONFLICT ("organizationId", "name") DO NOTHING`,
          [newId(), org.id, newId()]
        );
      }

      let removedStaffCount = 0;
      if (!keepOtherStaff) {
        // Remove all non-Owner memberships (never the current logged-in caller)
        await client.query(
          `DELETE FROM "Membership"
           WHERE "userId" <> $1
             AND "role" <> 'OWNER'`,
          [admin.id]
        );

        // Delete every user except Owner accounts (and never the current logged-in caller)
        const delUsersRes = await client.query<{ id: string }>(
          `DELETE FROM "User" u
           WHERE u."id" <> $1
             AND NOT EXISTS (
               SELECT 1 FROM "Membership" m
               WHERE m."userId" = u."id"
                 AND m."role" = 'OWNER'
             )
           RETURNING u."id"`,
          [admin.id]
        );
        removedStaffCount = delUsersRes.rows.length;
      }

      await client.query("COMMIT");

      realtime.emitDashboardUpdated({
        orgId: admin.orgId,
        entityType: "SETTINGS",
        action: "deleted",
      });

      res.json({
        ok: true,
        message: "All mill operational and financial data has been permanently reset. System is now fresh.",
        data: {
          wipedTables: businessTables.length,
          removedStaffCount,
          keptOtherStaff: keepOtherStaff,
        },
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  })
);
