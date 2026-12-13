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
    child.stderr?.resume();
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
 * Pure-Node consistent PostgreSQL SQL dump scoped strictly to `orgId` (multi-tenant safe)
 * and excluding raw `passwordHash` secrets.
 */
async function generateOrgSqlDump(orgId: string): Promise<string> {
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
      `-- MillBooks Organization Database Backup (Tenant-Scoped SQL Snapshot)`,
      `-- Database     : ${dbName}`,
      `-- Organization : ${orgId}`,
      `-- Exported     : ${new Date().toISOString()}`,
      `-- ============================================================`,
      ``,
      `BEGIN;`,
      `SET session_replication_role = 'replica';`,
      ``,
    ];

    // Child tables that link to org via parent table FK rather than direct organizationId column
    const parentScopedSql: Record<string, string> = {
      Organization: `SELECT * FROM "public"."Organization" WHERE "id" = $1`,
      User: `SELECT DISTINCT u.* FROM "public"."User" u JOIN "public"."Membership" m ON m."userId" = u."id" WHERE m."organizationId" = $1`,
      SaleItem: `SELECT si.* FROM "public"."SaleItem" si JOIN "public"."Sale" s ON s."id" = si."saleId" WHERE s."organizationId" = $1`,
      SalesReturnItem: `SELECT sri.* FROM "public"."SalesReturnItem" sri JOIN "public"."SalesReturn" sr ON sr."id" = sri."salesReturnId" WHERE sr."organizationId" = $1`,
      PurchaseItem: `SELECT pi.* FROM "public"."PurchaseItem" pi JOIN "public"."Purchase" p ON p."id" = pi."purchaseId" WHERE p."organizationId" = $1`,
      ProductionOutput: `SELECT po.* FROM "public"."ProductionOutput" po JOIN "public"."ProductionBatch" b ON b."id" = po."batchId" WHERE b."organizationId" = $1`,
      StockTakeItem: `SELECT sti.* FROM "public"."StockTakeItem" sti JOIN "public"."StockTake" st ON st."id" = sti."stockTakeId" WHERE st."organizationId" = $1`,
      PaymentAllocation: `SELECT pa.* FROM "public"."PaymentAllocation" pa JOIN "public"."Payment" p ON p."id" = pa."paymentId" WHERE p."organizationId" = $1`,
    };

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

      const hasOrgCol = cols.some((c) => c.column_name === "organizationId");
      let dataRes: { rows: Record<string, unknown>[] };
      if (parentScopedSql[table]) {
        dataRes = await client.query<Record<string, unknown>>(parentScopedSql[table], [orgId]);
      } else if (hasOrgCol) {
        dataRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM "public"."${table}" WHERE "organizationId" = $1`,
          [orgId]
        );
      } else {
        continue; // Never dump unscoped/unknown tables across tenants
      }

      lines.push(`-- Table: ${table} (${dataRes.rows.length} rows)`);
      if (dataRes.rows.length > 0) {
        const colList = cols.map((c) => `"${c.column_name}"`).join(", ");
        for (const row of dataRes.rows) {
          const vals = cols
            .map((c) => {
              const rawVal = table === "User" && c.column_name === "passwordHash" ? "[REDACTED]" : row[c.column_name];
              return toSqlLiteral(rawVal, c.udt_name);
            })
            .join(", ");
          lines.push(`INSERT INTO "public"."${table}" (${colList}) VALUES (${vals}) ON CONFLICT DO NOTHING;`);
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

    const filename = `millbooks-org-backup-${formatStamp(new Date())}.sql`;
    // Always generate tenant-scoped SQL dump so one organization can never export another organization's rows or password hashes
    const sqlText = await generateOrgSqlDump(req.authUser.orgId);
    const dumpBuffer = Buffer.from(sqlText, "utf8");
    const engine = "tenant-sql-snapshot";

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

      // Tenant-scoped reset: delete operational & financial rows ONLY for `admin.orgId` (preserves all other organizations)
      const orgScopedDeleteOrder = [
        `DELETE FROM "PaymentAllocation" WHERE "paymentId" IN (SELECT "id" FROM "Payment" WHERE "organizationId" = $1)`,
        `DELETE FROM "SalesReturnItem" WHERE "salesReturnId" IN (SELECT "id" FROM "SalesReturn" WHERE "organizationId" = $1)`,
        `DELETE FROM "SaleItem" WHERE "saleId" IN (SELECT "id" FROM "Sale" WHERE "organizationId" = $1)`,
        `DELETE FROM "PurchaseItem" WHERE "purchaseId" IN (SELECT "id" FROM "Purchase" WHERE "organizationId" = $1)`,
        `DELETE FROM "ProductionOutput" WHERE "batchId" IN (SELECT "id" FROM "ProductionBatch" WHERE "organizationId" = $1)`,
        `DELETE FROM "StockTakeItem" WHERE "stockTakeId" IN (SELECT "id" FROM "StockTake" WHERE "organizationId" = $1)`,
        `DELETE FROM "AccountTransaction" WHERE "organizationId" = $1`,
        `DELETE FROM "AccountTransfer" WHERE "organizationId" = $1`,
        `DELETE FROM "BankReconciliation" WHERE "organizationId" = $1`,
        `DELETE FROM "SalaryPayment" WHERE "organizationId" = $1`,
        `DELETE FROM "Salary" WHERE "organizationId" = $1`,
        `DELETE FROM "Expense" WHERE "organizationId" = $1`,
        `DELETE FROM "Payment" WHERE "organizationId" = $1`,
        `DELETE FROM "SalesReturn" WHERE "organizationId" = $1`,
        `DELETE FROM "Sale" WHERE "organizationId" = $1`,
        `DELETE FROM "Purchase" WHERE "organizationId" = $1`,
        `DELETE FROM "ProductionBatch" WHERE "organizationId" = $1`,
        `DELETE FROM "StockTake" WHERE "organizationId" = $1`,
        `DELETE FROM "InventoryMovement" WHERE "organizationId" = $1`,
        `DELETE FROM "InventoryBalance" WHERE "organizationId" = $1`,
        `DELETE FROM "Product" WHERE "organizationId" = $1`,
        `DELETE FROM "ProductCategory" WHERE "organizationId" = $1`,
        `DELETE FROM "ExpenseCategory" WHERE "organizationId" = $1`,
        `DELETE FROM "Party" WHERE "organizationId" = $1`,
        `DELETE FROM "PartySequence" WHERE "organizationId" = $1`,
        `DELETE FROM "InvoiceSequence" WHERE "organizationId" = $1`,
        `DELETE FROM "InvestorPayout" WHERE "organizationId" = $1`,
        `DELETE FROM "InvestorPayoutAgreement" WHERE "organizationId" = $1`,
        `DELETE FROM "InvestorCapitalTransaction" WHERE "organizationId" = $1`,
        `DELETE FROM "Investor" WHERE "organizationId" = $1`,
        `DELETE FROM "DailyClosing" WHERE "organizationId" = $1`,
        `DELETE FROM "CorrectionRequest" WHERE "organizationId" = $1`,
        `DELETE FROM "Alert" WHERE "organizationId" = $1`,
        `DELETE FROM "Notification" WHERE "organizationId" = $1`,
        `DELETE FROM "FinancialAccount" WHERE "organizationId" = $1`,
      ];
      for (const sql of orgScopedDeleteOrder) {
        await client.query(sql, [admin.orgId]);
      }

      // Clear stale product pricing profiles ONLY for this organization
      await client.query(`DELETE FROM "AppSetting" WHERE "organizationId" = $1 AND "key" LIKE 'PRICING_%'`, [admin.orgId]);

      // Restore default Cash & Bank accounts and default categories for this organization
      await client.query(
        `INSERT INTO "FinancialAccount" ("id", "organizationId", "name", "type", "openingPaisa")
         VALUES ($1, $2, 'Cash in hand', 'CASH'::"AccountType", 0),
                ($3, $2, 'Bank account', 'BANK'::"AccountType", 0)
         ON CONFLICT ("organizationId", "name") DO NOTHING`,
        [newId(), admin.orgId, newId()]
      );
      await client.query(
        `INSERT INTO "ProductCategory" ("id", "organizationId", "name")
         VALUES ($1, $4, 'Raw'), ($2, $4, 'Finished'), ($3, $4, 'By-product')
         ON CONFLICT ("organizationId", "name") DO NOTHING`,
        [newId(), newId(), newId(), admin.orgId]
      );
      await client.query(
        `INSERT INTO "ExpenseCategory" ("id", "organizationId", "name", "code", "pnlGroup", "direction")
         VALUES ($1, $4, 'Electricity & Fuel', '5110', 'DIRECT_PRODUCTION', 'EXPENSE'),
                ($2, $4, 'Staff Salaries', '6110', 'ADMIN', 'EXPENSE'),
                ($3, $4, 'General Overhead', '6120', 'FACTORY_OVERHEAD', 'EXPENSE')
         ON CONFLICT ("organizationId", "name") DO NOTHING`,
        [newId(), newId(), newId(), admin.orgId]
      );

      let removedStaffCount = 0;
      if (!keepOtherStaff) {
        // Remove non-Owner memberships ONLY within this organization
        const removedMems = await client.query<{ userId: string }>(
          `DELETE FROM "Membership"
           WHERE "organizationId" = $1
             AND "userId" <> $2
             AND "role" <> 'OWNER'
           RETURNING "userId"`,
          [admin.orgId, admin.id]
        );
        const orphanCandidateIds = removedMems.rows.map((r) => r.userId);
        if (orphanCandidateIds.length > 0) {
          const delUsersRes = await client.query<{ id: string }>(
            `DELETE FROM "User" u
             WHERE u."id" = ANY($1::text[])
               AND NOT EXISTS (SELECT 1 FROM "Membership" m WHERE m."userId" = u."id")
             RETURNING u."id"`,
            [orphanCandidateIds]
          );
          removedStaffCount = delUsersRes.rows.length;
        }
      }

      // Write post-reset audit log entry inside the transaction
      await client.query(
        `INSERT INTO "AuditLog" ("id","organizationId","actorId","actorRole","action","entityType","entityId","reason")
         VALUES ($1,$2,$3,'OWNER','SYSTEM_RESET','ORGANIZATION',$2,'Owner confirmed full organization data reset')`,
        [newId(), admin.orgId, admin.id]
      );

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
          wipedTables: orgScopedDeleteOrder.length,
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
