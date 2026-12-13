import { Router } from "express";
import { randomUUID } from "crypto";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { productionInput, readInput } from "../../domain/api-input";
import { getDateFilter } from "../../domain/date-filter";
import { calcProduction } from "../../domain/finance";
import { canCreateProduction, PERMISSION_KEYS } from "../../domain/permissions";
import { audit } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { assertDateUnlocked, businessDate, nonnegativePaisa, requireOrgProducts } from "../../lib/guards";
import { computeIssueCost, writeMovement } from "../../lib/inventory";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

export const productionRouter = Router();

productionRouter.get(
  "/",
  requirePermissionKey([PERMISSION_KEYS.PRODUCTION_VIEW, PERMISSION_KEYS.PRODUCTION_CREATE]),
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 100, 500);
    const conds = [`"organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];
    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`"batchDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`"batchDate" <= $${params.length}::date`); }
    if (q.shift && q.shift !== "ALL") { params.push(q.shift); conds.push(`LOWER(COALESCE("shift",'')) = LOWER($${params.length})`); }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`("batchNo" ILIKE ${s} OR COALESCE("shift",'') ILIKE ${s} OR COALESCE("notes",'') ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const extSettings = await query<{ key: string; value: string }>(
      `SELECT "key","value" FROM "AppSetting" WHERE "organizationId" = $1 AND "key" IN ('EXTRACTION_MIN', 'EXTRACTION_MAX')`,
      [req.authUser.orgId]
    );
    const minYield = parseFloat(extSettings.find((s) => s.key === "EXTRACTION_MIN")?.value ?? "68") || 68;
    const maxYield = parseFloat(extSettings.find((s) => s.key === "EXTRACTION_MAX")?.value ?? "78") || 78;
    const summaryParams = [...countParams, minYield, maxYield];
    const minIdx = summaryParams.length - 1;
    const maxIdx = summaryParams.length;

    const [batches, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT * FROM "ProductionBatch" WHERE ${conds.join(" AND ")} ORDER BY "batchDate" DESC, "createdAt" DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM "ProductionBatch" WHERE ${conds.join(" AND ")}`, countParams),
      queryOne<{ totalWheatKg: number; totalOutputKg: number; totalWastageKg: number; avgExtractionPct: number; anomalyCount: number; batchCount: number }>(
        `SELECT COALESCE(SUM("wheatKg"), 0) AS "totalWheatKg",
                COALESCE(SUM("totalOutputKg"), 0) AS "totalOutputKg",
                COALESCE(SUM("wastageKg"), 0) AS "totalWastageKg",
                COALESCE(AVG("extractionPct"), 0) AS "avgExtractionPct",
                COUNT(*) FILTER (WHERE "extractionPct" < $${minIdx} OR "extractionPct" > $${maxIdx})::int AS "anomalyCount",
                COUNT(*)::int AS "batchCount"
         FROM "ProductionBatch" WHERE ${conds.join(" AND ")}`,
        summaryParams
      ),
    ]);
    const ids = batches.map((b) => b.id);
    const [outputs, consumedRows] = ids.length
      ? await Promise.all([
          query<any>(
            `SELECT po.*, pr."nameEn", pr."code", pr."type"
             FROM "ProductionOutput" po JOIN "Product" pr ON pr."id" = po."productId"
             WHERE po."batchId" = ANY($1::text[])`,
            [ids]
          ),
          query<{ referenceId: string; productId: string }>(
            `SELECT DISTINCT ON ("referenceId") "referenceId", "productId"
             FROM "InventoryMovement"
             WHERE "organizationId" = $1 AND "referenceType" = 'PRODUCTION' AND "type" = 'PRODUCTION_CONSUMPTION'
               AND "referenceId" = ANY($2::text[])
             ORDER BY "referenceId", "createdAt" DESC`,
            [req.authUser.orgId, ids]
          ),
        ])
      : [[], []];
    const wheatIdByBatch = new Map(consumedRows.map((r) => [r.referenceId, r.productId]));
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
      batches: batches.map((b) => serialize({ ...b, wheatProductId: wheatIdByBatch.get(b.id) ?? null, outputs: outMap.get(b.id) ?? [] })),
      pagination: buildPagination(Number(countRow?.total ?? batches.length), page, limit),
      summary: {
        totalWheatKg: Number(summaryRow?.totalWheatKg ?? 0),
        totalOutputKg: Number(summaryRow?.totalOutputKg ?? 0),
        totalWastageKg: Number(summaryRow?.totalWastageKg ?? 0),
        avgExtractionPct: Number(summaryRow?.avgExtractionPct ?? 0),
        anomalyCount: Number(summaryRow?.anomalyCount ?? 0),
        batchCount: Number(summaryRow?.batchCount ?? 0),
      },
    });
  })
);

productionRouter.get(
  "/:id",
  requirePermissionKey([PERMISSION_KEYS.PRODUCTION_VIEW, PERMISSION_KEYS.PRODUCTION_CREATE]),
  asyncHandler(async (req, res) => {
    const key = decodeURIComponent(String(req.params.id));
    const batch = await queryOne<any>(
      `SELECT * FROM "ProductionBatch" WHERE ("id" = $1 OR LOWER("batchNo") = LOWER($1)) AND "organizationId" = $2`,
      [key, req.authUser.orgId]
    );
    if (!batch) throw notFound("Production batch not found");
    const [outputs, consumed] = await Promise.all([
      query<any>(
        `SELECT po.*, pr."nameEn", pr."code", pr."type"
         FROM "ProductionOutput" po JOIN "Product" pr ON pr."id" = po."productId"
         WHERE po."batchId" = $1`,
        [batch.id]
      ),
      queryOne<{ productId: string }>(
        `SELECT "productId" FROM "InventoryMovement"
         WHERE "organizationId" = $1 AND "referenceType" = 'PRODUCTION' AND "referenceId" = $2 AND "type" = 'PRODUCTION_CONSUMPTION'
         ORDER BY "createdAt" DESC LIMIT 1`,
        [req.authUser.orgId, batch.id]
      ),
    ]);
    return res.json({
      batch: serialize({
        ...batch,
        wheatProductId: consumed?.productId ?? null,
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
      await assertDateUnlocked(orgId, data.batchDate, true, tx);
      // Serialize concurrent batchNo generation per org within the transaction
      await query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`prod-batch-${orgId}`], tx);
      await requireOrgProducts(tx, orgId, [data.wheatProductId, ...data.outputs.map((o) => o.productId)]);

      const outIds = data.outputs.map((o) => o.productId);
      const prods = await query<{ id: string; defaultRatePaisa: number; type: string }>(
        `SELECT "id","defaultRatePaisa","type" FROM "Product" WHERE "id" = ANY($1::text[])`,
        [outIds],
        tx
      );
      const rateById = new Map(prods.map((p) => [p.id, Number(p.defaultRatePaisa)]));
      const typeById = new Map(prods.map((p) => [p.id, p.type]));
      const hasFinishedGood = data.outputs.some((o) => typeById.get(o.productId) === "FINISHED_GOOD");
      const finishedGoodKg = data.outputs
        .filter((o) => typeById.get(o.productId) === "FINISHED_GOOD")
        .reduce((sum, o) => sum + o.qtyKg, 0);

      const { totalOutput, wastage, extractionPct } = calcProduction({
        wheatKg: data.wheatKg,
        outputsKg: data.outputs.map((o) => o.qtyKg),
        saleableKg: hasFinishedGood ? finishedGoodKg : undefined,
      });
      if (totalOutput > data.wheatKg) throw new Error("Output cannot exceed wheat input");

      const wBal = await queryOne<{ qtyBaseKg: number; valuePaisa: number }>(
        `SELECT "qtyBaseKg","valuePaisa" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2 FOR UPDATE`,
        [orgId, data.wheatProductId],
        tx
      );
      const wAvail = wBal ? Number(wBal.qtyBaseKg) : 0;
      if (data.wheatKg > wAvail + 1e-9) throw new Error(`Insufficient wheat stock (have ${wAvail} kg)`);

      const { unitCostPaisa: wheatAvg, totalCostPaisa: wheatCost } = computeIssueCost(
        wAvail,
        Number(wBal?.valuePaisa ?? 0),
        data.wheatKg
      );
      const direct = Math.round((data.directCost ?? 0) * 100);
      const totalCost = wheatCost + direct;

      const weights = data.outputs.map((o) => o.qtyKg * (rateById.get(o.productId) || 1));
      const wSum = weights.reduce((a, b) => a + b, 0) || 1;

      const batchYear = businessDate(data.batchDate).getUTCFullYear();
      const maxBatchRow = await queryOne<{ maxNum: number }>(
        `SELECT COALESCE(MAX(NULLIF(regexp_replace("batchNo", '^BATCH-[0-9]{4}-', ''), '')::int), 0) AS "maxNum"
         FROM "ProductionBatch"
         WHERE "organizationId" = $1 AND "batchNo" ~ $2`,
        [orgId, `^BATCH-${batchYear}-[0-9]+$`],
        tx
      );
      const batchNo = `BATCH-${batchYear}-${String(Number(maxBatchRow?.maxNum ?? 0) + 1).padStart(5, "0")}`;

      const batchId = newId();
      const created = await queryOne<any>(
        `INSERT INTO "ProductionBatch"
          ("id","organizationId","batchNo","batchDate","shift","wheatKg","wheatCostPaisa","directCostPaisa","totalOutputKg","wastageKg","extractionPct","notes","createdById","idempotencyKey")
         VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [batchId, orgId, batchNo, data.batchDate, data.shift ?? null, data.wheatKg, wheatCost, direct, totalOutput, wastage, extractionPct, data.notes ?? null, userId, data.idempotencyKey || randomUUID()],
        tx
      );

      const batchMoveDate = businessDate(data.batchDate);
      await writeMovement(tx, {
        orgId,
        productId: data.wheatProductId,
        qtyBaseKg: -data.wheatKg,
        unitCostPaisa: wheatAvg,
        totalCostPaisa: -wheatCost,
        type: "PRODUCTION_CONSUMPTION",
        referenceType: "PRODUCTION",
        referenceId: batchId,
        createdById: userId,
        moveDate: batchMoveDate,
      });

      const createdOutputs = [];
      let allocatedCost = 0;
      for (let i = 0; i < data.outputs.length; i++) {
        const o = data.outputs[i];
        const tCost =
          i === data.outputs.length - 1
            ? Math.max(0, totalCost - allocatedCost)
            : Math.round(totalCost * (weights[i] / wSum));
        allocatedCost += tCost;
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
          totalCostPaisa: tCost,
          type: "PRODUCTION_OUTPUT",
          referenceType: "PRODUCTION",
          referenceId: batchId,
          createdById: userId,
          moveDate: batchMoveDate,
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

productionRouter.patch(
  "/:id",
  requirePermissionKey(PERMISSION_KEYS.PRODUCTION_EDIT),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const data = readInput(productionInput, req.body);
    const orgId = req.authUser.orgId;
    const userId = req.authUser.id;
    businessDate(data.batchDate);
    await assertDateUnlocked(orgId, data.batchDate);
    nonnegativePaisa(data.directCost ?? 0, "Direct cost");

    let extractionAlert: { id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string } | null = null;

    const { updatedBatch, affectedProductIds } = await withTransaction(async (tx) => {
      await assertDateUnlocked(orgId, data.batchDate, true, tx);
      const existing = await queryOne<any>(
        `SELECT * FROM "ProductionBatch" WHERE ("id" = $1 OR LOWER("batchNo") = LOWER($1)) AND "organizationId" = $2 FOR UPDATE`,
        [id, orgId],
        tx
      );
      if (!existing) throw notFound("Production batch not found");
      await assertDateUnlocked(orgId, String(existing.batchDate).slice(0, 10), true, tx);

      await requireOrgProducts(tx, orgId, [data.wheatProductId, ...data.outputs.map((o) => o.productId)]);

      const oldOutputs = await query<any>(`SELECT * FROM "ProductionOutput" WHERE "batchId" = $1`, [existing.id], tx);
      const lastConsumed = await queryOne<any>(
        `SELECT "productId", "qtyBaseKg", "unitCostPaisa", "totalCostPaisa"
         FROM "InventoryMovement"
         WHERE "organizationId" = $1 AND "referenceType" = 'PRODUCTION' AND "referenceId" = $2 AND "type" = 'PRODUCTION_CONSUMPTION'
         ORDER BY "createdAt" DESC LIMIT 1`,
        [orgId, existing.id],
        tx
      );

      // Compute new output metrics first
      const outIds = data.outputs.map((o) => o.productId);
      const prods = await query<{ id: string; defaultRatePaisa: number; type: string }>(
        `SELECT "id","defaultRatePaisa","type" FROM "Product" WHERE "id" = ANY($1::text[])`,
        [outIds],
        tx
      );
      const rateById = new Map(prods.map((p) => [p.id, Number(p.defaultRatePaisa)]));
      const typeById = new Map(prods.map((p) => [p.id, p.type]));
      const hasFinishedGood = data.outputs.some((o) => typeById.get(o.productId) === "FINISHED_GOOD");
      const finishedGoodKg = data.outputs
        .filter((o) => typeById.get(o.productId) === "FINISHED_GOOD")
        .reduce((sum, o) => sum + o.qtyKg, 0);

      const { totalOutput, wastage, extractionPct } = calcProduction({
        wheatKg: data.wheatKg,
        outputsKg: data.outputs.map((o) => o.qtyKg),
        saleableKg: hasFinishedGood ? finishedGoodKg : undefined,
      });
      if (totalOutput > data.wheatKg) throw new Error("Output cannot exceed wheat input");

      // Validate net output stock will remain >= 0 for every affected product
      const newQtyByProd = new Map<string, number>();
      for (const o of data.outputs) {
        newQtyByProd.set(o.productId, (newQtyByProd.get(o.productId) ?? 0) + o.qtyKg);
      }
      const oldQtyByProd = new Map<string, number>();
      for (const o of oldOutputs) {
        oldQtyByProd.set(o.productId, (oldQtyByProd.get(o.productId) ?? 0) + Number(o.qtyKg));
      }
      for (const [pid, oldQty] of oldQtyByProd.entries()) {
        const nextQty = newQtyByProd.get(pid) ?? 0;
        if (nextQty < oldQty) {
          const bal = await queryOne<{ qtyBaseKg: number }>(
            `SELECT "qtyBaseKg" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2`,
            [orgId, pid],
            tx
          );
          const avail = bal ? Number(bal.qtyBaseKg) : 0;
          if (avail - oldQty + nextQty < -1e-9) {
            throw new Error("Cannot reduce output below already-sold stock quantity");
          }
        }
      }

      const pids: string[] = [data.wheatProductId, ...outIds];
      const oldBatchMoveDate = businessDate(String(existing.batchDate).slice(0, 10));
      const newBatchMoveDate = businessDate(data.batchDate);

      // 1. Reverse old production outputs (net stock >= 0 already verified above; allowNegative avoids transient false block when partial sales occurred)
      for (const out of oldOutputs) {
        pids.push(out.productId);
        await writeMovement(tx, {
          orgId,
          productId: out.productId,
          qtyBaseKg: -Number(out.qtyKg),
          unitCostPaisa: Number(out.unitCostPaisa ?? 0),
          totalCostPaisa: -Number(out.totalCostPaisa ?? 0),
          type: "REVERSAL",
          referenceType: "PRODUCTION_EDIT",
          referenceId: existing.id,
          createdById: userId,
          moveDate: oldBatchMoveDate,
          allowNegative: true,
        });
      }

      // 2. Restore previously consumed raw wheat using exact recorded cost
      const prevWheatKg = Number(existing.wheatKg);
      if (lastConsumed && prevWheatKg > 0) {
        pids.push(lastConsumed.productId);
        await writeMovement(tx, {
          orgId,
          productId: lastConsumed.productId,
          qtyBaseKg: prevWheatKg,
          unitCostPaisa: Number(lastConsumed.unitCostPaisa ?? 0),
          totalCostPaisa: Math.abs(Number(lastConsumed.totalCostPaisa ?? existing.wheatCostPaisa ?? 0)),
          type: "REVERSAL",
          referenceType: "PRODUCTION_EDIT",
          referenceId: existing.id,
          createdById: userId,
          moveDate: oldBatchMoveDate,
        });
      }

      // 3. Re-consume updated wheat quantity at exact current WAC
      const wBal = await queryOne<{ qtyBaseKg: number; valuePaisa: number }>(
        `SELECT "qtyBaseKg","valuePaisa" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2 FOR UPDATE`,
        [orgId, data.wheatProductId],
        tx
      );
      const wAvail = wBal ? Number(wBal.qtyBaseKg) : 0;
      if (data.wheatKg > wAvail + 1e-9) throw new Error(`Insufficient wheat stock (have ${wAvail} kg)`);

      const { unitCostPaisa: wheatAvg, totalCostPaisa: wheatCost } = computeIssueCost(
        wAvail,
        Number(wBal?.valuePaisa ?? 0),
        data.wheatKg
      );
      const direct = Math.round((data.directCost ?? 0) * 100);
      const totalCost = wheatCost + direct;

      await writeMovement(tx, {
        orgId,
        productId: data.wheatProductId,
        qtyBaseKg: -data.wheatKg,
        unitCostPaisa: wheatAvg,
        totalCostPaisa: -wheatCost,
        type: "PRODUCTION_CONSUMPTION",
        referenceType: "PRODUCTION",
        referenceId: existing.id,
        createdById: userId,
        moveDate: newBatchMoveDate,
      });

      // 4. Replace outputs & allocate exact manufacturing cost (zero paisa drift)
      await query(`DELETE FROM "ProductionOutput" WHERE "batchId" = $1`, [existing.id], tx);
      const weights = data.outputs.map((o) => o.qtyKg * (rateById.get(o.productId) || 1));
      const wSum = weights.reduce((a, b) => a + b, 0) || 1;
      const nextOutputs = [];
      let allocatedCost = 0;
      for (let i = 0; i < data.outputs.length; i++) {
        const o = data.outputs[i];
        const tCost =
          i === data.outputs.length - 1
            ? Math.max(0, totalCost - allocatedCost)
            : Math.round(totalCost * (weights[i] / wSum));
        allocatedCost += tCost;
        const uCost = o.qtyKg > 0 ? Math.round(tCost / o.qtyKg) : 0;
        const outRow = await queryOne<any>(
          `INSERT INTO "ProductionOutput" ("id","batchId","productId","qtyKg","unitCostPaisa","totalCostPaisa")
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
          [newId(), existing.id, o.productId, o.qtyKg, uCost, tCost],
          tx
        );
        nextOutputs.push(outRow);
        await writeMovement(tx, {
          orgId,
          productId: o.productId,
          qtyBaseKg: o.qtyKg,
          unitCostPaisa: uCost,
          totalCostPaisa: tCost,
          type: "PRODUCTION_OUTPUT",
          referenceType: "PRODUCTION",
          referenceId: existing.id,
          createdById: userId,
          moveDate: newBatchMoveDate,
        });
      }

      // Final safety check: no affected product may end with negative stock
      const negAfter = await query<{ productId: string }>(
        `SELECT "productId" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = ANY($2::text[]) AND "qtyBaseKg" < -0.0001`,
        [orgId, [...new Set(pids)]],
        tx
      );
      if (negAfter.length > 0) {
        throw new Error("Cannot edit batch: resulting stock balance would become negative");
      }

      const saved = await queryOne<any>(
        `UPDATE "ProductionBatch"
         SET "batchDate" = $1::date, "shift" = $2, "wheatKg" = $3, "wheatCostPaisa" = $4,
             "directCostPaisa" = $5, "totalOutputKg" = $6, "wastageKg" = $7, "extractionPct" = $8,
             "notes" = $9, "updatedAt" = CURRENT_TIMESTAMP
         WHERE "id" = $10 AND "organizationId" = $11
         RETURNING *`,
        [data.batchDate, data.shift ?? null, data.wheatKg, wheatCost, direct, totalOutput, wastage, extractionPct, data.notes ?? null, existing.id, orgId],
        tx
      );

      // Refresh extraction yield alert
      const settings = await query<{ key: string; value: string }>(`SELECT "key","value" FROM "AppSetting" WHERE "organizationId" = $1`, [orgId], tx);
      const getSetting = (k: string, fb: string) => settings.find((s) => s.key === k)?.value ?? fb;
      const min = parseFloat(getSetting("EXTRACTION_MIN", "68"));
      const max = parseFloat(getSetting("EXTRACTION_MAX", "78"));
      await query(
        `UPDATE "Alert" SET "status" = 'RESOLVED', "resolution" = 'Batch edited'
         WHERE "organizationId" = $1 AND "entityType" = 'PRODUCTION' AND "entityId" = $2 AND "type" = 'EXTRACTION_OUT_OF_RANGE' AND "status" = 'OPEN'`,
        [orgId, existing.id],
        tx
      );
      if (Number(extractionPct) < min || Number(extractionPct) > max) {
        extractionAlert = await queryOne<any>(
          `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId")
           VALUES ($1,$2,'EXTRACTION_OUT_OF_RANGE','WARNING','Extraction outside benchmark',$3,'PRODUCTION',$4)
           RETURNING *`,
          [newId(), orgId, `Extraction ${extractionPct}% outside configured range ${min}–${max}%.`, existing.id],
          tx
        );
      }

      return { updatedBatch: { ...saved, outputs: nextOutputs }, affectedProductIds: [...new Set(pids)] };
    });

    await audit({ orgId, actorId: userId, actorRole: req.authUser.role, action: "PRODUCTION_UPDATE", entityType: "PRODUCTION", entityId: updatedBatch.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "PRODUCTION", entityId: updatedBatch.id, action: "updated" });
    realtime.emitStockUpdated({ orgId, productIds: affectedProductIds, reason: "PRODUCTION_EDIT" });
    if (extractionAlert) {
      const a = extractionAlert as { id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string };
      realtime.emitAlertCreated({ orgId, alertId: a.id, type: a.type, severity: a.severity, title: a.title, message: a.message });
    }
    return res.json({ ok: true, batch: serialize(updatedBatch) });
  })
);

productionRouter.delete(
  "/:id",
  requirePermissionKey(PERMISSION_KEYS.PRODUCTION_DELETE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const userId = req.authUser.id;

    const { batch, affectedProductIds } = await withTransaction(async (tx) => {
      const existing = await queryOne<any>(
        `SELECT * FROM "ProductionBatch" WHERE ("id" = $1 OR LOWER("batchNo") = LOWER($1)) AND "organizationId" = $2 FOR UPDATE`,
        [id, orgId],
        tx
      );
      if (!existing) throw notFound("Production batch not found");
      await assertDateUnlocked(orgId, String(existing.batchDate).slice(0, 10), true, tx);

      const outputs = await query<any>(`SELECT * FROM "ProductionOutput" WHERE "batchId" = $1`, [existing.id], tx);
      const pids: string[] = [];
      const batchMoveDate = businessDate(String(existing.batchDate).slice(0, 10));

      // Verify cumulative output stock per product is still available before reversing
      const outByProd = new Map<string, number>();
      for (const out of outputs) {
        outByProd.set(out.productId, (outByProd.get(out.productId) ?? 0) + Number(out.qtyKg));
      }
      for (const [pid, reqKg] of outByProd.entries()) {
        const bal = await queryOne<{ qtyBaseKg: number }>(
          `SELECT "qtyBaseKg" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2`,
          [orgId, pid],
          tx
        );
        const avail = bal ? Number(bal.qtyBaseKg) : 0;
        if (reqKg > avail + 1e-9) {
          throw new Error("Cannot delete batch: produced output stock has already been sold or consumed");
        }
      }
      for (const out of outputs) {
        await writeMovement(tx, {
          orgId,
          productId: out.productId,
          qtyBaseKg: -Number(out.qtyKg),
          unitCostPaisa: Number(out.unitCostPaisa ?? 0),
          totalCostPaisa: -Number(out.totalCostPaisa ?? 0),
          type: "REVERSAL",
          referenceType: "PRODUCTION_DELETE",
          referenceId: existing.id,
          createdById: userId,
          moveDate: batchMoveDate,
        });
        pids.push(out.productId);
      }

      // Restore currently consumed raw wheat using the latest consumption movement record
      const lastConsumed = await queryOne<any>(
        `SELECT "productId", "qtyBaseKg", "unitCostPaisa", "totalCostPaisa"
         FROM "InventoryMovement"
         WHERE "organizationId" = $1 AND "referenceType" = 'PRODUCTION' AND "referenceId" = $2 AND "type" = 'PRODUCTION_CONSUMPTION'
         ORDER BY "createdAt" DESC LIMIT 1`,
        [orgId, existing.id],
        tx
      );
      const restoreKg = Number(existing.wheatKg);
      if (lastConsumed && restoreKg > 0) {
        await writeMovement(tx, {
          orgId,
          productId: lastConsumed.productId,
          qtyBaseKg: restoreKg,
          unitCostPaisa: Number(lastConsumed.unitCostPaisa ?? 0),
          totalCostPaisa: Math.abs(Number(lastConsumed.totalCostPaisa ?? existing.wheatCostPaisa ?? 0)),
          type: "REVERSAL",
          referenceType: "PRODUCTION_DELETE",
          referenceId: existing.id,
          createdById: userId,
          moveDate: batchMoveDate,
        });
        pids.push(lastConsumed.productId);
      }

      await query(`DELETE FROM "ProductionBatch" WHERE "id" = $1 AND "organizationId" = $2`, [existing.id, orgId], tx);
      return { batch: existing, affectedProductIds: [...new Set(pids)] };
    });

    await audit({ orgId, actorId: userId, action: "PRODUCTION_DELETE", entityType: "PRODUCTION", entityId: batch.id, oldJson: serialize(batch) });
    realtime.emitDashboardUpdated({ orgId, entityType: "PRODUCTION", entityId: batch.id, action: "deleted" });
    if (affectedProductIds.length) realtime.emitStockUpdated({ orgId, productIds: affectedProductIds, reason: "PRODUCTION_DELETE" });
    return res.json({ ok: true, id: batch.id });
  })
);
