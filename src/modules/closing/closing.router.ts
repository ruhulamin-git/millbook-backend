import { Router } from "express";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { closingInput, readInput } from "../../domain/api-input";
import { canApproveClosing, canCreatePayment, PERMISSION_KEYS } from "../../domain/permissions";
import { reasonOptionalSchema, voidDocumentSchema } from "../../domain/schemas";
import { audit, notifyOwner } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { getDateFilter } from "../../domain/date-filter";
import { businessDate, nonnegativePaisa } from "../../lib/guards";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

async function computeClosingSummary(orgId: string, dateStr: string, manualOpening: number | null) {
  const [cashOpen, bankOpen, priorCash, priorBank, todayTxns] = await Promise.all([
    queryOne<{ sum: number }>(`SELECT COALESCE(SUM("openingPaisa"),0) AS sum FROM "FinancialAccount" WHERE "organizationId" = $1 AND "type" = 'CASH' AND "isActive" = true`, [orgId]),
    queryOne<{ sum: number }>(`SELECT COALESCE(SUM("openingPaisa"),0) AS sum FROM "FinancialAccount" WHERE "organizationId" = $1 AND "type" <> 'CASH' AND "isActive" = true`, [orgId]),
    queryOne<{ sum: number }>(`SELECT COALESCE(SUM(t."amountPaisa" * t."direction"),0) AS sum FROM "AccountTransaction" t JOIN "FinancialAccount" a ON a."id" = t."accountId" WHERE t."organizationId" = $1 AND t."txnDate" < $2::date AND a."type" = 'CASH' AND a."isActive" = true`, [orgId, dateStr]),
    queryOne<{ sum: number }>(`SELECT COALESCE(SUM(t."amountPaisa" * t."direction"),0) AS sum FROM "AccountTransaction" t JOIN "FinancialAccount" a ON a."id" = t."accountId" WHERE t."organizationId" = $1 AND t."txnDate" < $2::date AND a."type" <> 'CASH' AND a."isActive" = true`, [orgId, dateStr]),
    query<{ amountPaisa: number; direction: number; accType: string }>(
      `SELECT t."amountPaisa", t."direction", a."type" AS "accType"
       FROM "AccountTransaction" t JOIN "FinancialAccount" a ON a."id" = t."accountId"
       WHERE t."organizationId" = $1 AND t."txnDate" = $2::date AND a."isActive" = true`,
      [orgId, dateStr]
    ),
  ]);

  const openingCash = manualOpening ?? (Number(cashOpen?.sum ?? 0) + Number(priorCash?.sum ?? 0));
  const openingBank = Number(bankOpen?.sum ?? 0) + Number(priorBank?.sum ?? 0);
  const cashToday = todayTxns.filter((t) => t.accType === "CASH");
  const bankToday = todayTxns.filter((t) => t.accType !== "CASH");
  const sumNet = (txns: typeof todayTxns) => txns.reduce((a, t) => a + Number(t.amountPaisa) * t.direction, 0);
  const sumIn = (txns: typeof todayTxns) => txns.reduce((a, t) => a + (t.direction > 0 ? Number(t.amountPaisa) : 0), 0);
  const sumOut = (txns: typeof todayTxns) => txns.reduce((a, t) => a + (t.direction < 0 ? Number(t.amountPaisa) : 0), 0);
  const netCash = sumNet(cashToday);

  return {
    openingCash,
    expected: openingCash + netCash,
    summary: {
      openingCash,
      openingCashSource: manualOpening !== null ? "MANUAL" : "LEDGER",
      cashInflows: sumIn(cashToday),
      cashOutflows: sumOut(cashToday),
      cashMovement: netCash,
      openingBank,
      bankInflows: sumIn(bankToday),
      bankOutflows: sumOut(bankToday),
      bankMovement: sumNet(bankToday),
    },
  };
}

export const closingRouter = Router();

closingRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 60, 500);
    const orgId = req.authUser.orgId;
    const conds = [`"organizationId" = $1`];
    const params: unknown[] = [orgId];
    if (q.status && q.status !== "ALL") { params.push(q.status); conds.push(`"status" = $${params.length}::"ClosingStatus"`); }
    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`"businessDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`"businessDate" <= $${params.length}::date`); }
    const countParams = [...params];
    params.push(limit, offset);

    const [closings, countRow, lockedRow] = await Promise.all([
      query(
        `SELECT * FROM "DailyClosing" WHERE ${conds.join(" AND ")} ORDER BY "businessDate" DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM "DailyClosing" WHERE ${conds.join(" AND ")}`, countParams),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "DailyClosing" WHERE "organizationId" = $1 AND "status" = 'APPROVED'`, [orgId]),
    ]);
    return res.json({
      closings: serialize(closings),
      pagination: buildPagination(Number(countRow?.total ?? closings.length), page, limit),
      summary: { lockedDaysCount: Number(lockedRow?.cnt ?? 0) },
    });
  })
);

closingRouter.get(
  "/preview",
  requireAuth,
  asyncHandler(async (req, res) => {
    const dateStr = String(req.query.date || new Date().toISOString().slice(0, 10));
    businessDate(dateStr);
    const calc = await computeClosingSummary(req.authUser.orgId, dateStr, null);
    const existing = await queryOne(`SELECT * FROM "DailyClosing" WHERE "organizationId" = $1 AND "businessDate" = $2::date`, [req.authUser.orgId, dateStr]);
    return res.json({
      businessDate: dateStr,
      openingCashPaisa: calc.openingCash,
      cashInPaisa: calc.summary.cashInflows,
      cashOutPaisa: calc.summary.cashOutflows,
      expectedCashPaisa: calc.expected,
      summary: calc.summary,
      existing: existing ? serialize(existing) : null,
    });
  })
);

closingRouter.post(
  "/",
  requirePermission(canCreatePayment),
  asyncHandler(async (req, res) => {
    const data = readInput(closingInput, req.body);
    const orgId = req.authUser.orgId;
    businessDate(data.businessDate);
    const actual = nonnegativePaisa(data.actualCash, "Cash count");
    const manualOpening = data.openingCash !== undefined ? nonnegativePaisa(data.openingCash, "Opening cash") : null;
    const { openingCash, expected, summary } = await computeClosingSummary(orgId, data.businessDate, manualOpening);

    const row = await withTransaction(async (tx) => {
      const current = await queryOne<any>(
        `SELECT * FROM "DailyClosing" WHERE "organizationId" = $1 AND "businessDate" = $2::date`,
        [orgId, data.businessDate],
        tx
      );
      if (current?.status === "APPROVED") throw new Error("This date is locked by an approved closing. Owner must reopen it first.");

      const saved = current
        ? await queryOne<any>(
            `UPDATE "DailyClosing"
             SET "status" = 'SUBMITTED', "openingCashPaisa" = $1, "expectedCashPaisa" = $2, "actualCashPaisa" = $3,
                 "variancePaisa" = $4, "summaryJson" = $5, "notes" = $6, "submittedById" = $7
             WHERE "id" = $8 RETURNING *`,
            [openingCash, expected, actual, actual - expected, JSON.stringify(summary), data.notes ?? null, req.authUser.id, current.id],
            tx
          )
        : await queryOne<any>(
            `INSERT INTO "DailyClosing" ("id","organizationId","businessDate","status","openingCashPaisa","expectedCashPaisa","actualCashPaisa","variancePaisa","summaryJson","notes","submittedById")
             VALUES ($1,$2,$3::date,'SUBMITTED',$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
            [newId(), orgId, data.businessDate, openingCash, expected, actual, actual - expected, JSON.stringify(summary), data.notes ?? null, req.authUser.id],
            tx
          );

      await query(
        `UPDATE "Alert" SET "status" = 'RESOLVED', "resolution" = 'Resubmitted by manager'
         WHERE "organizationId" = $1 AND "entityType" = 'DAILY_CLOSING' AND "entityId" = $2 AND "status" = 'OPEN'`,
        [orgId, saved.id],
        tx
      );
      return saved;
    });

    await audit({ orgId, actorId: req.authUser.id, action: "CLOSING_SUBMIT", entityType: "CLOSING", entityId: row.id });
    await notifyOwner(orgId, `Daily closing submitted (${data.businessDate})`, `Counted: ৳${(actual / 100).toLocaleString()}`);
    realtime.emitApprovalPending({ orgId, kind: "CLOSING", entityId: row.id, status: "SUBMITTED", actorName: req.authUser.name });
    realtime.emitClosingUpdated({ orgId, businessDate: data.businessDate, status: "SUBMITTED" });
    return res.status(201).json({ ok: true, closing: serialize(row) });
  })
);

closingRouter.post(
  "/:id/approve",
  requirePermission(canApproveClosing, "Owner only"),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const c = await queryOne<any>(`SELECT * FROM "DailyClosing" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), orgId]);
    if (!c) throw notFound("Closing not found");
    if (c.status !== "SUBMITTED") throw new Error("Only a submitted closing can be approved");
    const updated = await queryOne(`UPDATE "DailyClosing" SET "status" = 'APPROVED', "approvedById" = $1 WHERE "id" = $2 RETURNING *`, [req.authUser.id, c.id]);
    await audit({ orgId, actorId: req.authUser.id, action: "CLOSING_APPROVE", entityType: "CLOSING", entityId: c.id });
    realtime.emitApprovalDecided({ orgId, kind: "CLOSING", entityId: c.id, status: "APPROVED", actorName: req.authUser.name });
    realtime.emitClosingUpdated({ orgId, businessDate: String(c.businessDate).slice(0, 10), status: "APPROVED" });
    return res.json({ ok: true, closing: serialize(updated) });
  })
);

closingRouter.post(
  "/:id/reject",
  requirePermission(canApproveClosing, "Owner only"),
  asyncHandler(async (req, res) => {
    const body = readInput(reasonOptionalSchema, req.body ?? {});
    const orgId = req.authUser.orgId;
    const c = await queryOne<any>(`SELECT * FROM "DailyClosing" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), orgId]);
    if (!c) throw notFound("Closing not found");
    if (c.status === "APPROVED") throw new Error("Cannot reject an approved closing");
    const reason = body.reason?.trim() || "Cash discrepancy or unrecorded transaction";
    const dateStr = String(c.businessDate).slice(0, 10);

    const updated = await queryOne(
      `UPDATE "DailyClosing" SET "status" = 'REJECTED', "notes" = $1 WHERE "id" = $2 RETURNING *`,
      [`${c.notes ? c.notes + "\n" : ""}REJECTED: ${reason}`, c.id]
    );
    const alert = await queryOne<any>(
      `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId","status")
       VALUES ($1,$2,'DAILY_CLOSING_REJECTED','CRITICAL',$3,$4,'DAILY_CLOSING',$5,'OPEN') RETURNING *`,
      [newId(), orgId, `Daily Closing Rejected (${dateStr})`, `Rejected by Owner. Reason: ${reason}`, c.id]
    );
    await audit({ orgId, actorId: req.authUser.id, action: "CLOSING_REJECT", entityType: "CLOSING", entityId: c.id, reason });
    realtime.emitApprovalDecided({ orgId, kind: "CLOSING", entityId: c.id, status: "REJECTED", actorName: req.authUser.name, summary: reason });
    realtime.emitClosingUpdated({ orgId, businessDate: dateStr, status: "REJECTED" });
    if (alert) realtime.emitAlertCreated({ orgId, alertId: alert.id, type: alert.type, severity: alert.severity, title: alert.title, message: alert.message });
    return res.json({ ok: true, closing: serialize(updated) });
  })
);

closingRouter.post(
  "/:id/reopen",
  requirePermission(canApproveClosing, "Owner only"),
  asyncHandler(async (req, res) => {
    const body = readInput(voidDocumentSchema, req.body);
    const orgId = req.authUser.orgId;
    const c = await queryOne<any>(`SELECT * FROM "DailyClosing" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), orgId]);
    if (!c) throw notFound("Closing not found");
    const updated = await queryOne(
      `UPDATE "DailyClosing" SET "status" = 'REOPENED', "notes" = $1 WHERE "id" = $2 RETURNING *`,
      [`${c.notes ?? ""}\nREOPENED: ${body.reason}`.trim(), c.id]
    );
    await audit({ orgId, actorId: req.authUser.id, action: "CLOSING_REOPEN", entityType: "CLOSING", entityId: c.id, reason: body.reason });
    realtime.emitClosingUpdated({ orgId, businessDate: String(c.businessDate).slice(0, 10), status: "REOPENED" });
    return res.json({ ok: true, closing: serialize(updated) });
  })
);

closingRouter.delete(
  "/:id",
  requirePermissionKey(PERMISSION_KEYS.CLOSING_DELETE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const existing = await queryOne<any>(`SELECT * FROM "DailyClosing" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Closing not found");
    if (existing.status === "APPROVED") {
      throw new Error("Cannot delete an approved closing. Reopen it first.");
    }
    await query(`DELETE FROM "DailyClosing" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    await audit({ orgId, actorId: req.authUser.id, action: "CLOSING_DELETE", entityType: "CLOSING", entityId: id, oldJson: serialize(existing) });
    realtime.emitClosingUpdated({ orgId, businessDate: String(existing.businessDate).slice(0, 10), status: "REOPENED" });
    realtime.emitDashboardUpdated({ orgId, entityType: "CLOSING", entityId: id, action: "deleted" });
    return res.json({ ok: true, id });
  })
);
