import { Router } from "express";
import { randomUUID } from "crypto";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { productionInput, readInput } from "../../domain/api-input";
import { getDateFilter } from "../../domain/date-filter";
import { calcProduction } from "../../domain/finance";
import { canCreateProduction } from "../../domain/permissions";
import { audit } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { assertDateUnlocked, businessDate, nonnegativePaisa, requireOrgProducts } from "../../lib/guards";
import { writeMovement } from "../../lib/inventory";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

export const productionRouter = Router();

productionRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const conds = [`"organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];
    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`"batchDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`"batchDate" <= $${params.length}::date`); }
    params.push(Math.min(Number(q.limit) || 100, 500));

    const batches = await query<any>(
      `SELECT * FROM "ProductionBatch" WHERE ${conds.join(" AND ")} ORDER BY "batchDate" DESC, "createdAt" DESC LIMIT $${params.length}`,
      params
    );
    const ids = batches.map((b) => b.id);
    const outputs = ids.length
      ? await query<any>(
          `SELECT po.*, pr."nameEn", pr."code", pr."type"
           FROM "ProductionOutput" po JOIN "Product" pr ON pr."id" = po."productId"
           WHERE po."batchId" = ANY($1::text[])`,
          [ids]
        )
      : [];
    const outMap = new Map<string, any[]>();
    for (const o of outputs) {
      const list = outMap.get(o.batchId) ?? [];
      list.push({
        ...o,
        allocatedCostPaisa: Number(o.totalCostPaisa ?? 0),
        product: { id: o.productId, nameEn: o.nameEn, code: o.code, type: o.type },
      });
      outMap.set(o.batchId, list);
    }

    return res.json({
      batches: batches.map((b) => serialize({ ...b, outputs: outMap.get(b.id) ?? [] })),
    });
  })
);

productionRouter.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const batch = await queryOne<any>(
      `SELECT * FROM "ProductionBatch" WHERE "id" = $1 AND "organizationId" = $2`,
      [String(req.params.id), req.authUser.orgId]
    );
    if (!batch) throw notFound("Production batch not found");
    const outputs = await query<any>(
      `SELECT po.*, pr."nameEn", pr."code", pr."type"
       FROM "ProductionOutput" po JOIN "Product" pr ON pr."id" = po."productId"
       WHERE po."batchId" = $1`,
      [batch.id]
    );
    return res.json({
      batch: serialize({
        ...batch,
        outputs: outputs.map((o) => ({
          ...o,
          allocatedCostPaisa: Number(o.totalCostPaisa ?? 0),
          product: { id: o.productId, nameEn: o.nameEn, code: o.code, type: o.type },
        })),
      }),
    });
  })
);

productionRouter.post(
  "/",
  requirePermission(canCreateProduction),
  asyncHandler(async (req, res) => {
    const data = readInput(productionInput, req.body);
    const orgId = req.authUser.orgId;
    const userId = req.authUser.id;
    businessDate(data.batchDate);
    await assertDateUnlocked(orgId, data.batchDate);
    nonnegativePaisa(data.directCost ?? 0, "Direct cost");

    let extractionAlert: { id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string } | null = null;

    const batch = await withTransaction(async (tx) => {
      await requireOrgProducts(tx, orgId, [data.wheatProductId, ...data.outputs.map((o) => o.productId)]);
      const { totalOutput, wastage, extractionPct } = calcProduction({ wheatKg: data.wheatKg, outputsKg: data.outputs.map((o) => o.qtyKg) });
      if (totalOutput > data.wheatKg) throw new Error("Output cannot exceed wheat input");

      const wBal = await queryOne<{ qtyBaseKg: number; valuePaisa: number }>(
        `SELECT "qtyBaseKg","valuePaisa" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2`,
        [orgId, data.wheatProductId],
        tx
      );
      const wAvail = wBal ? Number(wBal.qtyBaseKg) : 0;
      if (data.wheatKg > wAvail) throw new Error(`Insufficient wheat stock (have ${wAvail} kg)`);

      const wheatAvg = wAvail > 0 ? Math.round(Number(wBal!.valuePaisa) / wAvail) : 0;
      const wheatCost = Math.round(data.wheatKg * wheatAvg);
      const direct = Math.round((data.directCost ?? 0) * 100);
      const totalCost = wheatCost + direct;

      const outIds = data.outputs.map((o) => o.productId);
      const prods = await query<{ id: string; defaultRatePaisa: number }>(
        `SELECT "id","defaultRatePaisa" FROM "Product" WHERE "id" = ANY($1::text[])`,
        [outIds],
        tx
      );
      const rateById = new Map(prods.map((p) => [p.id, Number(p.defaultRatePaisa)]));
      const weights = data.outputs.map((o) => o.qtyKg * (rateById.get(o.productId) || 1));
      const wSum = weights.reduce((a, b) => a + b, 0) || 1;

      const cntRow = await queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "ProductionBatch" WHERE "organizationId" = $1`, [orgId], tx);
      const batchNo = `BATCH-${new Date(data.batchDate).getFullYear()}-${String(Number(cntRow?.cnt ?? 0) + 1).padStart(5, "0")}`;

      const batchId = newId();
      const created = await queryOne<any>(
        `INSERT INTO "ProductionBatch"
          ("id","organizationId","batchNo","batchDate","shift","wheatKg","wheatCostPaisa","directCostPaisa","totalOutputKg","wastageKg","extractionPct","notes","createdById","idempotencyKey")
         VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [batchId, orgId, batchNo, data.batchDate, data.shift ?? null, data.wheatKg, wheatCost, direct, totalOutput, wastage, extractionPct, data.notes ?? null, userId, data.idempotencyKey || randomUUID()],
        tx
      );

      await writeMovement(tx, {
        orgId,
        productId: data.wheatProductId,
        qtyBaseKg: -data.wheatKg,
        unitCostPaisa: wheatAvg,
        type: "PRODUCTION_CONSUMPTION",
        referenceType: "PRODUCTION",
        referenceId: batchId,
        createdById: userId,
        moveDate: new Date(data.batchDate),
      });

      const createdOutputs = [];
      for (let i = 0; i < data.outputs.length; i++) {
        const o = data.outputs[i];
        const tCost = Math.round(totalCost * (weights[i] / wSum));
        const uCost = o.qtyKg > 0 ? Math.round(tCost / o.qtyKg) : 0;
        const outRow = await queryOne<any>(
          `INSERT INTO "ProductionOutput" ("id","batchId","productId","qtyKg","unitCostPaisa","totalCostPaisa")
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
          [newId(), batchId, o.productId, o.qtyKg, uCost, tCost],
          tx
        );
        createdOutputs.push(outRow);
        await writeMovement(tx, {
          orgId,
          productId: o.productId,
          qtyBaseKg: o.qtyKg,
          unitCostPaisa: uCost,
          type: "PRODUCTION_OUTPUT",
          referenceType: "PRODUCTION",
          referenceId: batchId,
          createdById: userId,
          moveDate: new Date(data.batchDate),
        });
      }

      const settings = await query<{ key: string; value: string }>(`SELECT "key","value" FROM "AppSetting" WHERE "organizationId" = $1`, [orgId], tx);
      const getSetting = (k: string, fb: string) => settings.find((s) => s.key === k)?.value ?? fb;
      const min = parseFloat(getSetting("EXTRACTION_MIN", "68"));
      const max = parseFloat(getSetting("EXTRACTION_MAX", "78"));
      if (Number(extractionPct) < min || Number(extractionPct) > max) {
        extractionAlert = await queryOne<any>(
          `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId")
           VALUES ($1,$2,'EXTRACTION_OUT_OF_RANGE','WARNING','Extraction outside benchmark',$3,'PRODUCTION',$4)
           RETURNING *`,
          [newId(), orgId, `Extraction ${extractionPct}% outside configured range ${min}–${max}%.`, batchId],
          tx
        );
      }
      return { ...created, outputs: createdOutputs };
    });

    await audit({ orgId, actorId: userId, action: "PRODUCTION_CREATE", entityType: "PRODUCTION", entityId: batch.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "PRODUCTION", entityId: batch.id, action: "created" });
    realtime.emitStockUpdated({ orgId, productIds: [data.wheatProductId, ...data.outputs.map((o) => o.productId)], reason: "PRODUCTION" });
    if (extractionAlert) {
      const a = extractionAlert as { id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string };
      realtime.emitAlertCreated({ orgId, alertId: a.id, type: a.type, severity: a.severity, title: a.title, message: a.message });
    }
    return res.status(201).json({ ok: true, batch: serialize(batch) });
  })
);
