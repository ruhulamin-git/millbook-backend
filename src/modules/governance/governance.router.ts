import { Router } from "express";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { readInput } from "../../domain/api-input";
import { canApproveCorrection, canRequestCorrection, canViewAudit, PERMISSION_KEYS } from "../../domain/permissions";
import { alertAckSchema, correctionDecisionSchema, correctionRequestSchema } from "../../domain/schemas";
import { getDateFilter } from "../../domain/date-filter";
import { audit, notifyOwner } from "../../lib/audit";
import { AppError, asyncHandler, conflict, notFound } from "../../lib/errors";
import { assertDateUnlocked } from "../../lib/guards";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requireAuth, requireDeleteAuth, requireOwner, requirePermission, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";
import { voidSaleTx } from "../sales/sales.router";
import { voidPurchaseTx } from "../purchases/purchases.router";
import { deletePaymentTx } from "../finance/finance.router";

async function resolveAndSnapshotEntity(
  orgId: string,
  entityType: string,
  rawId: string
): Promise<{ id: string; snapshot: any; status?: string } | null> {
  const key = rawId.trim();
  if (!key) return null;
  if (entityType === "SALE") {
    const sale = await queryOne<any>(
      `SELECT * FROM "Sale" WHERE "organizationId" = $1 AND ("id" = $2 OR LOWER("invoiceNo") = LOWER($2)) LIMIT 1`,
      [orgId, key]
    );
    if (!sale) return null;
    const items = await query(`SELECT * FROM "SaleItem" WHERE "saleId" = $1`, [sale.id]);
    return { id: sale.id, status: sale.status, snapshot: serialize({ ...sale, items }) };
  }
  if (entityType === "PURCHASE") {
    const p = await queryOne<any>(
      `SELECT * FROM "Purchase" WHERE "organizationId" = $1 AND ("id" = $2 OR LOWER(COALESCE("refNumber", '')) = LOWER($2)) LIMIT 1`,
      [orgId, key]
    );
    if (!p) return null;
    const items = await query(`SELECT * FROM "PurchaseItem" WHERE "purchaseId" = $1`, [p.id]);
    return { id: p.id, status: p.status, snapshot: serialize({ ...p, items }) };
  }
  if (entityType === "PAYMENT") {
    const pay = await queryOne<any>(`SELECT * FROM "Payment" WHERE "id" = $1 AND "organizationId" = $2`, [key, orgId]);
    if (!pay) return null;
    return { id: pay.id, snapshot: serialize(pay) };
  }
  if (entityType === "EXPENSE") {
    const exp = await queryOne<any>(`SELECT * FROM "Expense" WHERE "id" = $1 AND "organizationId" = $2`, [key, orgId]);
    if (!exp) return null;
    return { id: exp.id, snapshot: serialize(exp) };
  }
  return null;
}

export const governanceRouter = Router();

governanceRouter.get(
  "/corrections",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const orgId = req.authUser.orgId;
    const { page, limit, offset } = parsePagination(q, 100, 500);
    const conds = [`c."organizationId" = $1`];
    const params: unknown[] = [orgId];
    if (q.status && q.status !== "ALL") { params.push(q.status); conds.push(`c."status" = $${params.length}::"CorrectionStatus"`); }
    if (q.entityType && q.entityType !== "ALL") { params.push(q.entityType); conds.push(`c."entityType" = $${params.length}`); }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(c."entityId" ILIKE ${s} OR c."reason" ILIKE ${s} OR ru."name" ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT c.*,
                ru."name" AS "reqName", ru."email" AS "reqEmail",
                rv."name" AS "revName", rv."email" AS "revEmail"
         FROM "CorrectionRequest" c
         JOIN "User" ru ON ru."id" = c."requestedById"
         LEFT JOIN "User" rv ON rv."id" = c."reviewerId"
         WHERE ${conds.join(" AND ")}
         ORDER BY c."requestDate" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM "CorrectionRequest" c JOIN "User" ru ON ru."id" = c."requestedById" WHERE ${conds.join(" AND ")}`,
        countParams
      ),
      queryOne<{ pendingCount: number; approvedCount: number; rejectedCount: number }>(
        `SELECT COUNT(*) FILTER (WHERE "status" = 'PENDING')::int AS "pendingCount",
                COUNT(*) FILTER (WHERE "status" = 'APPROVED')::int AS "approvedCount",
                COUNT(*) FILTER (WHERE "status" = 'REJECTED')::int AS "rejectedCount"
         FROM "CorrectionRequest" WHERE "organizationId" = $1`,
        [orgId]
      ),
    ]);
    return res.json({
      corrections: rows.map((c) =>
        serialize({
          ...c,
          createdAt: c.requestDate,
          reviewNotes: c.reviewerNotes,
          currentData: c.currentJson ? (() => { try { return JSON.parse(c.currentJson); } catch { return null; } })() : null,
          proposedData: c.proposedJson ? (() => { try { return JSON.parse(c.proposedJson); } catch { return null; } })() : null,
          requestedBy: { id: c.requestedById, name: c.reqName, email: c.reqEmail },
          reviewer: c.reviewerId ? { id: c.reviewerId, name: c.revName, email: c.revEmail } : null,
        })
      ),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
      summary: {
        pendingCount: Number(summaryRow?.pendingCount ?? 0),
        approvedCount: Number(summaryRow?.approvedCount ?? 0),
        rejectedCount: Number(summaryRow?.rejectedCount ?? 0),
      },
    });
  })
);

governanceRouter.post(
  "/corrections",
  requirePermission(canRequestCorrection),
  asyncHandler(async (req, res) => {
    const body = readInput(correctionRequestSchema, req.body);
    const orgId = req.authUser.orgId;
    const resolved = await resolveAndSnapshotEntity(orgId, body.entityType, body.entityId);
    if (!resolved) {
      throw notFound(`${body.entityType} record "${body.entityId}" not found in your organization`);
    }
    const proposed = (body.proposed ?? {}) as { action?: string };
    if (proposed.action === "VOID" && resolved.status === "VOID") {
      throw conflict("This document is already voided");
    }
    const dup = await queryOne<{ id: string }>(
      `SELECT "id" FROM "CorrectionRequest"
       WHERE "organizationId" = $1 AND "entityType" = $2 AND "entityId" = $3 AND "status" = 'PENDING' LIMIT 1`,
      [orgId, body.entityType, resolved.id]
    );
    if (dup) {
      throw conflict("A pending correction request already exists for this document");
    }

    const created = await queryOne<any>(
      `INSERT INTO "CorrectionRequest" ("id","organizationId","entityType","entityId","requestedById","reason","currentJson","proposedJson","status")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING') RETURNING *`,
      [newId(), orgId, body.entityType, resolved.id, req.authUser.id, body.reason, JSON.stringify(resolved.snapshot ?? {}), JSON.stringify(body.proposed ?? {})]
    );
    await audit({
      orgId,
      actorId: req.authUser.id,
      actorRole: req.authUser.role,
      action: "CORRECTION_REQUEST",
      entityType: body.entityType,
      entityId: resolved.id,
      reason: body.reason,
    });
    await notifyOwner(orgId, "Correction request pending", `${body.entityType} — ${body.reason}`);
    realtime.emitApprovalPending({ orgId, kind: "CORRECTION", entityId: created.id, status: "PENDING", actorName: req.authUser.name, summary: body.reason });
    return res.status(201).json({ ok: true, correction: serialize(created) });
  })
);

governanceRouter.post(
  "/corrections/:id/decision",
  requirePermission(canApproveCorrection, "Owner only"),
  asyncHandler(async (req, res) => {
    const body = readInput(correctionDecisionSchema, req.body);
    const orgId = req.authUser.orgId;
    let stockProductIds: string[] = [];
    const updated = await withTransaction(async (tx) => {
      const existing = await queryOne<any>(
        `SELECT * FROM "CorrectionRequest" WHERE "id" = $1 AND "organizationId" = $2 FOR UPDATE`,
        [String(req.params.id), orgId],
        tx
      );
      if (!existing) throw notFound("Correction request not found");
      if (existing.status !== "PENDING") throw new Error("Request already decided");
      if (body.approve) {
        const proposed = JSON.parse(existing.proposedJson || "{}") as { action?: string };
        if (proposed.action === "VOID") {
          if (existing.entityType === "SALE") {
            const s = await voidSaleTx(tx, { orgId, saleId: existing.entityId, userId: req.authUser.id, reason: existing.reason });
            stockProductIds = s.items.map((i: any) => i.productId);
          } else if (existing.entityType === "PURCHASE") {
            const p = await voidPurchaseTx(tx, { orgId, purchaseId: existing.entityId, userId: req.authUser.id, reason: existing.reason });
            stockProductIds = p.items.map((i: any) => i.productId);
          } else if (existing.entityType === "PAYMENT") {
            await deletePaymentTx(tx, { orgId, paymentId: existing.entityId });
          } else if (existing.entityType === "EXPENSE") {
            const exp = await queryOne<any>(`SELECT * FROM "Expense" WHERE "id" = $1 AND "organizationId" = $2 FOR UPDATE`, [existing.entityId, orgId], tx);
            if (!exp) throw notFound("Expense record no longer exists");
            await assertDateUnlocked(orgId, String(exp.expenseDate).slice(0, 10), true, tx);
            await query(`DELETE FROM "SalaryPayment" WHERE "organizationId" = $1 AND "expenseId" = $2`, [orgId, exp.id], tx);
            await query(`DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'EXPENSE' AND "referenceId" = $2`, [orgId, exp.id], tx);
            await query(`DELETE FROM "Expense" WHERE "id" = $1 AND "organizationId" = $2`, [exp.id, orgId], tx);
          }
        }
      }
      return queryOne<any>(
        `UPDATE "CorrectionRequest" SET "status" = $1::"CorrectionStatus", "reviewerId" = $2, "reviewedAt" = CURRENT_TIMESTAMP, "reviewerNotes" = $3 WHERE "id" = $4 RETURNING *`,
        [body.approve ? "APPROVED" : "REJECTED", req.authUser.id, body.notes ?? null, existing.id],
        tx
      );
    });
    await audit({
      orgId,
      actorId: req.authUser.id,
      actorRole: req.authUser.role,
      action: body.approve ? "CORRECTION_APPROVE" : "CORRECTION_REJECT",
      entityType: "CORRECTION",
      entityId: updated.id,
      reason: body.notes ?? updated.reason,
    });
    realtime.emitApprovalDecided({ orgId, kind: "CORRECTION", entityId: updated.id, status: body.approve ? "APPROVED" : "REJECTED", actorName: req.authUser.name });
    if (body.approve) {
      realtime.emitDashboardUpdated({ orgId, entityType: updated.entityType, entityId: updated.entityId, action: "voided" });
      if (stockProductIds.length > 0) {
        realtime.emitStockUpdated({ orgId, productIds: stockProductIds, reason: "CORRECTION_VOID" });
      }
    }
    return res.json({ ok: true, correction: serialize(updated) });
  })
);

governanceRouter.get(
  "/alerts",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const orgId = req.authUser.orgId;
    const { page, limit, offset } = parsePagination(q, 150, 500);
    const conds = [`a."organizationId" = $1`];
    const params: unknown[] = [orgId];
    if (q.status && q.status !== "ALL") { params.push(q.status); conds.push(`a."status" = $${params.length}::"AlertStatus"`); }
    if (q.severity && q.severity !== "ALL") { params.push(q.severity); conds.push(`a."severity" = $${params.length}::"AlertSeverity"`); }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(a."title" ILIKE ${s} OR a."message" ILIKE ${s} OR a."type" ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT a.*, u."name" AS "ackName"
         FROM "Alert" a LEFT JOIN "User" u ON u."id" = a."acknowledgedById"
         WHERE ${conds.join(" AND ")}
         ORDER BY a."createdAt" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM "Alert" a WHERE ${conds.join(" AND ")}`, countParams),
      queryOne<{ openCritical: number; openWarning: number; acknowledged: number }>(
        `SELECT COUNT(*) FILTER (WHERE "status" = 'OPEN' AND "severity" = 'CRITICAL')::int AS "openCritical",
                COUNT(*) FILTER (WHERE "status" = 'OPEN' AND "severity" = 'WARNING')::int AS "openWarning",
                COUNT(*) FILTER (WHERE "status" <> 'OPEN')::int AS "acknowledged"
         FROM "Alert" WHERE "organizationId" = $1`,
        [orgId]
      ),
    ]);
    return res.json({
      alerts: rows.map((a) => serialize({ ...a, acknowledgedBy: a.acknowledgedById ? { id: a.acknowledgedById, name: a.ackName } : null })),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
      summary: {
        openCritical: Number(summaryRow?.openCritical ?? 0),
        openWarning: Number(summaryRow?.openWarning ?? 0),
        acknowledged: Number(summaryRow?.acknowledged ?? 0),
      },
    });
  })
);

governanceRouter.post(
  "/alerts/:id/ack",
  requirePermissionKey(PERMISSION_KEYS.ALERT_ACK),
  asyncHandler(async (req, res) => {
    const body = readInput(alertAckSchema, req.body ?? {});
    const orgId = req.authUser.orgId;
    const alert = await queryOne<{ id: string }>(`SELECT "id" FROM "Alert" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), orgId]);
    if (!alert) throw notFound("Alert not found");
    const nextStatus = body.status ?? "ACKNOWLEDGED";
    const updated = await queryOne(
      `UPDATE "Alert" SET "status" = $1::"AlertStatus", "acknowledgedById" = $2, "acknowledgedAt" = CURRENT_TIMESTAMP, "resolution" = COALESCE($3, "resolution") WHERE "id" = $4 RETURNING *`,
      [nextStatus, req.authUser.id, body.resolution ?? null, alert.id]
    );
    await audit({
      orgId,
      actorId: req.authUser.id,
      actorRole: req.authUser.role,
      action: nextStatus === "RESOLVED" ? "ALERT_RESOLVE" : "ALERT_ACK",
      entityType: "ALERT",
      entityId: alert.id,
      reason: body.resolution,
    });
    realtime.emitAlertAcknowledged(orgId, alert.id);
    return res.json({ ok: true, alert: serialize(updated) });
  })
);

governanceRouter.get(
  "/notifications",
  requireAuth,
  asyncHandler(async (req, res) => {
    const notifications = await query<any>(
      `SELECT * FROM "Notification" WHERE "organizationId" = $1 AND "userId" = $2 ORDER BY "createdAt" DESC LIMIT 100`,
      [req.authUser.orgId, req.authUser.id]
    );
    return res.json({ notifications: serialize(notifications), unreadCount: notifications.filter((n) => !n.isRead).length });
  })
);

governanceRouter.post(
  "/notifications/read-all",
  requireAuth,
  asyncHandler(async (req, res) => {
    await query(`UPDATE "Notification" SET "isRead" = true WHERE "organizationId" = $1 AND "userId" = $2 AND "isRead" = false`, [req.authUser.orgId, req.authUser.id]);
    return res.json({ ok: true });
  })
);

governanceRouter.get(
  "/audit",
  requirePermission(canViewAudit, "Owner only"),
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 200, 500);
    const conds = [`l."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];
    if (q.action && q.action !== "ALL") { params.push(q.action); conds.push(`l."action" = $${params.length}`); }
    if (q.entityType && q.entityType !== "ALL") { params.push(q.entityType); conds.push(`l."entityType" = $${params.length}`); }
    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`(l."createdAt")::date >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`(l."createdAt")::date <= $${params.length}::date`); }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(l."action" ILIKE ${s} OR l."entityType" ILIKE ${s} OR COALESCE(l."entityId",'') ILIKE ${s} OR COALESCE(u."name",'') ILIKE ${s} OR COALESCE(l."reason",'') ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow] = await Promise.all([
      query<any>(
        `SELECT l.*, u."name" AS "actorName", u."email" AS "actorEmail"
         FROM "AuditLog" l LEFT JOIN "User" u ON u."id" = l."actorId"
         WHERE ${conds.join(" AND ")}
         ORDER BY l."createdAt" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM "AuditLog" l LEFT JOIN "User" u ON u."id" = l."actorId" WHERE ${conds.join(" AND ")}`,
        countParams
      ),
    ]);
    return res.json({
      logs: rows.map((l) =>
        serialize({
          ...l,
          oldJson: l.oldJson ? (() => { try { return JSON.parse(l.oldJson); } catch { return l.oldJson; } })() : null,
          newJson: l.newJson ? (() => { try { return JSON.parse(l.newJson); } catch { return l.newJson; } })() : null,
          actor: l.actorId ? { id: l.actorId, name: l.actorName, email: l.actorEmail } : null,
        })
      ),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
    });
  })
);

governanceRouter.delete(
  "/audit/:id",
  requireOwner,
  requireDeleteAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const id = String(req.params.id);
    const deleted = await queryOne<{ id: string }>(
      `DELETE FROM "AuditLog" WHERE "id" = $1 AND "organizationId" = $2 RETURNING "id"`,
      [id, orgId]
    );
    if (!deleted) throw notFound("Audit log entry not found");
    return res.json({ ok: true, deletedId: deleted.id });
  })
);

governanceRouter.delete(
  "/audit",
  requireOwner,
  requireDeleteAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = Array.from(new Set(rawIds.map((v: unknown) => String(v ?? "").trim()).filter(Boolean)));

    if (ids.length > 0) {
      if (ids.length > 500) {
        throw new AppError("You can bulk delete at most 500 audit logs at once", 400, "VALIDATION_ERROR");
      }
      const deleted = await query<{ id: string }>(
        `DELETE FROM "AuditLog" WHERE "organizationId" = $1 AND "id" = ANY($2::text[]) RETURNING "id"`,
        [orgId, ids]
      );
      return res.json({ ok: true, deletedCount: deleted.length });
    }

    const q = req.query as Record<string, string | undefined>;
    const mode = String(q.mode ?? "").toLowerCase();
    const entityType = q.entityType && q.entityType !== "ALL" ? String(q.entityType).trim() : "";
    const olderThanDaysRaw = q.olderThanDays ? Number(q.olderThanDays) : null;
    const beforeDate = q.beforeDate?.trim() || "";

    const conds = [`"organizationId" = $1`];
    const params: unknown[] = [orgId];

    if (entityType) {
      params.push(entityType);
      conds.push(`"entityType" = $${params.length}`);
    }

    if (mode === "all") {
      // Delete all matching audit logs for this organization
    } else if (olderThanDaysRaw !== null && Number.isInteger(olderThanDaysRaw) && olderThanDaysRaw >= 1 && olderThanDaysRaw <= 3650) {
      params.push(olderThanDaysRaw);
      conds.push(`"createdAt" < (CURRENT_TIMESTAMP - ($${params.length}::int * INTERVAL '1 day'))`);
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(beforeDate)) {
      params.push(beforeDate);
      conds.push(`("createdAt")::date <= $${params.length}::date`);
    } else {
      throw new AppError("Provide ids[], olderThanDays (1-3650), beforeDate (YYYY-MM-DD), or mode=all", 400, "VALIDATION_ERROR");
    }

    const deleted = await query<{ id: string }>(
      `DELETE FROM "AuditLog" WHERE ${conds.join(" AND ")} RETURNING "id"`,
      params
    );
    return res.json({ ok: true, deletedCount: deleted.length });
  })
);
