import { Router } from "express";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { productCreateInput, readInput } from "../../domain/api-input";
import { canEditPricingCosts, canManagePricing, PERMISSION_KEYS } from "../../domain/permissions";
import {
  computePricing,
  normalizePricing,
  PRICING_DEFAULTS,
  takaToPaisa,
  type PricingBookRates,
  type PricingInputs,
  type PricingProductRow,
  type PricingRawRow,
} from "../../domain/pricing";
import { createProductCategorySchema, updateProductCategorySchema, updateProductSchema } from "../../domain/schemas";
import { audit } from "../../lib/audit";
import { AppError, asyncHandler, conflict, notFound } from "../../lib/errors";
import { assertDateUnlocked } from "../../lib/guards";
import { writeMovement } from "../../lib/inventory";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

const DEFAULT_KEY = "PRICING_DEFAULTS";
const PROFILE_PREFIX = "PRICING_PROFILE:";

function parsePricing(value: string | null | undefined): PricingInputs | null {
  if (!value) return null;
  try {
    return normalizePricing(JSON.parse(value) as Partial<PricingInputs>);
  } catch {
    return null;
  }
}

const perKg = (paisa: number, outputKg: number) => (outputKg > 0 ? paisa / outputKg / 100 : 0);

export async function getPricingOverview(orgId: string): Promise<{
  products: PricingProductRow[];
  rawMaterials: PricingRawRow[];
  defaults: PricingInputs;
  bookRates: PricingBookRates;
}> {
  const windowDays = 30;
  const startStr = new Date(Date.now() - windowDays * 86400000).toISOString().slice(0, 10);

  const [products, balances, settings, outputAgg, expenses] = await Promise.all([
    query<any>(`SELECT * FROM "Product" WHERE "organizationId" = $1 AND "isActive" = true ORDER BY "code" ASC`, [orgId]),
    query<any>(`SELECT * FROM "InventoryBalance" WHERE "organizationId" = $1`, [orgId]),
    query<{ key: string; value: string }>(`SELECT "key","value" FROM "AppSetting" WHERE "organizationId" = $1 AND "key" LIKE 'PRICING_%'`, [orgId]),
    queryOne<{ totalOutputKg: number }>(`SELECT COALESCE(SUM("totalOutputKg"),0) AS "totalOutputKg" FROM "ProductionBatch" WHERE "organizationId" = $1 AND "batchDate" >= $2::date`, [orgId, startStr]),
    query<{ amountPaisa: number; catName: string; pnlGroup: string }>(
      `SELECT e."amountPaisa", c."name" AS "catName", c."pnlGroup"
       FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
       WHERE e."organizationId" = $1 AND c."direction" = 'EXPENSE' AND e."expenseDate" >= $2::date`,
      [orgId, startStr]
    ),
  ]);

  const rawProducts = products.filter((p) => p.type === "RAW_MATERIAL");
  const settingMap = new Map(settings.map((s) => [s.key, s.value]));
  const defaults = parsePricing(settingMap.get(DEFAULT_KEY)) ?? { ...PRICING_DEFAULTS };
  const balanceMap = new Map(balances.map((b) => [b.productId, b]));

  const rawMaterials: PricingRawRow[] = rawProducts.map((p) => {
    const bal = balanceMap.get(p.id);
    const qty = bal ? Number(bal.qtyBaseKg) : 0;
    const valuePaisa = bal ? Number(bal.valuePaisa) : 0;
    return {
      id: p.id,
      code: p.code,
      name: p.nameEn,
      avgCostPerKg: qty > 0 ? valuePaisa / qty / 100 : Number(p.defaultRatePaisa) / 100,
      defaultRatePerKg: Number(p.defaultRatePaisa) / 100,
    };
  });

  const rawById = new Map(rawMaterials.map((r) => [r.id, r]));
  const effectiveDefaults: PricingInputs = { ...defaults };
  if (!effectiveDefaults.rawMaterialId && rawMaterials[0]) effectiveDefaults.rawMaterialId = rawMaterials[0].id;
  const defaultRaw = rawById.get(effectiveDefaults.rawMaterialId);
  if (defaultRaw && (effectiveDefaults.rawRatePerKg <= 0 || effectiveDefaults.rawRatePerKg === PRICING_DEFAULTS.rawRatePerKg)) {
    effectiveDefaults.rawRatePerKg = defaultRaw.avgCostPerKg > 0 ? defaultRaw.avgCostPerKg : effectiveDefaults.rawRatePerKg;
  }

  // Joint-product costing for flour mill outputs (Finished Goods + By-Products share wheat & milling cost by Relative Sales Value)
  const outputProducts = products.filter((p) => p.type !== "RAW_MATERIAL" && p.type !== "WASTE" && (p.sellable || p.producible));
  const finishedItems = outputProducts.filter((p) => p.type === "FINISHED_GOOD");
  const byProductItems = outputProducts.filter((p) => p.type === "BY_PRODUCT");

  const directOverheadPerKg =
    effectiveDefaults.electricityPerKg +
    effectiveDefaults.laborPerKg +
    effectiveDefaults.fuelPerKg +
    effectiveDefaults.packagingPerKg +
    effectiveDefaults.transportPerKg +
    effectiveDefaults.otherOverheadPerKg;
  const totalRecoveryKg = Math.min(99, Math.max(effectiveDefaults.yieldPct, 100 - effectiveDefaults.wastagePct));
  const flourPoolKg = byProductItems.length > 0 ? effectiveDefaults.yieldPct : totalRecoveryKg;
  const byProductPoolKg = byProductItems.length > 0 ? Math.max(0, totalRecoveryKg - flourPoolKg) : 0;
  const batchTotalCost = 100 * effectiveDefaults.rawRatePerKg + totalRecoveryKg * directOverheadPerKg;

  const estimatedSalesValueTotal = outputProducts.reduce((sum, p) => {
    const rate = Number(p.defaultRatePaisa || 0) / 100;
    const shareKg =
      p.type === "BY_PRODUCT"
        ? byProductItems.length > 0
          ? byProductPoolKg / byProductItems.length
          : 0
        : finishedItems.length > 0
          ? flourPoolKg / finishedItems.length
          : 0;
    return sum + shareKg * rate;
  }, 0);
  const jointCostRatio = estimatedSalesValueTotal > 0 ? batchTotalCost / estimatedSalesValueTotal : 0;

  const rows: PricingProductRow[] = outputProducts.map((p) => {
    const profile = parsePricing(settingMap.get(`${PROFILE_PREFIX}${p.id}`));
    const bagKg = p.bagKg ? Number(p.bagKg) : 50;
    const bal = balanceMap.get(p.id);
    const stockQty = bal ? Number(bal.qtyBaseKg) : 0;
    const stockVal = bal ? Number(bal.valuePaisa) : 0;
    const wacPerKg = stockQty > 0 && stockVal > 0 ? stockVal / stockQty / 100 : 0;
    const currentRateTaka = Number(p.defaultRatePaisa || 0) / 100;

    if (profile) {
      const base: PricingInputs = { ...profile };
      if (!base.rawMaterialId && rawMaterials[0]) base.rawMaterialId = rawMaterials[0].id;
      const raw = rawById.get(base.rawMaterialId);
      if (raw && base.rawRatePerKg <= 0) base.rawRatePerKg = raw.avgCostPerKg;
      return {
        id: p.id,
        code: p.code,
        name: p.nameEn,
        type: p.type,
        bagKg,
        currentRatePaisa: Number(p.defaultRatePaisa),
        sellable: p.sellable,
        producible: p.producible,
        profile,
        result: computePricing(base, bagKg),
      };
    }

    // Use live Production WAC if in stock; otherwise use Joint-Product Relative Sales Value estimate
    let productionCostPerKg = 0;
    let costSource: "WAC" | "JOINT_ESTIMATE" | "DEFAULT" = "DEFAULT";
    if (wacPerKg > 0) {
      productionCostPerKg = wacPerKg;
      costSource = "WAC";
    } else if (jointCostRatio > 0 && currentRateTaka > 0) {
      productionCostPerKg = currentRateTaka * jointCostRatio;
      costSource = "JOINT_ESTIMATE";
    } else {
      const fallback = computePricing(effectiveDefaults, bagKg);
      productionCostPerKg = fallback.productionCostPerKg;
      costSource = "DEFAULT";
    }

    const markupPerKg = productionCostPerKg * (effectiveDefaults.markupPct / 100);
    const priceBeforeVatPerKg = productionCostPerKg + markupPerKg;
    const vatPerKg = priceBeforeVatPerKg * (effectiveDefaults.vatPct / 100);
    const sellingPricePerKg = priceBeforeVatPerKg + vatPerKg;
    const grossMarginPct = sellingPricePerKg > 0 ? ((sellingPricePerKg - productionCostPerKg) / sellingPricePerKg) * 100 : 0;

    return {
      id: p.id,
      code: p.code,
      name: p.nameEn,
      type: p.type,
      bagKg,
      currentRatePaisa: Number(p.defaultRatePaisa),
      sellable: p.sellable,
      producible: p.producible,
      profile: null,
      result: {
        rawKgPerOutputKg: totalRecoveryKg > 0 ? 100 / totalRecoveryKg : 100 / effectiveDefaults.yieldPct,
        rawCostPerKg: Math.max(0, productionCostPerKg - directOverheadPerKg),
        directCostPerKg: directOverheadPerKg,
        wastageCostPerKg: 0,
        productionCostPerKg,
        markupPerKg,
        priceBeforeVatPerKg,
        vatPerKg,
        sellingPricePerKg,
        grossMarginPct,
        sellingPricePerBag: sellingPricePerKg * bagKg,
        productionCostPerBag: productionCostPerKg * bagKg,
        costSource,
      } as any,
    };
  });

  const outputKg = Number(outputAgg?.totalOutputKg ?? 0);
  let electricityPaisa = 0, laborPaisa = 0, fuelPaisa = 0, packagingPaisa = 0, transportPaisa = 0, otherPaisa = 0;
  for (const e of expenses) {
    const name = (e.catName ?? "").toLowerCase();
    const amount = Number(e.amountPaisa);
    if (name.includes("electric")) electricityPaisa += amount;
    else if (name.includes("fuel") || name.includes("gas") || name.includes("diesel")) fuelPaisa += amount;
    else if (name.includes("labour") || name.includes("labor") || name.includes("wage")) laborPaisa += amount;
    else if (name.includes("packag") || name.includes("bag") || name.includes("sack")) packagingPaisa += amount;
    else if (name.includes("transport") || name.includes("delivery") || name.includes("freight")) transportPaisa += amount;
    else if (e.pnlGroup === "FACTORY_OVERHEAD") otherPaisa += amount;
  }

  const rawQty = rawProducts.reduce((sum, p) => sum + Number(balanceMap.get(p.id)?.qtyBaseKg ?? 0), 0);
  const rawValue = rawProducts.reduce((sum, p) => sum + Number(balanceMap.get(p.id)?.valuePaisa ?? 0), 0);

  return {
    products: rows,
    rawMaterials,
    defaults: effectiveDefaults,
    bookRates: {
      windowDays,
      outputKg,
      rawRatePerKg: rawQty > 0 ? rawValue / rawQty / 100 : 0,
      electricityPerKg: perKg(electricityPaisa, outputKg),
      laborPerKg: perKg(laborPaisa, outputKg),
      fuelPerKg: perKg(fuelPaisa, outputKg),
      packagingPerKg: perKg(packagingPaisa, outputKg),
      transportPerKg: perKg(transportPaisa, outputKg),
      otherOverheadPerKg: perKg(otherPaisa, outputKg),
      hasProduction: outputKg > 0,
    },
  };
}

export const productsRouter = Router();

productsRouter.get(
  "/products",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const { type, sellable, purchasable, activeOnly, search, categoryId } = q;
    const orgId = req.authUser.orgId;
    const { page, limit, offset } = parsePagination(q, 500, 500);

    const conds = [`p."organizationId" = $1`];
    const params: unknown[] = [orgId];
    if (activeOnly !== "false") conds.push(`p."isActive" = true`);
    if (type && type !== "ALL") { params.push(type); conds.push(`p."type" = $${params.length}::"ProductType"`); }
    if (categoryId) { params.push(categoryId); conds.push(`p."categoryId" = $${params.length}`); }
    if (sellable === "true") conds.push(`p."sellable" = true`);
    if (purchasable === "true") conds.push(`p."purchasable" = true`);
    if (search?.trim()) {
      params.push(`%${search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(p."nameEn" ILIKE ${s} OR COALESCE(p."nameBn",'') ILIKE ${s} OR p."code" ILIKE ${s})`);
    }

    const countParams = [...params];
    params.push(limit, offset);
    const limitIdx = params.length - 1;
    const offsetIdx = params.length;

    const [rows, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT p.*,
                u."code" AS "baseUnitCode", u."name" AS "baseUnitName",
                c."name" AS "categoryName",
                COALESCE(ib."qtyBaseKg", 0) AS "currentKg",
                COALESCE(ib."valuePaisa", 0) AS "valuePaisa"
         FROM "Product" p
         LEFT JOIN "Unit" u ON u."id" = p."baseUnitId"
         LEFT JOIN "ProductCategory" c ON c."id" = p."categoryId"
         LEFT JOIN "InventoryBalance" ib ON ib."organizationId" = p."organizationId" AND ib."productId" = p."id"
         WHERE ${conds.join(" AND ")}
         ORDER BY p."code" ASC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      ),
      queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM "Product" p WHERE ${conds.join(" AND ")}`, countParams),
      queryOne<{ activeCount: number; finishedCount: number; totalValuePaisa: number; lowStockCount: number }>(
        `SELECT COUNT(*) FILTER (WHERE p."isActive" = true)::int AS "activeCount",
                COUNT(*) FILTER (WHERE p."isActive" = true AND p."type" = 'FINISHED_GOOD')::int AS "finishedCount",
                COALESCE(SUM(COALESCE(ib."valuePaisa", 0)), 0) AS "totalValuePaisa",
                COUNT(*) FILTER (WHERE p."isActive" = true AND p."reorderKg" IS NOT NULL AND p."reorderKg" > 0 AND COALESCE(ib."qtyBaseKg", 0) <= p."reorderKg")::int AS "lowStockCount"
         FROM "Product" p
         LEFT JOIN "InventoryBalance" ib ON ib."organizationId" = p."organizationId" AND ib."productId" = p."id"
         WHERE p."organizationId" = $1`,
        [orgId]
      ),
    ]);

    const total = Number(countRow?.total ?? rows.length);
    return res.json({
      products: rows.map((p) =>
        serialize({
          ...p,
          baseUnit: p.baseUnitCode ? { id: p.baseUnitId, code: p.baseUnitCode, name: p.baseUnitName } : null,
          category: p.categoryId && p.categoryName ? { id: p.categoryId, name: p.categoryName } : null,
          currentKg: Number(p.currentKg ?? 0),
          valuePaisa: Number(p.valuePaisa ?? 0),
        })
      ),
      pagination: buildPagination(total, page, limit),
      summary: {
        activeCount: Number(summaryRow?.activeCount ?? 0),
        finishedCount: Number(summaryRow?.finishedCount ?? 0),
        totalValuePaisa: Number(summaryRow?.totalValuePaisa ?? 0),
        lowStockCount: Number(summaryRow?.lowStockCount ?? 0),
      },
    });
  })
);

productsRouter.get(
  "/products/categories",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const orgId = req.authUser.orgId;
    const { page, limit, offset } = parsePagination(q, 500, 500);
    const conds = [`c."organizationId" = $1`];
    const params: unknown[] = [orgId];
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(c."name" ILIKE ${s} OR COALESCE(c."nameBn",'') ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [categories, countRow, units] = await Promise.all([
      query<any>(
        `SELECT c.*, COUNT(p."id")::int AS "usageCount"
         FROM "ProductCategory" c
         LEFT JOIN "Product" p ON p."categoryId" = c."id"
         WHERE ${conds.join(" AND ")}
         GROUP BY c."id"
         ORDER BY c."name" ASC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM "ProductCategory" c WHERE ${conds.join(" AND ")}`, countParams),
      query(`SELECT * FROM "Unit" WHERE "organizationId" = $1 ORDER BY "code" ASC`, [orgId]),
    ]);
    return res.json({
      categories: serialize(categories),
      units: serialize(units),
      pagination: buildPagination(Number(countRow?.total ?? categories.length), page, limit),
    });
  })
);

productsRouter.post(
  "/products/categories",
  requirePermissionKey(PERMISSION_KEYS.CATEGORY_MANAGE),
  asyncHandler(async (req, res) => {
    const body = readInput(createProductCategorySchema, req.body);
    const orgId = req.authUser.orgId;
    const dup = await queryOne(`SELECT "id" FROM "ProductCategory" WHERE "organizationId" = $1 AND LOWER("name") = LOWER($2) LIMIT 1`, [orgId, body.name]);
    if (dup) throw conflict(`Product category "${body.name}" already exists`);
    const created = await queryOne<any>(
      `INSERT INTO "ProductCategory" ("id","organizationId","name","nameBn") VALUES ($1,$2,$3,$4) RETURNING *`,
      [newId(), orgId, body.name, body.nameBn || null]
    );
    await audit({ orgId, actorId: req.authUser.id, action: "PRODUCT_CATEGORY_CREATE", entityType: "PRODUCT_CATEGORY", entityId: created.id });
    return res.status(201).json({ ok: true, category: serialize({ ...created, usageCount: 0 }) });
  })
);

productsRouter.patch(
  "/products/categories/:id",
  requirePermissionKey(PERMISSION_KEYS.CATEGORY_MANAGE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const body = readInput(updateProductCategorySchema, req.body);
    const existing = await queryOne<any>(`SELECT * FROM "ProductCategory" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Product category not found");
    if (body.name && body.name.toLowerCase() !== existing.name.toLowerCase()) {
      const dup = await queryOne(`SELECT "id" FROM "ProductCategory" WHERE "organizationId" = $1 AND LOWER("name") = LOWER($2) AND "id" <> $3`, [orgId, body.name, id]);
      if (dup) throw conflict(`Product category "${body.name}" already exists`);
    }
    const updated = await queryOne(
      `UPDATE "ProductCategory" SET "name" = COALESCE($1,"name"), "nameBn" = CASE WHEN $2::boolean THEN $3 ELSE "nameBn" END WHERE "id" = $4 RETURNING *`,
      [body.name ?? null, body.nameBn !== undefined, body.nameBn || null, id]
    );
    await audit({ orgId, actorId: req.authUser.id, action: "PRODUCT_CATEGORY_UPDATE", entityType: "PRODUCT_CATEGORY", entityId: id });
    return res.json({ ok: true, category: serialize(updated) });
  })
);

productsRouter.delete(
  "/products/categories/:id",
  requirePermissionKey(PERMISSION_KEYS.CATEGORY_MANAGE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const existing = await queryOne<{ id: string; name: string; usageCount: number }>(
      `SELECT c."id", c."name", COUNT(p."id")::int AS "usageCount"
       FROM "ProductCategory" c LEFT JOIN "Product" p ON p."categoryId" = c."id"
       WHERE c."id" = $1 AND c."organizationId" = $2 GROUP BY c."id"`,
      [id, orgId]
    );
    if (!existing) throw notFound("Product category not found");
    if (Number(existing.usageCount) > 0) {
      throw new AppError(`Cannot delete "${existing.name}" because ${existing.usageCount} product(s) are assigned to it`, 409, "CATEGORY_IN_USE");
    }
    await query(`DELETE FROM "ProductCategory" WHERE "id" = $1`, [id]);
    await audit({ orgId, actorId: req.authUser.id, action: "PRODUCT_CATEGORY_DELETE", entityType: "PRODUCT_CATEGORY", entityId: id });
    return res.json({ ok: true });
  })
);

productsRouter.post(
  "/products",
  requirePermissionKey(PERMISSION_KEYS.PRODUCT_CREATE),
  asyncHandler(async (req, res) => {
    const input = readInput(productCreateInput, { ...(req.body ?? {}), kind: "create_product" });
    const orgId = req.authUser.orgId;
    const type = input.type ?? "FINISHED_GOOD";
    const nameEn = input.nameEn.trim();
    let code = (input.code?.trim() || nameEn.toUpperCase().replace(/[^A-Z0-9]+/g, "_").slice(0, 20)).replace(/^_+|_+$/g, "");
    if (!code) code = `ITEM_${Date.now().toString(36).toUpperCase()}`;

    const existing = await queryOne(`SELECT "id" FROM "Product" WHERE "organizationId" = $1 AND "code" = $2`, [orgId, code]);
    if (existing) {
      if (input.code) throw new Error(`Item code "${code}" already exists`);
      code = `${code}_${Math.floor(100 + Math.random() * 900)}`;
    }

    let baseUnit = await queryOne<{ id: string }>(`SELECT "id" FROM "Unit" WHERE "organizationId" = $1 AND ("isBase" = true OR "code" = 'kg') ORDER BY "isBase" DESC LIMIT 1`, [orgId]);
    if (!baseUnit) {
      baseUnit = await queryOne<{ id: string }>(
        `INSERT INTO "Unit" ("id","organizationId","code","name","toBaseFactor","isBase") VALUES ($1,$2,'kg','Kilogram',1,true) RETURNING "id"`,
        [newId(), orgId]
      );
    }

    let categoryId = input.categoryId;
    if (categoryId) {
      const cat = await queryOne<{ id: string }>(
        `SELECT "id" FROM "ProductCategory" WHERE "id" = $1 AND "organizationId" = $2 LIMIT 1`,
        [categoryId, orgId]
      );
      if (!cat) throw new Error("Selected product category not found in your organization");
    } else {
      const catName = type === "RAW_MATERIAL" ? "Raw" : type === "FINISHED_GOOD" ? "Finished" : "By-product";
      categoryId = (await queryOne<{ id: string }>(`SELECT "id" FROM "ProductCategory" WHERE "organizationId" = $1 AND "name" = $2 LIMIT 1`, [orgId, catName]))?.id;
    }

    const bagKg = input.bagKg && input.bagKg > 0 ? input.bagKg : 50;
    const defaultRatePaisa = input.defaultRateTaka && input.defaultRateTaka > 0 ? Math.round(input.defaultRateTaka * 100) : 0;
    const isRaw = type === "RAW_MATERIAL";

    if (input.openingBags && input.openingBags > 0) await assertDateUnlocked(orgId, new Date().toISOString().slice(0, 10));

    const product = await withTransaction(async (tx) => {
      const pid = newId();
      const created = await queryOne<any>(
        `INSERT INTO "Product"
          ("id","organizationId","code","nameEn","nameBn","categoryId","type","baseUnitId","bagKg","defaultRatePaisa","reorderKg","sellable","producible","purchasable","tracked","isActive")
         VALUES ($1,$2,$3,$4,$5,$6,$7::"ProductType",$8,$9,$10,$11,$12,$13,$14,$15,true)
         RETURNING *`,
        [
          pid, orgId, code, nameEn, input.nameBn?.trim() || null, categoryId || null, type, baseUnit!.id, bagKg,
          defaultRatePaisa, input.reorderKg && input.reorderKg > 0 ? input.reorderKg : null,
          input.sellable !== undefined ? input.sellable : !isRaw,
          input.producible !== undefined ? input.producible : !isRaw,
          input.purchasable !== undefined ? input.purchasable : isRaw,
          input.tracked ?? true,
        ],
        tx
      );
      await query(
        `INSERT INTO "InventoryBalance" ("organizationId","productId","qtyBaseKg","valuePaisa") VALUES ($1,$2,0,0) ON CONFLICT DO NOTHING`,
        [orgId, pid],
        tx
      );
      if (input.openingBags && input.openingBags > 0) {
        await writeMovement(tx, {
          orgId,
          productId: pid,
          qtyBaseKg: input.openingBags * bagKg,
          unitCostPaisa: defaultRatePaisa,
          type: "OPENING",
          referenceType: "OPENING",
          referenceId: `OPEN-${Date.now().toString(36).toUpperCase()}`,
          createdById: req.authUser.id,
        });
      }
      return created;
    });

    await audit({ orgId, actorId: req.authUser.id, action: "PRODUCT_CREATE", entityType: "PRODUCT", entityId: product.id });
    realtime.emitStockUpdated({ orgId, productIds: [product.id], reason: "PRODUCT_CREATE" });
    return res.status(201).json({ ok: true, product: serialize(product) });
  })
);

productsRouter.patch(
  "/products/:id",
  requirePermissionKey(PERMISSION_KEYS.PRODUCT_EDIT),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const body = readInput(updateProductSchema, req.body);
    const existing = await queryOne(`SELECT "id" FROM "Product" WHERE "id" = $1 AND "organizationId" = $2`, [id, req.authUser.orgId]);
    if (!existing) throw notFound("Product not found");
    if (body.categoryId) {
      const cat = await queryOne<{ id: string }>(
        `SELECT "id" FROM "ProductCategory" WHERE "id" = $1 AND "organizationId" = $2 LIMIT 1`,
        [body.categoryId, req.authUser.orgId]
      );
      if (!cat) throw new Error("Selected product category not found in your organization");
    }

    const updated = await queryOne(
      `UPDATE "Product"
       SET "nameEn" = COALESCE($1, "nameEn"),
           "nameBn" = CASE WHEN $2::boolean THEN $3 ELSE "nameBn" END,
           "categoryId" = CASE WHEN $4::boolean THEN $5 ELSE "categoryId" END,
           "type" = COALESCE($6::"ProductType", "type"),
           "defaultRatePaisa" = COALESCE($7, "defaultRatePaisa"),
           "bagKg" = COALESCE($8, "bagKg"),
           "reorderKg" = CASE WHEN $9::boolean THEN $10 ELSE "reorderKg" END,
           "isActive" = COALESCE($11, "isActive"),
           "sellable" = COALESCE($12, "sellable"),
           "purchasable" = COALESCE($13, "purchasable"),
           "producible" = COALESCE($14, "producible"),
           "updatedAt" = CURRENT_TIMESTAMP
       WHERE "id" = $15
       RETURNING *`,
      [
        body.nameEn ?? null,
        body.nameBn !== undefined, body.nameBn ?? null,
        body.categoryId !== undefined, body.categoryId || null,
        body.type ?? null,
        body.defaultRateTaka !== undefined ? takaToPaisa(body.defaultRateTaka) : null,
        body.bagKg ?? null,
        body.reorderKg !== undefined, body.reorderKg ?? null,
        body.isActive ?? null,
        body.sellable ?? null,
        body.purchasable ?? null,
        body.producible ?? null,
        id,
      ]
    );
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "PRODUCT_UPDATE", entityType: "PRODUCT", entityId: id });
    realtime.emitStockUpdated({ orgId: req.authUser.orgId, productIds: [id], reason: "PRODUCT_UPDATE" });
    return res.json({ ok: true, product: serialize(updated) });
  })
);

productsRouter.delete(
  "/products/:id",
  requirePermissionKey(PERMISSION_KEYS.PRODUCT_DELETE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const existing = await queryOne(`SELECT "id" FROM "Product" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Product not found");

    const [moves, sales, purchases, prodOuts, takeItems, retItems] = await Promise.all([
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "InventoryMovement" WHERE "organizationId" = $1 AND "productId" = $2`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "SaleItem" WHERE "productId" = $1`, [id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "PurchaseItem" WHERE "productId" = $1`, [id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "ProductionOutput" WHERE "productId" = $1`, [id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "StockTakeItem" WHERE "productId" = $1`, [id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "SalesReturnItem" WHERE "productId" = $1`, [id]),
    ]);
    if ((moves?.cnt ?? 0) > 0 || (sales?.cnt ?? 0) > 0 || (purchases?.cnt ?? 0) > 0 || (prodOuts?.cnt ?? 0) > 0 || (takeItems?.cnt ?? 0) > 0 || (retItems?.cnt ?? 0) > 0) {
      await query(`UPDATE "Product" SET "isActive" = false, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`, [id]);
      await audit({ orgId, actorId: req.authUser.id, action: "PRODUCT_ARCHIVE", entityType: "PRODUCT", entityId: id });
      realtime.emitStockUpdated({ orgId, productIds: [id], reason: "PRODUCT_ARCHIVE" });
      return res.json({ ok: true, archived: true });
    }
    await withTransaction(async (tx) => {
      await query(`DELETE FROM "AppSetting" WHERE "organizationId" = $1 AND "key" = $2`, [orgId, `PRICING_PROFILE:${id}`], tx);
      await query(`DELETE FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2`, [orgId, id], tx);
      await query(`DELETE FROM "Product" WHERE "id" = $1`, [id], tx);
    });
    await audit({ orgId, actorId: req.authUser.id, action: "PRODUCT_DELETE", entityType: "PRODUCT", entityId: id });
    realtime.emitStockUpdated({ orgId, productIds: [id], reason: "PRODUCT_DELETE" });
    return res.json({ ok: true, deleted: true });
  })
);

productsRouter.get(
  "/pricing",
  requirePermission(canManagePricing),
  asyncHandler(async (req, res) => res.json(await getPricingOverview(req.authUser.orgId)))
);

productsRouter.put(
  "/pricing/defaults",
  requirePermission(canEditPricingCosts, "Owner only"),
  asyncHandler(async (req, res) => {
    const value = JSON.stringify(normalizePricing(req.body as Partial<PricingInputs>));
    await query(
      `INSERT INTO "AppSetting" ("organizationId","key","value","updatedAt") VALUES ($1,$2,$3,CURRENT_TIMESTAMP)
       ON CONFLICT ("organizationId","key") DO UPDATE SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP`,
      [req.authUser.orgId, DEFAULT_KEY, value]
    );
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "PRICING_DEFAULTS_UPDATE", entityType: "SETTINGS", entityId: DEFAULT_KEY });
    return res.json({ ok: true });
  })
);

productsRouter.patch(
  "/pricing/:productId/rate",
  requirePermissionKey(PERMISSION_KEYS.PRICING_EDIT_RATE),
  asyncHandler(async (req, res) => {
    const product = await queryOne<{ id: string }>(`SELECT "id" FROM "Product" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.productId), req.authUser.orgId]);
    if (!product) throw notFound("Product not found");
    const pricePaisa = takaToPaisa(Number(req.body?.pricePerKgTaka));
    if (!Number.isFinite(pricePaisa) || pricePaisa < 0) throw new Error("Invalid selling price");
    await query(`UPDATE "Product" SET "defaultRatePaisa" = $1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2`, [pricePaisa, product.id]);
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "PRICING_RATE_SET", entityType: "PRODUCT", entityId: product.id });
    return res.json({ ok: true, pricePaisa });
  })
);

productsRouter.post(
  "/pricing/:productId/apply",
  requirePermission(canEditPricingCosts, "Owner only"),
  asyncHandler(async (req, res) => {
    const product = await queryOne<{ id: string }>(`SELECT "id" FROM "Product" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.productId), req.authUser.orgId]);
    if (!product) throw notFound("Product not found");
    const pricePaisa = takaToPaisa(Number(req.body?.pricePerKgTaka));
    if (!Number.isFinite(pricePaisa) || pricePaisa < 0) throw new Error("Invalid selling price");
    const normalized = normalizePricing(req.body?.inputs);
    const key = `${PROFILE_PREFIX}${product.id}`;
    await withTransaction(async (tx) => {
      await query(`UPDATE "Product" SET "defaultRatePaisa" = $1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2`, [pricePaisa, product.id], tx);
      await query(
        `INSERT INTO "AppSetting" ("organizationId","key","value","updatedAt") VALUES ($1,$2,$3,CURRENT_TIMESTAMP)
         ON CONFLICT ("organizationId","key") DO UPDATE SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP`,
        [req.authUser.orgId, key, JSON.stringify(normalized)],
        tx
      );
    });
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "PRICING_APPLY", entityType: "PRODUCT", entityId: product.id });
    return res.json({ ok: true, pricePaisa });
  })
);
