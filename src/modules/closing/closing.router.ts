import { Router } from "express";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { closingInput, readInput } from "../../domain/api-input";
import { canApproveClosing, PERMISSION_KEYS } from "../../domain/permissions";
import { reasonOptionalSchema, voidDocumentSchema } from "../../domain/schemas";
import { audit, notifyOwner } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { getDateFilter } from "../../domain/date-filter";
import { businessDate, nonnegativePaisa } from "../../lib/guards";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

function localTodayIso(): string {
  // Always compute business "today" in Asia/Dhaka (UTC+6)
  const dhakaMs = Date.now() + 6 * 60 * 60 * 1000;
  return new Date(dhakaMs).toISOString().slice(0, 10);
}

async function computeClosingSummary(orgId: string, dateStr: string, manualOpening: number | null) {
  // Include archived accounts so historical cash opening/expected balances never shift retroactively
  const [cashOpen, bankOpen, priorCash, priorBank, todayTxns] = await Promise.all([
    queryOne<{ sum: number }>(`SELECT COALESCE(SUM("openingPaisa"),0) AS sum FROM "FinancialAccount" WHERE "organizationId" = $1 AND "type" = 'CASH'`, [orgId]),
    queryOne<{ sum: number }>(`SELECT COALESCE(SUM("openingPaisa"),0) AS sum FROM "FinancialAccount" WHERE "organizationId" = $1 AND "type" <> 'CASH'`, [orgId]),
    queryOne<{ sum: number }>(`SELECT COALESCE(SUM(t."amountPaisa" * t."direction"),0) AS sum FROM "AccountTransaction" t JOIN "FinancialAccount" a ON a."id" = t."accountId" WHERE t."organizationId" = $1 AND t."txnDate" < $2::date AND a."type" = 'CASH'`, [orgId, dateStr]),
    queryOne<{ sum: number }>(`SELECT COALESCE(SUM(t."amountPaisa" * t."direction"),0) AS sum FROM "AccountTransaction" t JOIN "FinancialAccount" a ON a."id" = t."accountId" WHERE t."organizationId" = $1 AND t."txnDate" < $2::date AND a."type" <> 'CASH'`, [orgId, dateStr]),
    query<{ amountPaisa: number; direction: number; accType: string }>(
      `SELECT t."amountPaisa", t."direction", a."type" AS "accType"
       FROM "AccountTransaction" t JOIN "FinancialAccount" a ON a."id" = t."accountId"
       WHERE t."organizationId" = $1 AND t."txnDate" = $2::date`,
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
  requirePermissionKey([PERMISSION_KEYS.CLOSING_VIEW, PERMISSION_KEYS.CLOSING_SUBMIT, PERMISSION_KEYS.CLOSING_APPROVE]),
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
  requirePermissionKey([PERMISSION_KEYS.CLOSING_VIEW, PERMISSION_KEYS.CLOSING_SUBMIT, PERMISSION_KEYS.CLOSING_APPROVE]),
  asyncHandler(async (req, res) => {
    const dateStr = String(req.query.date || localTodayIso());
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
  requirePermissionKey(PERMISSION_KEYS.CLOSING_SUBMIT),
  asyncHandler(async (req, res) => {
    const data = readInput(closingInput, req.body);
    const orgId = req.authUser.orgId;
    businessDate(data.businessDate);
    const actual = nonnegativePaisa(data.actualCash, "Cash count");
    const manualOpening = data.openingCash !== undefined ? nonnegativePaisa(data.openingCash, "Opening cash") : null;
    const { openingCash, expected, summary } = await computeClosingSummary(orgId, data.businessDate, manualOpening);
    const variance = actual - expected;
    let varianceAlert: { id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string } | null = null;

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
            [openingCash, expected, actual, variance, JSON.stringify(summary), data.notes ?? null, req.authUser.id, current.id],
            tx
          )
        : await queryOne<any>(
            `INSERT INTO "DailyClosing" ("id","organizationId","businessDate","status","openingCashPaisa","expectedCashPaisa","actualCashPaisa","variancePaisa","summaryJson","notes","submittedById")
             VALUES ($1,$2,$3::date,'SUBMITTED',$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
            [newId(), orgId, data.businessDate, openingCash, expected, actual, variance, JSON.stringify(summary), data.notes ?? null, req.authUser.id],
            tx
          );

      await query(
        `UPDATE "Alert" SET "status" = 'RESOLVED', "resolution" = 'Resubmitted by manager'
         WHERE "organizationId" = $1 AND "entityType" = 'DAILY_CLOSING' AND "entityId" = $2 AND "status" = 'OPEN'`,
        [orgId, saved.id],
        tx
      );

      // Automatically raise a CASH_VARIANCE anti-fraud alert whenever counted drawer cash differs from system ledger
      if (variance !== 0) {
        const absTaka = Math.abs(variance) / 100;
        const severity: "CRITICAL" | "WARNING" = absTaka >= 1000 ? "CRITICAL" : "WARNING";
        const kind = variance < 0 ? "Cash Shortage" : "Cash Excess";
        varianceAlert = await queryOne<any>(
          `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId","status")
           VALUES ($1,$2,'CASH_VARIANCE',$3,$4,$5,'DAILY_CLOSING',$6,'OPEN') RETURNING *`,
          [
            newId(),
            orgId,
            severity,
            `${kind} on Daily Closing (${data.businessDate})`,
            `Expected ৳${(expected / 100).toLocaleString()} vs Counted ৳${(actual / 100).toLocaleString()} (Variance: ${variance > 0 ? "+" : "-"}৳${absTaka.toLocaleString()}).`,
            saved.id,
          ],
          tx
        );
      }
      return saved;
    });

    await audit({
      orgId,
      actorId: req.authUser.id,
      actorRole: req.authUser.role,
      action: "CLOSING_SUBMIT",
      entityType: "CLOSING",
      entityId: row.id,
      newJson: { businessDate: data.businessDate, openingCashPaisa: openingCash, expectedCashPaisa: expected, actualCashPaisa: actual, variancePaisa: variance },
    });
    await notifyOwner(orgId, `Daily closing submitted (${data.businessDate})`, `Counted: ৳${(actual / 100).toLocaleString()}${variance !== 0 ? ` (Variance: ${variance > 0 ? "+" : "-"}৳${(Math.abs(variance) / 100).toLocaleString()})` : " (Matched)"}`);
    realtime.emitApprovalPending({ orgId, kind: "CLOSING", entityId: row.id, status: "SUBMITTED", actorName: req.authUser.name });
    realtime.emitClosingUpdated({ orgId, businessDate: data.businessDate, status: "SUBMITTED" });
    if (varianceAlert) {
      const a = varianceAlert as { id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string };
      realtime.emitAlertCreated({ orgId, alertId: a.id, type: a.type, severity: a.severity, title: a.title, message: a.message });
    }
    return res.status(201).json({ ok: true, closing: serialize(row) });
  })
);

closingRouter.post(
  "/:id/approve",
  requirePermission(canApproveClosing, "Owner only"),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    let varianceAlert: { id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string } | null = null;
    const { updated, dateStr, fresh, actual, freshVariance } = await withTransaction(async (tx) => {
      const c = await queryOne<any>(
        `SELECT * FROM "DailyClosing" WHERE "id" = $1 AND "organizationId" = $2 FOR UPDATE`,
        [String(req.params.id), orgId],
        tx
      );
      if (!c) throw notFound("Closing not found");
      if (c.status !== "SUBMITTED") throw new Error("Only a submitted closing can be approved");

      const dStr = String(c.businessDate).slice(0, 10);
      let parsedSummary: { openingCashSource?: string } = {};
      try {
        parsedSummary = c.summaryJson ? JSON.parse(c.summaryJson) : {};
      } catch {
        parsedSummary = {};
      }
      const manualOpening = parsedSummary.openingCashSource === "MANUAL" ? Number(c.openingCashPaisa) : null;
      const calc = await computeClosingSummary(orgId, dStr, manualOpening);
      const act = Number(c.actualCashPaisa);
      const fVar = act - calc.expected;

      const upd = await queryOne<any>(
        `UPDATE "DailyClosing"
         SET "status" = 'APPROVED', "approvedById" = $1,
             "openingCashPaisa" = $2, "expectedCashPaisa" = $3, "variancePaisa" = $4, "summaryJson" = $5
         WHERE "id" = $6 RETURNING *`,
        [req.authUser.id, calc.openingCash, calc.expected, fVar, JSON.stringify(calc.summary), c.id],
        tx
      );

      await query(
        `UPDATE "Alert" SET "status" = 'RESOLVED', "resolution" = $3
         WHERE "organizationId" = $1 AND "entityType" = 'DAILY_CLOSING' AND "entityId" = $2 AND "type" = 'CASH_VARIANCE' AND "status" = 'OPEN'`,
        [orgId, c.id, fVar === 0 ? "Variance reconciled to ৳0 upon approval" : "Updated on approval"],
        tx
      );
      if (fVar !== 0) {
        const absTaka = Math.abs(fVar) / 100;
        const severity: "CRITICAL" | "WARNING" = absTaka >= 1000 ? "CRITICAL" : "WARNING";
        const kind = fVar < 0 ? "Cash Shortage" : "Cash Excess";
        varianceAlert = await queryOne<any>(
          `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId","status")
           VALUES ($1,$2,'CASH_VARIANCE',$3,$4,$5,'DAILY_CLOSING',$6,'OPEN') RETURNING *`,
          [
            newId(),
            orgId,
            severity,
            `${kind} on Approved Closing (${dStr})`,
            `Expected ৳${(calc.expected / 100).toLocaleString()} vs Counted ৳${(act / 100).toLocaleString()} (Variance: ${fVar > 0 ? "+" : "-"}৳${absTaka.toLocaleString()}).`,
            c.id,
          ],
          tx
        );
      }
      return { updated: upd, dateStr: dStr, fresh: calc, actual: act, freshVariance: fVar };
    });

    await audit({
      orgId,
      actorId: req.authUser.id,
      actorRole: req.authUser.role,
      action: "CLOSING_APPROVE",
      entityType: "CLOSING",
      entityId: updated.id,
      newJson: { businessDate: dateStr, expectedCashPaisa: fresh.expected, actualCashPaisa: actual, variancePaisa: freshVariance },
    });
    realtime.emitApprovalDecided({ orgId, kind: "CLOSING", entityId: updated.id, status: "APPROVED", actorName: req.authUser.name });
    realtime.emitClosingUpdated({ orgId, businessDate: dateStr, status: "APPROVED" });
    if (varianceAlert) {
      const a = varianceAlert as { id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string };
      realtime.emitAlertCreated({ orgId, alertId: a.id, type: a.type, severity: a.severity, title: a.title, message: a.message });
    }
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
    if (c.status !== "APPROVED") throw new Error("Only an approved (locked) closing can be reopened");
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
