import { newId, query, queryOne, type DbClient } from "./db";
import { realtime } from "../realtime/socket";

export async function requireOrgParty(tx: DbClient, orgId: string, partyId: string, allowInactive = false) {
  const party = await queryOne<Record<string, any>>(
    allowInactive
      ? `SELECT * FROM "Party" WHERE "id" = $1 AND "organizationId" = $2 LIMIT 1`
      : `SELECT * FROM "Party" WHERE "id" = $1 AND "organizationId" = $2 AND "isActive" = true LIMIT 1`,
    [partyId, orgId],
    tx
  );
  if (!party) throw new Error(allowInactive ? "Party not found in your organization" : "Active party not found in your organization");
  return party;
}

export async function requireOrgAccount(tx: DbClient, orgId: string, accountId?: string) {
  if (!accountId) return;
  const account = await queryOne<{ id: string }>(
    `SELECT "id" FROM "FinancialAccount" WHERE "id" = $1 AND "organizationId" = $2 AND "isActive" = true LIMIT 1`,
    [accountId, orgId],
    tx
  );
  if (!account) throw new Error("Account not found in your organization");
}

export async function requireOrgProducts(tx: DbClient, orgId: string, productIds: string[]) {
  const ids = [...new Set(productIds)];
  if (ids.length === 0) throw new Error("At least one product is required");
  const row = await queryOne<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM "Product" WHERE "id" = ANY($1::text[]) AND "organizationId" = $2 AND "isActive" = true`,
    [ids, orgId],
    tx
  );
  if (Number(row?.cnt ?? 0) !== ids.length) throw new Error("Product not found in your organization");
}

export function positivePaisa(taka: number, label = "Amount"): number {
  if (typeof taka !== "number" || !Number.isFinite(taka) || taka <= 0 || !Number.isSafeInteger(Math.round(taka * 100))) {
    throw new Error(`${label} must be a valid positive amount`);
  }
  return Math.round(taka * 100);
}

export function nonnegativePaisa(taka: number, label = "Amount"): number {
  if (typeof taka !== "number" || !Number.isFinite(taka) || taka < 0 || !Number.isSafeInteger(Math.round(taka * 100))) {
    throw new Error(`${label} must be a valid nonnegative amount`);
  }
  return Math.round(taka * 100);
}

export function businessDate(value: string): Date {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error("Date must be YYYY-MM-DD");
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw new Error("Invalid calendar date");
  return date;
}

export async function assertDateUnlocked(orgId: string, dateStr: string, createAlert = true, tx?: DbClient): Promise<void> {
  businessDate(dateStr);
  const closing = await queryOne<{ id: string; status: string }>(
    `SELECT "id", "status" FROM "DailyClosing" WHERE "organizationId" = $1 AND "businessDate" = $2::date LIMIT 1`,
    [orgId, dateStr],
    tx
  );
  if (closing && closing.status === "APPROVED") {
    if (createAlert) {
      const alert = await queryOne<{ id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string }>(
        `INSERT INTO "Alert" ("id", "organizationId", "type", "severity", "title", "message", "entityType", "entityId")
         VALUES ($1, $2, 'LOCKED_DATE_ATTEMPT', 'WARNING', $3, $4, 'CLOSING', $5)
         RETURNING "id", "type", "severity", "title", "message"`,
        [
          newId(),
          orgId,
          "Attempted transaction on a locked date",
          `A transaction was attempted on ${dateStr}, which is locked by an approved daily closing.`,
          closing.id,
        ]
      ).catch(() => null);
      if (alert) {
        realtime.emitAlertCreated({
          orgId,
          alertId: alert.id,
          type: alert.type,
          severity: alert.severity,
          title: alert.title,
          message: alert.message,
        });
      }
    }
    throw new Error("Accounting date is locked by approved daily closing");
  }
}
