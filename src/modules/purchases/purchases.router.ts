import { Router } from "express";
import { randomUUID } from "crypto";
import { newId, query, queryOne, withTransaction, type DbClient } from "../../lib/db";
import { purchaseInput, readInput } from "../../domain/api-input";
import { getDateFilter } from "../../domain/date-filter";
import { canCreatePurchase, PERMISSION_KEYS } from "../../domain/permissions";
import { voidDocumentSchema } from "../../domain/schemas";
import { toBaseKg } from "../../domain/units";
import { audit } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { assertDateUnlocked, businessDate, nonnegativePaisa, requireOrgAccount, requireOrgParty, requireOrgProducts } from "../../lib/guards";
import { writeMovement } from "../../lib/inventory";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

export async function voidPurchaseTx(
  tx: DbClient,
  input: { orgId: string; purchaseId: string; userId: string; reason: string }
) {
  const p = await queryOne<any>(
    `SELECT * FROM "Purchase" WHERE ("id" = $1 OR LOWER(COALESCE("refNumber", '')) = LOWER($1)) AND "organizationId" = $2 FOR UPDATE`,
    [input.purchaseId, input.orgId],
    tx
  );
  if (!p) throw notFound("Purchase not found");
  if (p.status === "VOID") throw new Error("Purchase already voided");
  await assertDateUnlocked(input.orgId, String(p.purchaseDate).slice(0, 10), true, tx);

  const items = await query<any>(`SELECT * FROM "PurchaseItem" WHERE "purchaseId" = $1`, [p.id], tx);
  const purchaseMovements = await query<{ productId: string; unitCostPaisa: number; qtyBaseKg: number; totalCostPaisa: number }>(
    `SELECT "productId", "unitCostPaisa", "qtyBaseKg", "totalCostPaisa"
     FROM "InventoryMovement"
     WHERE "organizationId" = $1 AND "referenceType" = 'PURCHASE' AND "referenceId" = $2 AND "type" = 'PURCHASE_IN'`,
    [input.orgId, p.id],
    tx
  );
  const reverseRows =
    purchaseMovements.length > 0
      ? purchaseMovements.map((m) => ({
          productId: m.productId,
          qtyBaseKg: Number(m.qtyBaseKg),
          unitCostPaisa: Number(m.unitCostPaisa),
          totalCostPaisa: Number(m.totalCostPaisa),
        }))
      : items.map((it) => ({
          productId: it.productId,
          qtyBaseKg: Number(it.baseKg),
          unitCostPaisa: Number(it.ratePerKgPaisa),
          totalCostPaisa: Number(it.lineTotalPaisa),
        }));

  // Aggregate total qty to reverse per product so duplicate product lines cannot over-deduct
  const reqByProduct = new Map<string, number>();
  for (const r of reverseRows) {
    reqByProduct.set(r.productId, (reqByProduct.get(r.productId) ?? 0) + r.qtyBaseKg);
  }
  for (const [productId, reqKg] of reqByProduct.entries()) {
    const bal = await queryOne<{ qtyBaseKg: number }>(
      `SELECT "qtyBaseKg" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2 FOR UPDATE`,
      [input.orgId, productId],
      tx
    );
    const avail = bal ? Number(bal.qtyBaseKg) : 0;
    if (reqKg > avail + 1e-9) throw new Error("Cannot void purchase: stock already consumed/sold");
  }

  const purchaseMoveDate = businessDate(String(p.purchaseDate).slice(0, 10));
  for (const r of reverseRows) {
    await writeMovement(tx, {
      orgId: input.orgId,
      productId: r.productId,
      qtyBaseKg: -r.qtyBaseKg,
      unitCostPaisa: r.unitCostPaisa,
      totalCostPaisa: -r.totalCostPaisa,
      type: "REVERSAL",
      referenceType: "PURCHASE_VOID",
      referenceId: p.id,
      createdById: input.userId,
      moveDate: purchaseMoveDate,
    });
  }

  const refLabel = p.refNumber ?? p.id.slice(0, 8);

  // 1. Reverse initial direct supplier payment(s) logged on this purchase
  const directTxns = await query<{ accountId: string; amountPaisa: number; txnDate: string }>(
    `SELECT "accountId", "amountPaisa", "txnDate"
     FROM "AccountTransaction"
     WHERE "organizationId" = $1 AND "referenceType" = 'PURCHASE' AND "referenceId" = $2 AND "direction" = -1`,
    [input.orgId, p.id],
    tx
  );
  for (const t of directTxns) {
    const amt = Number(t.amountPaisa);
    if (amt > 0 && t.accountId) {
      const txnDateStr = String(t.txnDate).slice(0, 10);
      await assertDateUnlocked(input.orgId, txnDateStr);
      await query(
        `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
         VALUES ($1,$2,$3,$4::date,'REVERSAL',1,$5,'PURCHASE_VOID',$6,$7,$8)`,
        [newId(), input.orgId, t.accountId, txnDateStr, amt, p.id, `Void reversal ${refLabel}`, input.userId],
        tx
      );
    }
  }

  // 2. Reverse later payments allocated to this purchase via Payments & Ledger (exact account per payment)
  const allocations = await query<{
    allocationId: string;
    paymentId: string;
    allocPaisa: number;
    accountId: string | null;
    payDate: string;
    paymentAmountPaisa: number;
    paymentNotes: string | null;
  }>(
    `SELECT pa."id" AS "allocationId", pa."paymentId", pa."amountPaisa" AS "allocPaisa",
            pay."accountId", pay."payDate", pay."amountPaisa" AS "paymentAmountPaisa", pay."notes" AS "paymentNotes"
     FROM "PaymentAllocation" pa
     JOIN "Payment" pay ON pay."id" = pa."paymentId"
     WHERE pa."purchaseId" = $1 AND pay."organizationId" = $2`,
    [p.id, input.orgId],
    tx
  );

  const allocByPayment = new Map<
    string,
    { totalAlloc: number; paymentAmount: number; accountId: string | null; payDate: string; notes: string | null; allocationIds: string[] }
  >();
  for (const a of allocations) {
    const amt = Number(a.allocPaisa);
    const cur = allocByPayment.get(a.paymentId) ?? {
      totalAlloc: 0,
      paymentAmount: Number(a.paymentAmountPaisa),
      accountId: a.accountId,
      payDate: String(a.payDate).slice(0, 10),
      notes: a.paymentNotes,
      allocationIds: [],
    };
    cur.totalAlloc += amt;
    cur.allocationIds.push(a.allocationId);
    allocByPayment.set(a.paymentId, cur);
  }

  for (const [paymentId, info] of allocByPayment.entries()) {
    await assertDateUnlocked(input.orgId, info.payDate, true, tx);
    await query(`DELETE FROM "PaymentAllocation" WHERE "id" = ANY($1::text[])`, [info.allocationIds], tx);
    const remainingPayment = info.paymentAmount - info.totalAlloc;
    // Update/remove the Payment's AccountTransaction directly so a later Payment delete can never double-reverse cash
    const payTxn = await queryOne<{ id: string }>(
      `SELECT "id" FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'PAYMENT' AND "referenceId" = $2 LIMIT 1 FOR UPDATE`,
      [input.orgId, paymentId],
      tx
    );
    if (remainingPayment <= 0) {
      if (payTxn) {
        await query(`DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'PAYMENT' AND "referenceId" = $2`, [input.orgId, paymentId], tx);
      } else if (info.totalAlloc > 0 && info.accountId) {
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,'REVERSAL',1,$5,'PURCHASE_VOID',$6,$7,$8)`,
          [newId(), input.orgId, info.accountId, info.payDate, info.totalAlloc, p.id, `Void reversal ${refLabel} (payment ${paymentId.slice(0, 8)})`, input.userId],
          tx
        );
      }
      await query(`DELETE FROM "Payment" WHERE "id" = $1 AND "organizationId" = $2`, [paymentId, input.orgId], tx);
    } else {
      if (payTxn) {
        await query(`UPDATE "AccountTransaction" SET "amountPaisa" = $1 WHERE "id" = $2`, [remainingPayment, payTxn.id], tx);
      } else if (info.totalAlloc > 0 && info.accountId) {
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,'REVERSAL',1,$5,'PURCHASE_VOID',$6,$7,$8)`,
          [newId(), input.orgId, info.accountId, info.payDate, info.totalAlloc, p.id, `Void reversal ${refLabel} (payment ${paymentId.slice(0, 8)})`, input.userId],
          tx
        );
      }
      const note = [info.notes, `Adjusted -৳${(info.totalAlloc / 100).toFixed(2)} due to void purchase ${refLabel}`].filter(Boolean).join(" | ");
      await query(
        `UPDATE "Payment" SET "amountPaisa" = $1, "notes" = $2 WHERE "id" = $3 AND "organizationId" = $4`,
        [remainingPayment, note, paymentId, input.orgId],
        tx
      );
    }
  }

  // 3. Legacy fallback if a pre-existing purchase had paidPaisa & accountId without an AccountTransaction row
  if (directTxns.length === 0 && allocations.length === 0 && Number(p.paidPaisa) > 0 && p.accountId) {
    await query(
      `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
       VALUES ($1,$2,$3,$4::date,'REVERSAL',1,$5,'PURCHASE_VOID',$6,$7,$8)`,
      [newId(), input.orgId, p.accountId, String(p.purchaseDate).slice(0, 10), Number(p.paidPaisa), p.id, `Void reversal ${refLabel}`, input.userId],
      tx
    );
  }

  await query(`UPDATE "Purchase" SET "status" = 'VOID', "paidPaisa" = 0, "duePaisa" = 0, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`, [p.id], tx);
  return { ...p, items };
}

export const purchasesRouter = Router();

purchasesRouter.get(
  "/",
  requirePermissionKey([PERMISSION_KEYS.PURCHASE_VIEW, PERMISSION_KEYS.PURCHASE_CREATE]),
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 100, 500);
    const conds = [`p."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];

    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`p."purchaseDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`p."purchaseDate" <= $${params.length}::date`); }
    if (q.supplierId) { params.push(q.supplierId); conds.push(`p."supplierId" = $${params.length}`); }
    if (q.status === "DUE") {
      conds.push(`p."status" = 'FINAL' AND p."duePaisa" > 0`);
    } else if (q.status && q.status !== "ALL") {
      params.push(q.status);
      conds.push(`p."status" = $${params.length}::"DocStatus"`);
    }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(s."name" ILIKE ${s} OR s."code" ILIKE ${s} OR COALESCE(p."truckNumber",'') ILIKE ${s} OR COALESCE(p."slipNumber",'') ILIKE ${s} OR COALESCE(p."refNumber",'') ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT p.*, s."name" AS "supplierName", s."code" AS "supplierCode", s."phone" AS "supplierPhone", s."address" AS "supplierAddress",
                fa."name" AS "accountName"
         FROM "Purchase" p
         JOIN "Party" s ON s."id" = p."supplierId"
         LEFT JOIN "FinancialAccount" fa ON fa."id" = p."accountId"
         WHERE ${conds.join(" AND ")}
         ORDER BY p."purchaseDate" DESC, p."createdAt" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM "Purchase" p JOIN "Party" s ON s."id" = p."supplierId" WHERE ${conds.join(" AND ")}`,
        countParams
      ),
      queryOne<{ totalPurchasedPaisa: number; totalPayablePaisa: number; finalCount: number; totalKg: number }>(
        `SELECT COALESCE(SUM(CASE WHEN p."status" = 'FINAL' THEN p."totalPaisa" ELSE 0 END), 0) AS "totalPurchasedPaisa",
                COALESCE(SUM(CASE WHEN p."status" = 'FINAL' THEN p."duePaisa" ELSE 0 END), 0) AS "totalPayablePaisa",
                COUNT(*) FILTER (WHERE p."status" = 'FINAL')::int AS "finalCount",
                COALESCE((
                  SELECT SUM(pi."baseKg") FROM "PurchaseItem" pi
                  JOIN "Purchase" p2 ON p2."id" = pi."purchaseId"
                  JOIN "Party" s2 ON s2."id" = p2."supplierId"
                  WHERE p2."status" = 'FINAL' AND ${conds.join(" AND ").replaceAll('p."', 'p2."').replaceAll('s."', 's2."')}
                ), 0) AS "totalKg"
         FROM "Purchase" p JOIN "Party" s ON s."id" = p."supplierId"
         WHERE ${conds.join(" AND ")}`,
        countParams
      ),
    ]);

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
          accountName: r.accountName ?? null,
          supplier: { id: r.supplierId, name: r.supplierName, code: r.supplierCode, phone: r.supplierPhone, address: r.supplierAddress },
          items: itemsMap.get(r.id) ?? [],
        })
      ),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
      summary: {
        totalPurchasedPaisa: Number(summaryRow?.totalPurchasedPaisa ?? 0),
        totalPayablePaisa: Number(summaryRow?.totalPayablePaisa ?? 0),
        finalCount: Number(summaryRow?.finalCount ?? 0),
        totalKg: Number(summaryRow?.totalKg ?? 0),
      },
    });
  })
);

purchasesRouter.get(
  "/:id",
  requirePermissionKey([PERMISSION_KEYS.PURCHASE_VIEW, PERMISSION_KEYS.PURCHASE_CREATE]),
  asyncHandler(async (req, res) => {
    const key = decodeURIComponent(String(req.params.id));
    const row = await queryOne<any>(
      `SELECT p.*, s."name" AS "supplierName", s."code" AS "supplierCode", s."slug" AS "supplierSlug", s."phone" AS "supplierPhone", s."address" AS "supplierAddress",
              fa."name" AS "accountName"
       FROM "Purchase" p
       JOIN "Party" s ON s."id" = p."supplierId"
       LEFT JOIN "FinancialAccount" fa ON fa."id" = p."accountId"
       WHERE (p."id" = $1 OR LOWER(COALESCE(p."refNumber", '')) = LOWER($1)) AND p."organizationId" = $2`,
      [key, req.authUser.orgId]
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
        supplier: {
          id: row.supplierId,
          slug: row.supplierSlug,
          name: row.supplierName,
          code: row.supplierCode,
          phone: row.supplierPhone,
          address: row.supplierAddress,
        },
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
      await assertDateUnlocked(orgId, data.purchaseDate, true, tx);
      const supplier = await requireOrgParty(tx, orgId, data.supplierId);
      if (supplier.type === "CUSTOMER") {
        throw new Error("Selected party is a Customer only. Mark as Supplier/Both before recording a purchase.");
      }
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
      if (paid > 0 && !data.accountId) {
        throw new Error("Please select a Cash/Bank account to deduct the paid amount");
      }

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
      // Allocate landed cost adjustments (transport + otherCost - discount) proportionally into inventory WAC
      const landedAdjustment = transport + other - discount;
      const totalBaseKg = norm.reduce((s, n) => s + n.baseKg, 0) || 1;
      let allocatedAdj = 0;
      for (let idx = 0; idx < norm.length; idx++) {
        const n = norm[idx];
        const share =
          idx === norm.length - 1
            ? landedAdjustment - allocatedAdj
            : subtotal > 0
              ? Math.round((landedAdjustment * n.line) / subtotal)
              : Math.round((landedAdjustment * n.baseKg) / totalBaseKg);
        allocatedAdj += share;
        const landedLinePaisa = Math.max(0, n.line + share);
        const landedUnitCostPaisa = n.baseKg > 0 ? Math.round(landedLinePaisa / n.baseKg) : n.ratePaisa;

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
          unitCostPaisa: landedUnitCostPaisa,
          totalCostPaisa: landedLinePaisa,
          type: "PURCHASE_IN",
          referenceType: "PURCHASE",
          referenceId: purchaseId,
          createdById: userId,
          moveDate: businessDate(data.purchaseDate),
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
             WHERE pi."productId" = $1 AND p."organizationId" = $2 AND p."status" = 'FINAL' AND p."id" <> $3
             ORDER BY p."purchaseDate" DESC LIMIT 10`,
            [n.productId, orgId, purchaseId],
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
  requirePermissionKey(PERMISSION_KEYS.PURCHASE_VOID),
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
