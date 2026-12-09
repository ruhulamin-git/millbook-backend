import { Router } from "express";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { readInput } from "../../domain/api-input";
import { canApproveCorrection, canMutate, canRequestCorrection, canViewAudit } from "../../domain/permissions";
import { alertAckSchema, correctionDecisionSchema, correctionRequestSchema } from "../../domain/schemas";
import { audit, notifyOwner } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";
import { voidSaleTx } from "../sales/sales.router";
import { voidPurchaseTx } from "../purchases/purchases.router";

async function snapshotEntity(orgId: string, entityType: string, entityId: string): Promise<unknown> {
  try {
    if (entityType === "SALE") {
      const sale = await queryOne(`SELECT * FROM "Sale" WHERE "id" = $1 AND "organizationId" = $2`, [entityId, orgId]);
      if (!sale) return null;
      const items = await query(`SELECT * FROM "SaleItem" WHERE "saleId" = $1`, [entityId]);
      return serialize({ ...sale, items });
    }
    if (entityType === "PURCHASE") {
      const p = await queryOne(`SELECT * FROM "Purchase" WHERE "id" = $1 AND "organizationId" = $2`, [entityId, orgId]);
      if (!p) return null;
      const items = await query(`SELECT * FROM "PurchaseItem" WHERE "purchaseId" = $1`, [entityId]);
      return serialize({ ...p, items });
    }
    if (entityType === "PAYMENT") return serialize(await queryOne(`SELECT * FROM "Payment" WHERE "id" = $1 AND "organizationId" = $2`, [entityId, orgId]));
    if (entityType === "EXPENSE") return serialize(await queryOne(`SELECT * FROM "Expense" WHERE "id" = $1 AND "organizationId" = $2`, [entityId, orgId]));
  } catch {
    return null;
  }
  return null;
}

export const governanceRouter = Router();

governanceRouter.get(
  "/corrections",
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await query<any>(
      `SELECT c.*,
              ru."name" AS "reqName", ru."email" AS "reqEmail",
              rv."name" AS "revName", rv."email" AS "revEmail"
       FROM "CorrectionRequest" c
       JOIN "User" ru ON ru."id" = c."requestedById"
       LEFT JOIN "User" rv ON rv."id" = c."reviewerId"
       WHERE c."organizationId" = $1
       ORDER BY c."requestDate" DESC
       LIMIT 100`,
      [req.authUser.orgId]
    );
    return res.json({
      corrections: rows.map((c) =>
        serialize({
          ...c,
          createdAt: c.requestDate,
          reviewNotes: c.reviewerNotes,
          requestedBy: { id: c.requestedById, name: c.reqName, email: c.reqEmail },
          reviewer: c.reviewerId ? { id: c.reviewerId, name: c.revName, email: c.revEmail } : null,
        })
      ),
    });
  })
);

governanceRouter.post(
  "/corrections",
  requirePermission(canRequestCorrection),
  asyncHandler(async (req, res) => {
    const body = readInput(correctionRequestSchema, req.body);
    const orgId = req.authUser.orgId;
    const current = await snapshotEntity(orgId, body.entityType, body.entityId);
    const created = await queryOne<any>(
      `INSERT INTO "CorrectionRequest" ("id","organizationId","entityType","entityId","requestedById","reason","currentJson","proposedJson","status")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING') RETURNING *`,
      [newId(), orgId, body.entityType, body.entityId, req.authUser.id, body.reason, JSON.stringify(current ?? {}), JSON.stringify(body.proposed ?? {})]
    );
    await audit({ orgId, actorId: req.authUser.id, action: "CORRECTION_REQUEST", entityType: body.entityType, entityId: body.entityId, reason: body.reason });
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
    const updated = await withTransaction(async (tx) => {
      const existing = await queryOne<any>(`SELECT * FROM "CorrectionRequest" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), orgId], tx);
      if (!existing) throw notFound("Correction request not found");
      if (existing.status !== "PENDING") throw new Error("Request already decided");
      if (body.approve) {
        const proposed = JSON.parse(existing.proposedJson || "{}") as { action?: string };
        if (existing.entityType === "SALE" && proposed.action === "VOID") await voidSaleTx(tx, { orgId, saleId: existing.entityId, userId: req.authUser.id, reason: existing.reason });
        if (existing.entityType === "PURCHASE" && proposed.action === "VOID") await voidPurchaseTx(tx, { orgId, purchaseId: existing.entityId, userId: req.authUser.id, reason: existing.reason });
      }
      return queryOne<any>(
        `UPDATE "CorrectionRequest" SET "status" = $1::"CorrectionStatus", "reviewerId" = $2, "reviewedAt" = CURRENT_TIMESTAMP, "reviewerNotes" = $3 WHERE "id" = $4 RETURNING *`,
        [body.approve ? "APPROVED" : "REJECTED", req.authUser.id, body.notes ?? null, existing.id],
        tx
      );
    });
    await audit({ orgId, actorId: req.authUser.id, action: body.approve ? "CORRECTION_APPROVE" : "CORRECTION_REJECT", entityType: "CORRECTION", entityId: updated.id });
    realtime.emitApprovalDecided({ orgId, kind: "CORRECTION", entityId: updated.id, status: body.approve ? "APPROVED" : "REJECTED", actorName: req.authUser.name });
    return res.json({ ok: true, correction: serialize(updated) });
  })
);

governanceRouter.get(
  "/alerts",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const conds = [`a."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];
    if (q.status) { params.push(q.status); conds.push(`a."status" = $${params.length}::"AlertStatus"`); }
    if (q.severity) { params.push(q.severity); conds.push(`a."severity" = $${params.length}::"AlertSeverity"`); }
    const rows = await query<any>(
      `SELECT a.*, u."name" AS "ackName"
       FROM "Alert" a LEFT JOIN "User" u ON u."id" = a."acknowledgedById"
       WHERE ${conds.join(" AND ")}
       ORDER BY a."createdAt" DESC LIMIT 150`,
      params
    );
    return res.json({
      alerts: rows.map((a) => serialize({ ...a, acknowledgedBy: a.acknowledgedById ? { id: a.acknowledgedById, name: a.ackName } : null })),
    });
  })
);

governanceRouter.post(
  "/alerts/:id/ack",
  requirePermission(canMutate),
  asyncHandler(async (req, res) => {
    const body = readInput(alertAckSchema, req.body ?? {});
    const orgId = req.authUser.orgId;
    const alert = await queryOne<{ id: string }>(`SELECT "id" FROM "Alert" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), orgId]);
    if (!alert) throw notFound("Alert not found");
    const updated = await queryOne(
      `UPDATE "Alert" SET "status" = 'ACKNOWLEDGED', "acknowledgedById" = $1, "acknowledgedAt" = CURRENT_TIMESTAMP, "resolution" = $2 WHERE "id" = $3 RETURNING *`,
      [req.authUser.id, body.resolution ?? null, alert.id]
    );
    await audit({ orgId, actorId: req.authUser.id, action: "ALERT_ACK", entityType: "ALERT", entityId: alert.id });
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
    const conds = [`l."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];
    if (q.action) { params.push(q.action); conds.push(`l."action" = $${params.length}`); }
    if (q.entityType) { params.push(q.entityType); conds.push(`l."entityType" = $${params.length}`); }
    params.push(Math.min(Number(q.limit) || 200, 500));
    const rows = await query<any>(
      `SELECT l.*, u."name" AS "actorName", u."email" AS "actorEmail"
       FROM "AuditLog" l LEFT JOIN "User" u ON u."id" = l."actorId"
       WHERE ${conds.join(" AND ")}
       ORDER BY l."createdAt" DESC LIMIT $${params.length}`,
      params
    );
    return res.json({
      logs: rows.map((l) =>
        serialize({
          ...l,
          oldJson: l.oldJson ? (() => { try { return JSON.parse(l.oldJson); } catch { return l.oldJson; } })() : null,
          newJson: l.newJson ? (() => { try { return JSON.parse(l.newJson); } catch { return l.newJson; } })() : null,
          actor: l.actorId ? { id: l.actorId, name: l.actorName, email: l.actorEmail } : null,
        })
      ),
    });
  })
);
