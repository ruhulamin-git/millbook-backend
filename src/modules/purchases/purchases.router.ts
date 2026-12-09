import { Router } from "express";
import { randomUUID } from "crypto";
import { newId, query, queryOne, withTransaction, type DbClient } from "../../lib/db";
import { purchaseInput, readInput } from "../../domain/api-input";
import { getDateFilter } from "../../domain/date-filter";
import { canCreatePurchase } from "../../domain/permissions";
import { voidDocumentSchema } from "../../domain/schemas";
import { toBaseKg } from "../../domain/units";
import { audit } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { assertDateUnlocked, businessDate, nonnegativePaisa, requireOrgAccount, requireOrgParty, requireOrgProducts } from "../../lib/guards";
import { writeMovement } from "../../lib/inventory";
import { serialize } from "../../lib/serialize";
import { requireAuth, requireOwner, requirePermission } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

export async function voidPurchaseTx(
  tx: DbClient,
  input: { orgId: string; purchaseId: string; userId: string; reason: string }
) {
  const p = await queryOne<any>(`SELECT * FROM "Purchase" WHERE "id" = $1 AND "organizationId" = $2`, [input.purchaseId, input.orgId], tx);
  if (!p) throw notFound("Purchase not found");
  if (p.status === "VOID") throw new Error("Purchase already voided");

  const items = await query<any>(`SELECT * FROM "PurchaseItem" WHERE "purchaseId" = $1`, [p.id], tx);
  for (const it of items) {
    const bal = await queryOne<{ qtyBaseKg: number }>(
      `SELECT "qtyBaseKg" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2`,
      [input.orgId, it.productId],
      tx
    );
    const avail = bal ? Number(bal.qtyBaseKg) : 0;
    if (Number(it.baseKg) > avail) throw new Error("Cannot void purchase: stock already consumed/sold");
    await writeMovement(tx, {
      orgId: input.orgId,
      productId: it.productId,
      qtyBaseKg: -Number(it.baseKg),
      unitCostPaisa: Number(it.ratePerKgPaisa),
      type: "REVERSAL",
      referenceType: "PURCHASE_VOID",
      referenceId: p.id,
      createdById: input.userId,
    });
  }

  await query(`UPDATE "Purchase" SET "status" = 'VOID', "duePaisa" = 0, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`, [p.id], tx);
  if (Number(p.paidPaisa) > 0 && p.accountId) {
    await query(
      `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
       VALUES ($1,$2,$3,CURRENT_DATE,'REVERSAL',1,$4,'PURCHASE_VOID',$5,$6,$7)`,
      [newId(), input.orgId, p.accountId, Number(p.paidPaisa), p.id, `Void reversal ${p.refNumber ?? p.id.slice(0, 8)}`, input.userId],
      tx
    );
  }
  return { ...p, items };
}

export const purchasesRouter = Router();

purchasesRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const conds = [`p."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];

    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`p."purchaseDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`p."purchaseDate" <= $${params.length}::date`); }
    if (q.supplierId) { params.push(q.supplierId); conds.push(`p."supplierId" = $${params.length}`); }
    if (q.status) { params.push(q.status); conds.push(`p."status" = $${params.length}::"DocStatus"`); }
    params.push(Math.min(Number(q.limit) || 100, 500));

    const rows = await query<any>(
      `SELECT p.*, s."name" AS "supplierName", s."code" AS "supplierCode"
       FROM "Purchase" p
       JOIN "Party" s ON s."id" = p."supplierId"
       WHERE ${conds.join(" AND ")}
       ORDER BY p."purchaseDate" DESC, p."createdAt" DESC
       LIMIT $${params.length}`,
      params
    );

    const ids = rows.map((r) => r.id);
    const items = ids.length
      ? await query<any>(
          `SELECT pi.*, pr."nameEn", pr."code"
           FROM "PurchaseItem" pi JOIN "Product" pr ON pr."id" = pi."productId"
           WHERE pi."purchaseId" = ANY($1::text[])`,
          [ids]
        )
      : [];
    const itemsMap = new Map<string, any[]>();
    for (const it of items) {
      const list = itemsMap.get(it.purchaseId) ?? [];
      list.push({ ...it, product: { id: it.productId, nameEn: it.nameEn, code: it.code } });
      itemsMap.set(it.purchaseId, list);
    }

    return res.json({
      purchases: rows.map((r) =>
        serialize({
          ...r,
          supplier: { id: r.supplierId, name: r.supplierName, code: r.supplierCode },
          items: itemsMap.get(r.id) ?? [],
        })
      ),
    });
  })
);

purchasesRouter.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await queryOne<any>(
      `SELECT p.*, s."name" AS "supplierName", s."code" AS "supplierCode"
       FROM "Purchase" p JOIN "Party" s ON s."id" = p."supplierId"
       WHERE p."id" = $1 AND p."organizationId" = $2`,
      [String(req.params.id), req.authUser.orgId]
    );
    if (!row) throw notFound("Purchase not found");
    const items = await query<any>(
      `SELECT pi.*, pr."nameEn", pr."code"
       FROM "PurchaseItem" pi JOIN "Product" pr ON pr."id" = pi."productId"
       WHERE pi."purchaseId" = $1`,
      [row.id]
    );
    return res.json({
      purchase: serialize({
        ...row,
        supplier: { id: row.supplierId, name: row.supplierName, code: row.supplierCode },
        items: items.map((it) => ({ ...it, product: { id: it.productId, nameEn: it.nameEn, code: it.code } })),
      }),
    });
  })
);

purchasesRouter.post(
  "/",
  requirePermission(canCreatePurchase),
  asyncHandler(async (req, res) => {
    const data = readInput(purchaseInput, req.body);
    const orgId = req.authUser.orgId;
    const userId = req.authUser.id;
    businessDate(data.purchaseDate);
    await assertDateUnlocked(orgId, data.purchaseDate);

    const transportTaka = data.transport ?? 0;
    const otherCostTaka = data.otherCost ?? 0;
    const discountTaka = data.discount ?? 0;
    const paidTaka = data.paid ?? 0;
    [transportTaka, otherCostTaka, discountTaka, paidTaka].forEach((a) => nonnegativePaisa(a));

    const createdAlerts: Array<{ id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string }> = [];

    const purchase = await withTransaction(async (tx) => {
      const supplier = await requireOrgParty(tx, orgId, data.supplierId);
      await requireOrgAccount(tx, orgId, data.accountId);
      const productIds = [...new Set(data.items.map((i) => i.productId))];
      await requireOrgProducts(tx, orgId, productIds);

      const productRows = await query<{ id: string; bagKg: number | null }>(
        `SELECT "id","bagKg" FROM "Product" WHERE "organizationId" = $1 AND "id" = ANY($2::text[])`,
        [orgId, productIds],
        tx
      );
      const bagById = new Map(productRows.map((p) => [p.id, p.bagKg ? Number(p.bagKg) : 50]));

      let subtotal = 0;
      const norm: Array<{ productId: string; qty: number; unitCode: string; baseKg: number; ratePaisa: number; line: number }> = [];
      for (const it of data.items) {
        const baseKg = toBaseKg(it.qty, it.unitCode, it.unitCode.toLowerCase() === "bag" ? bagById.get(it.productId) ?? 50 : undefined);
        const ratePaisa = Math.round(it.ratePerKg * 100);
        const line = Math.round(baseKg * ratePaisa);
        subtotal += line;
        norm.push({ productId: it.productId, qty: it.qty, unitCode: it.unitCode, baseKg, ratePaisa, line });
      }

      const transport = Math.round(transportTaka * 100);
      const other = Math.round(otherCostTaka * 100);
      const discount = Math.round(discountTaka * 100);
      const total = subtotal + transport + other - discount;
      if (total < 0) throw new Error("Purchase total cannot be negative");
      const paid = Math.round(paidTaka * 100);
      if (paid < 0 || paid > total) throw new Error("Invalid paid amount");

      const purchaseId = newId();
      const created = await queryOne<any>(
        `INSERT INTO "Purchase"
          ("id","organizationId","supplierId","purchaseDate","subtotalPaisa","transportPaisa","otherCostPaisa","discountPaisa","totalPaisa","paidPaisa","duePaisa","truckNumber","slipNumber","moisturePct","notes","paymentMethod","accountId","createdById","idempotencyKey")
         VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
         RETURNING *`,
        [
          purchaseId, orgId, data.supplierId, data.purchaseDate, subtotal, transport, other, discount,
          total, paid, total - paid, data.truckNumber ?? null, data.slipNumber ?? null,
          data.moisturePct ?? null, data.notes ?? null, data.paymentMethod ?? null,
          data.accountId || null, userId, data.idempotencyKey || randomUUID(),
        ],
        tx
      );

      const createdItems = [];
      for (const n of norm) {
        const item = await queryOne<any>(
          `INSERT INTO "PurchaseItem" ("id","purchaseId","productId","qty","unitCode","baseKg","ratePerKgPaisa","lineTotalPaisa")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [newId(), purchaseId, n.productId, n.qty, n.unitCode, n.baseKg, n.ratePaisa, n.line],
          tx
        );
        createdItems.push(item);
        await writeMovement(tx, {
          orgId,
          productId: n.productId,
          qtyBaseKg: n.baseKg,
          unitCostPaisa: n.ratePaisa,
          type: "PURCHASE_IN",
          referenceType: "PURCHASE",
          referenceId: purchaseId,
          createdById: userId,
          moveDate: new Date(data.purchaseDate),
        });
      }

      if (paid > 0 && data.accountId) {
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,'PAYMENT',-1,$5,'PURCHASE',$6,$7,$8)`,
          [newId(), orgId, data.accountId, data.purchaseDate, paid, purchaseId, `Supplier payment for ${purchaseId.slice(0, 8)}`, userId],
          tx
        );
      }

      try {
        for (const n of norm) {
          const recent = await query<{ ratePerKgPaisa: number }>(
            `SELECT pi."ratePerKgPaisa" FROM "PurchaseItem" pi JOIN "Purchase" p ON p."id" = pi."purchaseId"
             WHERE pi."productId" = $1 AND p."organizationId" = $2 ORDER BY p."purchaseDate" DESC LIMIT 10`,
            [n.productId, orgId],
            tx
          );
          if (recent.length >= 3) {
            const avg = recent.reduce((a, r) => a + Number(r.ratePerKgPaisa), 0) / recent.length;
            if (avg > 0 && n.ratePaisa > avg * 1.1) {
              const pct = Math.round(((n.ratePaisa - avg) / avg) * 100);
              const alert = await queryOne<any>(
                `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId")
                 VALUES ($1,$2,'SUPPLIER_RATE_HIGH',$3::"AlertSeverity",$4,$5,'PURCHASE',$6) RETURNING *`,
                [newId(), orgId, pct > 20 ? "CRITICAL" : "WARNING", "Wheat rate above recent average", `Current purchase rate is ${pct}% above the recent weighted average.`, purchaseId],
                tx
              );
              if (alert) createdAlerts.push(alert);
            }
          }
        }
      } catch {
        // ignore alert errors
      }
      return { ...created, supplier, items: createdItems };
    });

    await audit({ orgId, actorId: userId, action: "PURCHASE_CREATE", entityType: "PURCHASE", entityId: purchase.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "PURCHASE", entityId: purchase.id, action: "created" });
    realtime.emitStockUpdated({ orgId, productIds: data.items.map((i) => i.productId), reason: "PURCHASE_IN" });
    for (const a of createdAlerts) realtime.emitAlertCreated({ orgId, alertId: a.id, type: a.type, severity: a.severity, title: a.title, message: a.message });
    return res.status(201).json({ ok: true, purchase: serialize(purchase) });
  })
);

purchasesRouter.post(
  "/:id/void",
  requireOwner,
  asyncHandler(async (req, res) => {
    const body = readInput(voidDocumentSchema, req.body);
    const orgId = req.authUser.orgId;
    const p = await withTransaction((tx) => voidPurchaseTx(tx, { orgId, purchaseId: String(req.params.id), userId: req.authUser.id, reason: body.reason }));
    await audit({ orgId, actorId: req.authUser.id, action: "VOID", entityType: "PURCHASE", entityId: p.id, reason: body.reason });
    realtime.emitDashboardUpdated({ orgId, entityType: "PURCHASE", entityId: p.id, action: "voided" });
    realtime.emitStockUpdated({ orgId, productIds: p.items.map((i: any) => i.productId), reason: "PURCHASE_VOID" });
    return res.json({ ok: true, id: p.id });
  })
);
