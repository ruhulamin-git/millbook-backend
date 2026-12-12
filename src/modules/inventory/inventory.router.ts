import { Router } from "express";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { readInput, stockAdjustmentInput, stockOpeningInput } from "../../domain/api-input";
import { canAdjustStock, canApproveStockTake, canManageOpeningStock, canMutate, PERMISSION_KEYS } from "../../domain/permissions";
import { stockTakeSchema } from "../../domain/schemas";
import { buildLedger, checkConsistency, stockStatus, sumMovements, toBags, type MovementKind } from "../../domain/stock";
import { toBaseKg } from "../../domain/units";
import { audit, notifyOwner } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { assertDateUnlocked, businessDate, requireOrgProducts } from "../../lib/guards";
import { getDateFilter } from "../../domain/date-filter";
import { writeMovement } from "../../lib/inventory";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

async function getNegativePolicy(orgId: string): Promise<"BLOCK" | "WARN" | "ALLOW"> {
  const s = await queryOne<{ value: string }>(`SELECT "value" FROM "AppSetting" WHERE "organizationId" = $1 AND "key" = 'NEGATIVE_STOCK_POLICY'`, [orgId]);
  const v = (s?.value ?? "BLOCK").toUpperCase();
  return v === "ALLOW" || v === "WARN" ? v : "BLOCK";
}

export const inventoryRouter = Router();

inventoryRouter.get(
  "/stock",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const orgId = req.authUser.orgId;
    const { page, limit, offset } = parsePagination(q, 500, 500);
    const conds = [`p."organizationId" = $1`, `p."tracked" = true`];
    const params: unknown[] = [orgId];
    if (q.type && q.type !== "ALL") {
      params.push(q.type);
      conds.push(`p."type" = $${params.length}::"ProductType"`);
    }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(p."nameEn" ILIKE ${s} OR COALESCE(p."nameBn",'') ILIKE ${s} OR p."code" ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT p.*, u."code" AS "unitCode",
                COALESCE(ib."qtyBaseKg", 0) AS "qtyBaseKg",
                COALESCE(ib."valuePaisa", 0) AS "valuePaisa"
         FROM "Product" p
         JOIN "Unit" u ON u."id" = p."baseUnitId"
         LEFT JOIN "InventoryBalance" ib ON ib."organizationId" = p."organizationId" AND ib."productId" = p."id"
         WHERE ${conds.join(" AND ")}
         ORDER BY p."code" ASC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM "Product" p WHERE ${conds.join(" AND ")}`, countParams),
      queryOne<{ totalKg: number; totalValuePaisa: number; lowCount: number; trackedCount: number }>(
        `SELECT COALESCE(SUM(COALESCE(ib."qtyBaseKg", 0)), 0) AS "totalKg",
                COALESCE(SUM(COALESCE(ib."valuePaisa", 0)), 0) AS "totalValuePaisa",
                COUNT(*) FILTER (WHERE p."reorderKg" IS NOT NULL AND p."reorderKg" > 0 AND COALESCE(ib."qtyBaseKg", 0) <= p."reorderKg")::int AS "lowCount",
                COUNT(*)::int AS "trackedCount"
         FROM "Product" p
         LEFT JOIN "InventoryBalance" ib ON ib."organizationId" = p."organizationId" AND ib."productId" = p."id"
         WHERE p."organizationId" = $1 AND p."tracked" = true`,
        [orgId]
      ),
    ]);
    const stock = rows.map((p) => {
      const currentKg = Math.round(Number(p.qtyBaseKg ?? 0) * 1000) / 1000;
      const minKg = p.reorderKg ? Number(p.reorderKg) : 0;
      const bagKg = p.bagKg ? Number(p.bagKg) : 50;
      const valuePaisa = Number(p.valuePaisa ?? 0);
      return {
        productId: p.id,
        code: p.code,
        name: p.nameEn,
        nameBn: p.nameBn,
        type: p.type,
        unit: p.unitCode,
        bagKg,
        currentKg,
        qtyBaseKg: currentKg,
        currentBags: toBags(currentKg, bagKg),
        minKg,
        valuePaisa,
        avgCostPaisa: currentKg > 0 ? Math.round(valuePaisa / currentKg) : Number(p.defaultRatePaisa),
        status: stockStatus(currentKg, minKg),
        product: { id: p.id, code: p.code, nameEn: p.nameEn, type: p.type, bagKg, reorderKg: p.reorderKg },
      };
    });
    return res.json({
      stock,
      balances: stock,
      pagination: buildPagination(Number(countRow?.total ?? stock.length), page, limit),
      summary: {
        totalKg: Number(summaryRow?.totalKg ?? 0),
        totalValuePaisa: Number(summaryRow?.totalValuePaisa ?? 0),
        lowCount: Number(summaryRow?.lowCount ?? 0),
        trackedCount: Number(summaryRow?.trackedCount ?? 0),
      },
    });
  })
);

inventoryRouter.get(
  "/stock/consistency",
  requireAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const [products, balances, movements] = await Promise.all([
      query<{ id: string; nameEn: string }>(`SELECT "id","nameEn" FROM "Product" WHERE "organizationId" = $1 AND "tracked" = true`, [orgId]),
      query<{ productId: string; qtyBaseKg: number }>(`SELECT "productId","qtyBaseKg" FROM "InventoryBalance" WHERE "organizationId" = $1`, [orgId]),
      query<{ productId: string; sumKg: number }>(`SELECT "productId", COALESCE(SUM("qtyBaseKg"),0) AS "sumKg" FROM "InventoryMovement" WHERE "organizationId" = $1 GROUP BY "productId"`, [orgId]),
    ]);
    const balMap = new Map(balances.map((b) => [b.productId, Number(b.qtyBaseKg)]));
    const movMap = new Map(movements.map((m) => [m.productId, Number(m.sumKg)]));
    return res.json(checkConsistency(products.map((p) => ({ id: p.id, name: p.nameEn, balanceKg: balMap.get(p.id) ?? 0, ledgerKg: movMap.get(p.id) ?? 0 }))));
  })
);

inventoryRouter.get(
  "/stock/ledger",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 150, 500);
    const params: unknown[] = [req.authUser.orgId];
    const conds = [`m."organizationId" = $1`];
    if (q.productId) { params.push(q.productId); conds.push(`m."productId" = $${params.length}`); }
    if (q.type && q.type !== "ALL") { params.push(q.type); conds.push(`m."type" = $${params.length}::"MovementType"`); }
    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`m."moveDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`m."moveDate" <= $${params.length}::date`); }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(p."nameEn" ILIKE ${s} OR p."code" ILIKE ${s} OR COALESCE(m."referenceId",'') ILIKE ${s} OR COALESCE(m."referenceType",'') ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow] = await Promise.all([
      query<any>(
        `SELECT m.*, p."code", p."nameEn", p."nameBn"
         FROM "InventoryMovement" m JOIN "Product" p ON p."id" = m."productId"
         WHERE ${conds.join(" AND ")}
         ORDER BY m."moveDate" DESC, m."createdAt" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM "InventoryMovement" m JOIN "Product" p ON p."id" = m."productId" WHERE ${conds.join(" AND ")}`,
        countParams
      ),
    ]);
    return res.json({
      movements: rows.map((m) =>
        serialize({
          ...m,
          valuePaisa: Number(m.totalCostPaisa ?? 0),
          product: { id: m.productId, code: m.code, nameEn: m.nameEn, nameBn: m.nameBn },
        })
      ),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
    });
  })
);

inventoryRouter.get(
  "/stock/:productId/ledger",
  requireAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const product = await queryOne<any>(
      `SELECT p.*, u."code" AS "unitCode" FROM "Product" p JOIN "Unit" u ON u."id" = p."baseUnitId" WHERE p."id" = $1 AND p."organizationId" = $2`,
      [String(req.params.productId), orgId]
    );
    if (!product) throw notFound("Product not found");
    const all = await query<any>(`SELECT * FROM "InventoryMovement" WHERE "organizationId" = $1 AND "productId" = $2 ORDER BY "moveDate" ASC`, [orgId, product.id]);
    const rows = buildLedger(
      all.map((m) => ({
        id: m.id,
        date: new Date(m.moveDate),
        kind: m.type as MovementKind,
        qtyBaseKg: Number(m.qtyBaseKg),
        referenceType: m.referenceType,
        referenceId: m.referenceId,
        unitCostPaisa: Number(m.unitCostPaisa),
      })),
      0
    );
    return res.json({
      product: { id: product.id, code: product.code, name: product.nameEn, unit: product.unitCode, bagKg: product.bagKg ? Number(product.bagKg) : 50 },
      rows: serialize(rows),
      currentKg: sumMovements(all.map((m) => ({ qtyBaseKg: Number(m.qtyBaseKg) }))),
    });
  })
);

inventoryRouter.post(
  "/stock/opening",
  requirePermission(canManageOpeningStock, "Owner only"),
  asyncHandler(async (req, res) => {
    const data = readInput(stockOpeningInput, { ...(req.body ?? {}), kind: "opening" });
    const orgId = req.authUser.orgId;
    await assertDateUnlocked(orgId, data.date);
    const openingRef = `OPEN-${Date.now().toString(36).toUpperCase()}`;
    const productIds: string[] = [];
    await withTransaction(async (tx) => {
      for (const it of data.items) {
        const product = await queryOne<any>(`SELECT * FROM "Product" WHERE "id" = $1 AND "organizationId" = $2`, [it.productId, orgId], tx);
        if (!product) throw new Error("Product not found");
        const kg = toBaseKg(it.qty, it.unitCode, it.unitCode.toLowerCase() === "bag" ? (product.bagKg ? Number(product.bagKg) : 50) : undefined);
        if (kg <= 0) continue;
        await writeMovement(tx, {
          orgId,
          productId: it.productId,
          qtyBaseKg: kg,
          unitCostPaisa: Number(product.defaultRatePaisa),
          type: "OPENING",
          referenceType: "OPENING",
          referenceId: openingRef,
          createdById: req.authUser.id,
          moveDate: new Date(data.date),
        });
        productIds.push(it.productId);
      }
    });
    await audit({ orgId, actorId: req.authUser.id, action: "STOCK_OPENING", entityType: "STOCK", entityId: openingRef });
    realtime.emitStockUpdated({ orgId, productIds, reason: "OPENING" });
    return res.status(201).json({ ok: true, openingRef, count: productIds.length });
  })
);

inventoryRouter.post(
  "/stock/adjust",
  requirePermission(canAdjustStock, "Owner only"),
  asyncHandler(async (req, res) => {
    const data = readInput(stockAdjustmentInput, { ...(req.body ?? {}), kind: "adjust" });
    const orgId = req.authUser.orgId;
    await assertDateUnlocked(orgId, data.date);
    const policy = await getNegativePolicy(orgId);

    const out = await withTransaction(async (tx) => {
      const product = await queryOne<any>(`SELECT * FROM "Product" WHERE "id" = $1 AND "organizationId" = $2`, [data.productId, orgId], tx);
      if (!product) throw notFound("Product not found");
      const bal = await queryOne<{ qtyBaseKg: number; valuePaisa: number }>(
        `SELECT "qtyBaseKg","valuePaisa" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2`,
        [orgId, data.productId],
        tx
      );
      const avail = bal ? Number(bal.qtyBaseKg) : 0;
      const avg = bal && avail > 0 ? Math.round(Number(bal.valuePaisa) / avail) : Number(product.defaultRatePaisa);
      let signed = data.direction === "out" ? -Math.abs(data.qty) : Math.abs(data.qty);
      if (data.adjustKind === "OTHER_IN") signed = Math.abs(data.qty);
      else if (data.adjustKind === "DAMAGE" || data.adjustKind === "WASTAGE" || data.adjustKind === "OTHER_OUT") signed = -Math.abs(data.qty);
      if (signed < 0 && avail + signed < 0 && policy === "BLOCK") throw new Error(`Insufficient stock (have ${avail} kg)`);

      await writeMovement(tx, {
        orgId,
        productId: data.productId,
        qtyBaseKg: signed,
        unitCostPaisa: avg,
        type: data.adjustKind,
        referenceType: data.adjustKind,
        referenceId: data.reason,
        createdById: req.authUser.id,
        moveDate: new Date(data.date),
        allowNegative: policy !== "BLOCK",
      });
      return { ok: true, signedQty: signed, availAfter: Math.round((avail + signed) * 1000) / 1000 };
    });

    await audit({ orgId, actorId: req.authUser.id, action: `STOCK_${data.adjustKind}`, entityType: "PRODUCT", entityId: data.productId, reason: data.reason });
    realtime.emitStockUpdated({ orgId, productIds: [data.productId], reason: data.adjustKind });
    return res.json(out);
  })
);

inventoryRouter.get(
  "/stocktakes",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 100, 500);
    const conds = [`"organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];
    if (q.status && q.status !== "ALL") { params.push(q.status); conds.push(`"status" = $${params.length}`); }
    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`"takeDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`"takeDate" <= $${params.length}::date`); }
    if (q.search?.trim()) { params.push(`%${q.search.trim()}%`); conds.push(`COALESCE("reason",'') ILIKE $${params.length}`); }
    const countParams = [...params];
    params.push(limit, offset);

    const [takes, countRow, pendingRow] = await Promise.all([
      query<any>(
        `SELECT * FROM "StockTake" WHERE ${conds.join(" AND ")} ORDER BY "takeDate" DESC, "createdAt" DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM "StockTake" WHERE ${conds.join(" AND ")}`, countParams),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "StockTake" WHERE "organizationId" = $1 AND "status" = 'PENDING'`, [req.authUser.orgId]),
    ]);
    const ids = takes.map((t) => t.id);
    const items = ids.length
      ? await query<any>(
          `SELECT sti.*, p."nameEn", p."code" FROM "StockTakeItem" sti JOIN "Product" p ON p."id" = sti."productId" WHERE sti."stockTakeId" = ANY($1::text[])`,
          [ids]
        )
      : [];
    const map = new Map<string, any[]>();
    for (const it of items) {
      const list = map.get(it.stockTakeId) ?? [];
      list.push({ ...it, product: { id: it.productId, nameEn: it.nameEn, code: it.code } });
      map.set(it.stockTakeId, list);
    }
    return res.json({
      stockTakes: takes.map((t) => serialize({ ...t, items: map.get(t.id) ?? [] })),
      pagination: buildPagination(Number(countRow?.total ?? takes.length), page, limit),
      summary: { pendingCount: Number(pendingRow?.cnt ?? 0) },
    });
  })
);

inventoryRouter.get(
  "/stocktakes/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const take = await queryOne<any>(
      `SELECT * FROM "StockTake" WHERE "id" = $1 AND "organizationId" = $2`,
      [String(req.params.id), orgId]
    );
    if (!take) throw notFound("Stock take not found");
    const items = await query<any>(
      `SELECT sti.*, p."nameEn", p."code"
       FROM "StockTakeItem" sti JOIN "Product" p ON p."id" = sti."productId"
       WHERE sti."stockTakeId" = $1
       ORDER BY p."nameEn" ASC`,
      [take.id]
    );
    return res.json({
      stockTake: serialize({
        ...take,
        items: items.map((it) => ({
          ...it,
          product: { id: it.productId, nameEn: it.nameEn, code: it.code },
        })),
      }),
    });
  })
);

inventoryRouter.post(
  "/stocktakes",
  requirePermission(canMutate),
  asyncHandler(async (req, res) => {
    const data = readInput(stockTakeSchema, req.body);
    const orgId = req.authUser.orgId;
    businessDate(data.takeDate);
    const createdAlerts: Array<{ id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string }> = [];

    const take = await withTransaction(async (tx) => {
      await requireOrgProducts(tx, orgId, data.items.map((i) => i.productId));
      const takeId = newId();
      const created = await queryOne<any>(
        `INSERT INTO "StockTake" ("id","organizationId","takeDate","status","reason","createdById")
         VALUES ($1,$2,$3::date,'PENDING',$4,$5) RETURNING *`,
        [takeId, orgId, data.takeDate, data.reason ?? null, req.authUser.id],
        tx
      );
      for (const it of data.items) {
        const bal = await queryOne<{ qtyBaseKg: number; valuePaisa: number }>(
          `SELECT "qtyBaseKg","valuePaisa" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2`,
          [orgId, it.productId],
          tx
        );
        const expected = bal ? Number(bal.qtyBaseKg) : 0;
        const avg = bal && expected > 0 ? Math.round(Number(bal.valuePaisa) / expected) : 0;
        const variance = Math.round((it.physicalKg - expected) * 1000) / 1000;
        const pct = expected > 0 ? Math.round((variance / expected) * 100 * 1000) / 1000 : 0;
        await query(
          `INSERT INTO "StockTakeItem" ("id","stockTakeId","productId","expectedKg","physicalKg","varianceKg","variancePct","unitCostPaisa","variancePaisa")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [newId(), takeId, it.productId, expected, it.physicalKg, variance, pct, avg, Math.round(variance * avg)],
          tx
        );
        if (Math.abs(pct) > 2) {
          const alert = await queryOne<any>(
            `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId")
             VALUES ($1,$2,'STOCK_VARIANCE',$3::"AlertSeverity",'Stock variance over tolerance',$4,'STOCKTAKE',$5) RETURNING *`,
            [newId(), orgId, Math.abs(pct) > 5 ? "CRITICAL" : "WARNING", `Variance ${variance} kg (${pct}%) on stock count.`, takeId],
            tx
          );
          if (alert) createdAlerts.push(alert);
        }
      }
      return created;
    });

    await notifyOwner(orgId, "Stock take pending approval", `Stock count submitted for ${data.takeDate}`);
    realtime.emitApprovalPending({ orgId, kind: "STOCKTAKE", entityId: take.id, status: "PENDING", actorName: req.authUser.name });
    for (const a of createdAlerts) realtime.emitAlertCreated({ orgId, alertId: a.id, type: a.type, severity: a.severity, title: a.title, message: a.message });
    return res.status(201).json({ ok: true, stockTake: serialize(take) });
  })
);

inventoryRouter.post(
  "/stocktakes/:id/approve",
  requirePermission(canApproveStockTake, "Owner only"),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const { updated, productIds } = await withTransaction(async (tx) => {
      const take = await queryOne<any>(`SELECT * FROM "StockTake" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), orgId], tx);
      if (!take) throw notFound("Stock take not found");
      if (take.status !== "PENDING") throw new Error("Already processed");
      await assertDateUnlocked(orgId, String(take.takeDate).slice(0, 10));
      const items = await query<any>(`SELECT * FROM "StockTakeItem" WHERE "stockTakeId" = $1`, [take.id], tx);
      const pids: string[] = [];
      for (const it of items) {
        if (Number(it.varianceKg) === 0) continue;
        await writeMovement(tx, {
          orgId,
          productId: it.productId,
          qtyBaseKg: Number(it.varianceKg),
          unitCostPaisa: Number(it.unitCostPaisa),
          type: "STOCK_ADJUSTMENT",
          referenceType: "STOCKTAKE",
          referenceId: take.id,
          createdById: req.authUser.id,
          moveDate: new Date(take.takeDate),
        });
        pids.push(it.productId);
      }
      const next = await queryOne<any>(
        `UPDATE "StockTake" SET "status" = 'APPROVED', "approvedById" = $1 WHERE "id" = $2 RETURNING *`,
        [req.authUser.id, take.id],
        tx
      );
      return { updated: next, productIds: pids };
    });
    await audit({ orgId, actorId: req.authUser.id, action: "STOCKTAKE_APPROVE", entityType: "STOCKTAKE", entityId: updated.id });
    realtime.emitApprovalDecided({ orgId, kind: "STOCKTAKE", entityId: updated.id, status: "APPROVED", actorName: req.authUser.name });
    if (productIds.length) realtime.emitStockUpdated({ orgId, productIds, reason: "STOCKTAKE_APPROVE" });
    return res.json({ ok: true, stockTake: serialize(updated) });
  })
);

inventoryRouter.delete(
  "/stocktakes/:id",
  requirePermissionKey(PERMISSION_KEYS.STOCKTAKE_DELETE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const existing = await queryOne<any>(`SELECT * FROM "StockTake" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Stock take not found");
    if (existing.status === "APPROVED") {
      throw new Error("Cannot delete an approved stock take because inventory adjustments have already been posted");
    }
    await query(`DELETE FROM "StockTake" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    await audit({ orgId, actorId: req.authUser.id, action: "STOCKTAKE_DELETE", entityType: "STOCKTAKE", entityId: id, oldJson: serialize(existing) });
    realtime.emitDashboardUpdated({ orgId, entityType: "STOCKTAKE", entityId: id, action: "deleted" });
    return res.json({ ok: true, id });
  })
);
