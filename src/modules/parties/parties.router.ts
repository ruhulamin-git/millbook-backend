import { Router } from "express";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { readInput } from "../../domain/api-input";
import { monthlySeries, segmentCustomer, summarize, trailingComparison, type TxRow } from "../../domain/customers";
import { canMutate, PERMISSION_KEYS } from "../../domain/permissions";
import { createPartySchema, updatePartySchema } from "../../domain/schemas";
import { audit } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

function slugifyText(name: string, fallback: string): string {
  const cleaned = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return cleaned || fallback.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

async function nextUniquePartySlug(orgId: string, name: string, fallbackCode: string, excludeId?: string): Promise<string> {
  const base = slugifyText(name, fallbackCode);
  let candidate = base;
  let suffix = 2;
  while (true) {
    const clash = await queryOne<{ id: string }>(
      excludeId
        ? `SELECT "id" FROM "Party" WHERE "organizationId" = $1 AND "slug" = $2 AND "id" <> $3 LIMIT 1`
        : `SELECT "id" FROM "Party" WHERE "organizationId" = $1 AND "slug" = $2 LIMIT 1`,
      excludeId ? [orgId, candidate, excludeId] : [orgId, candidate]
    );
    if (!clash) return candidate;
    candidate = `${base}-${suffix++}`;
  }
}

async function resolveParty(orgId: string, idOrSlug: string) {
  return queryOne<any>(
    `SELECT * FROM "Party"
     WHERE "organizationId" = $2
       AND ("id" = $1 OR "slug" = $1 OR LOWER("code") = LOWER($1))
     LIMIT 1`,
    [idOrSlug, orgId]
  );
}

async function nextPartyCode(orgId: string, type: "CUSTOMER" | "SUPPLIER" | "BOTH"): Promise<string> {
  return withTransaction(async (tx) => {
    const seq = await queryOne<{ lastNumber: number }>(
      `INSERT INTO "PartySequence" ("id","organizationId","lastNumber","updatedAt")
       VALUES ($1,$2,1,CURRENT_TIMESTAMP)
       ON CONFLICT ("organizationId") DO UPDATE
         SET "lastNumber" = "PartySequence"."lastNumber" + 1, "updatedAt" = CURRENT_TIMESTAMP
       RETURNING "lastNumber"`,
      [newId(), orgId],
      tx
    );
    const num = Number(seq?.lastNumber ?? 1);
    return `${type === "SUPPLIER" ? "SUP" : "CUS"}-${String(num).padStart(6, "0")}`;
  });
}

export const partiesRouter = Router();

partiesRouter.get(
  "/parties",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const { type, search, status } = q;
    const term = search?.trim() ?? "";
    const orgId = req.authUser.orgId;
    const { page, limit, offset } = parsePagination(q, 200, 500);

    const baseConds = [`p."organizationId" = $1`];
    const baseParams: unknown[] = [orgId];
    if (type === "CUSTOMER") baseConds.push(`p."type" IN ('CUSTOMER', 'BOTH')`);
    else if (type === "SUPPLIER") baseConds.push(`p."type" IN ('SUPPLIER', 'BOTH')`);

    const conds = [...baseConds];
    const params: unknown[] = [...baseParams];

    const recExpr = `(CASE WHEN p."openingIsPayable" = false THEN COALESCE(p."openingPaisa", 0) ELSE 0 END + COALESCE(sd."receivablePaisa", 0) - COALESCE(ur."unallocPaisa", 0) - COALESCE(ret."creditPaisa", 0))`;
    const payExpr = `(CASE WHEN p."openingIsPayable" = true THEN COALESCE(p."openingPaisa", 0) ELSE 0 END + COALESCE(pd."payablePaisa", 0) - COALESCE(up."unallocPaisa", 0))`;

    if (status === "ACTIVE") conds.push(`p."isActive" = true`);
    else if (status === "INACTIVE") conds.push(`p."isActive" = false`);
    else if (status === "DUE") conds.push(`${recExpr} > 0`);
    else if (status === "PAYABLE") conds.push(`${payExpr} > 0`);

    if (term) {
      params.push(`%${term}%`);
      const p = `$${params.length}`;
      conds.push(`(p."name" ILIKE ${p} OR p."phone" ILIKE ${p} OR p."code" ILIKE ${p} OR p."shopName" ILIKE ${p} OR p."area" ILIKE ${p})`);
    }

    const fromJoin = `
      FROM "Party" p
      LEFT JOIN (
        SELECT "customerId", COALESCE(SUM("totalPaisa"),0) AS "totalSalesPaisa", COALESCE(SUM("duePaisa"),0) AS "receivablePaisa", COUNT(*)::int AS "salesCount"
        FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' GROUP BY "customerId"
      ) sd ON sd."customerId" = p."id"
      LEFT JOIN (
        SELECT "supplierId", COALESCE(SUM("totalPaisa"),0) AS "totalPurchasesPaisa", COALESCE(SUM("duePaisa"),0) AS "payablePaisa", COUNT(*)::int AS "purchasesCount"
        FROM "Purchase" WHERE "organizationId" = $1 AND "status" = 'FINAL' GROUP BY "supplierId"
      ) pd ON pd."supplierId" = p."id"
      LEFT JOIN (
        SELECT pay."partyId", COALESCE(SUM(GREATEST(0, pay."amountPaisa" - COALESCE(al."allocPaisa", 0))), 0) AS "unallocPaisa"
        FROM "Payment" pay
        LEFT JOIN (SELECT "paymentId", SUM("amountPaisa") AS "allocPaisa" FROM "PaymentAllocation" GROUP BY "paymentId") al ON al."paymentId" = pay."id"
        WHERE pay."organizationId" = $1 AND pay."direction" = 'RECEIPT'
        GROUP BY pay."partyId"
      ) ur ON ur."partyId" = p."id"
      LEFT JOIN (
        SELECT pay."partyId", COALESCE(SUM(GREATEST(0, pay."amountPaisa" - COALESCE(al."allocPaisa", 0))), 0) AS "unallocPaisa"
        FROM "Payment" pay
        LEFT JOIN (SELECT "paymentId", SUM("amountPaisa") AS "allocPaisa" FROM "PaymentAllocation" GROUP BY "paymentId") al ON al."paymentId" = pay."id"
        WHERE pay."organizationId" = $1 AND pay."direction" = 'PAYMENT'
        GROUP BY pay."partyId"
      ) up ON up."partyId" = p."id"
      LEFT JOIN (
        SELECT sr."customerId", COALESCE(SUM(GREATEST(0, sr."amountPaisa" - COALESCE(rt."refundedPaisa", 0))), 0) AS "creditPaisa"
        FROM "SalesReturn" sr
        LEFT JOIN (
          SELECT "referenceId", SUM("amountPaisa") AS "refundedPaisa"
          FROM "AccountTransaction"
          WHERE "organizationId" = $1 AND "referenceType" = 'SALES_RETURN' AND "direction" = -1
          GROUP BY "referenceId"
        ) rt ON rt."referenceId" = sr."id"
        WHERE sr."organizationId" = $1 AND sr."saleId" IS NULL AND sr."customerId" IS NOT NULL
        GROUP BY sr."customerId"
      ) ret ON ret."customerId" = p."id"
    `;

    const countParams = [...params];
    params.push(limit, offset);
    const limitIdx = params.length - 1;
    const offsetIdx = params.length;

    const [parties, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT p.*,
                COALESCE(sd."totalSalesPaisa", 0) AS "totalSalesPaisa",
                ${recExpr} AS "receivablePaisa",
                COALESCE(sd."salesCount", 0)::int AS "salesCount",
                COALESCE(pd."totalPurchasesPaisa", 0) AS "totalPurchasesPaisa",
                ${payExpr} AS "payablePaisa",
                COALESCE(pd."purchasesCount", 0)::int AS "purchasesCount"
         ${fromJoin}
         WHERE ${conds.join(" AND ")}
         ORDER BY p."createdAt" DESC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        params
      ),
      queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total ${fromJoin} WHERE ${conds.join(" AND ")}`, countParams),
      queryOne<{
        totalCount: number;
        activeCount: number;
        dueCount: number;
        totalSalesPaisa: number;
        totalReceivablePaisa: number;
        totalPurchasesPaisa: number;
        totalPayablePaisa: number;
      }>(
        `SELECT COUNT(*)::int AS "totalCount",
                COUNT(*) FILTER (WHERE p."isActive" = true)::int AS "activeCount",
                COUNT(*) FILTER (WHERE ${recExpr} > 0)::int AS "dueCount",
                COALESCE(SUM(COALESCE(sd."totalSalesPaisa", 0)), 0) AS "totalSalesPaisa",
                COALESCE(SUM(GREATEST(0, ${recExpr})), 0) AS "totalReceivablePaisa",
                COALESCE(SUM(COALESCE(pd."totalPurchasesPaisa", 0)), 0) AS "totalPurchasesPaisa",
                COALESCE(SUM(GREATEST(0, ${payExpr})), 0) AS "totalPayablePaisa"
         ${fromJoin}
         WHERE ${baseConds.join(" AND ")}`,
        baseParams
      ),
    ]);

    const total = Number(countRow?.total ?? parties.length);
    return res.json({
      parties: parties.map((p) =>
        serialize({
          ...p,
          totalSalesPaisa: Number(p.totalSalesPaisa ?? 0),
          receivablePaisa: Number(p.receivablePaisa ?? 0),
          salesCount: Number(p.salesCount ?? 0),
          totalPurchasesPaisa: Number(p.totalPurchasesPaisa ?? 0),
          payablePaisa: Number(p.payablePaisa ?? 0),
          purchasesCount: Number(p.purchasesCount ?? 0),
        })
      ),
      pagination: buildPagination(total, page, limit),
      summary: {
        totalCount: Number(summaryRow?.totalCount ?? 0),
        activeCount: Number(summaryRow?.activeCount ?? 0),
        dueCount: Number(summaryRow?.dueCount ?? 0),
        totalSalesPaisa: Number(summaryRow?.totalSalesPaisa ?? 0),
        totalReceivablePaisa: Number(summaryRow?.totalReceivablePaisa ?? 0),
        totalPurchasesPaisa: Number(summaryRow?.totalPurchasesPaisa ?? 0),
        totalPayablePaisa: Number(summaryRow?.totalPayablePaisa ?? 0),
      },
    });
  })
);

partiesRouter.post(
  "/parties",
  requirePermission(canMutate),
  asyncHandler(async (req, res) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    const body = readInput(createPartySchema, raw);
    const force = Boolean(raw.force);
    const orgId = req.authUser.orgId;

    if (body.phone && !force) {
      const existing = await queryOne<any>(
        `SELECT "id","code","name","phone","shopName" FROM "Party" WHERE "organizationId" = $1 AND "phone" = $2 ORDER BY "createdAt" ASC LIMIT 1`,
        [orgId, body.phone]
      );
      if (existing) {
        return res.status(409).json({ ok: false, duplicate: true, existing });
      }
    }

    const code = await nextPartyCode(orgId, body.type);
    const slug = await nextUniquePartySlug(orgId, body.name, code);
    const party = await queryOne<any>(
      `INSERT INTO "Party"
        ("id","organizationId","code","slug","name","type","phone","email","address","contactPerson","shopName","nid","area","district","customerType","openingPaisa","openingIsPayable","creditLimitPaisa","isActive","notes","createdById")
       VALUES ($1,$2,$3,$4,$5,$6::"PartyType",$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       RETURNING *`,
      [
        newId(), orgId, code, slug, body.name, body.type, body.phone || null, body.email || null, body.address || null,
        body.contactPerson || null, body.shopName || null, body.nid || null, body.area || null, body.district || null,
        body.customerType || null, Math.round((body.openingTaka ?? 0) * 100),
        body.openingIsPayable ?? body.type === "SUPPLIER",
        Math.round((body.creditLimitTaka ?? 0) * 100), body.isActive ?? true, body.notes || null, req.authUser.id,
      ]
    );
    await audit({ orgId, actorId: req.authUser.id, action: body.type === "SUPPLIER" ? "SUPPLIER_CREATE" : "CUSTOMER_CREATE", entityType: "PARTY", entityId: party.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "PARTY", entityId: party.id, action: "created" });
    return res.status(201).json({ ok: true, party: serialize(party) });
  })
);

partiesRouter.get(
  "/parties/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const party = await resolveParty(orgId, String(req.params.id));
    if (!party) throw notFound("Party not found");
    const partyId = party.id;
    const [sales, purchases, payments, unallocRecRow, unallocPayRow, unlinkedRetRow] = await Promise.all([
      query<any>(`SELECT * FROM "Sale" WHERE "organizationId" = $1 AND "customerId" = $2 ORDER BY "invoiceDate" DESC LIMIT 100`, [orgId, partyId]),
      query<any>(`SELECT * FROM "Purchase" WHERE "organizationId" = $1 AND "supplierId" = $2 ORDER BY "purchaseDate" DESC LIMIT 100`, [orgId, partyId]),
      query<any>(`SELECT * FROM "Payment" WHERE "organizationId" = $1 AND "partyId" = $2 ORDER BY "payDate" DESC LIMIT 100`, [orgId, partyId]),
      queryOne<{ sumUnalloc: number }>(
        `SELECT COALESCE(SUM(GREATEST(0, pay."amountPaisa" - COALESCE(al."alloc", 0))), 0) AS "sumUnalloc"
         FROM "Payment" pay
         LEFT JOIN (SELECT "paymentId", SUM("amountPaisa") AS "alloc" FROM "PaymentAllocation" GROUP BY "paymentId") al ON al."paymentId" = pay."id"
         WHERE pay."organizationId" = $1 AND pay."partyId" = $2 AND pay."direction" = 'RECEIPT'`,
        [orgId, partyId]
      ),
      queryOne<{ sumUnalloc: number }>(
        `SELECT COALESCE(SUM(GREATEST(0, pay."amountPaisa" - COALESCE(al."alloc", 0))), 0) AS "sumUnalloc"
         FROM "Payment" pay
         LEFT JOIN (SELECT "paymentId", SUM("amountPaisa") AS "alloc" FROM "PaymentAllocation" GROUP BY "paymentId") al ON al."paymentId" = pay."id"
         WHERE pay."organizationId" = $1 AND pay."partyId" = $2 AND pay."direction" = 'PAYMENT'`,
        [orgId, partyId]
      ),
      queryOne<{ sumCredit: number }>(
        `SELECT COALESCE(SUM(GREATEST(0, sr."amountPaisa" - COALESCE(rt."ref", 0))), 0) AS "sumCredit"
         FROM "SalesReturn" sr
         LEFT JOIN (SELECT "referenceId", SUM("amountPaisa") AS "ref" FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'SALES_RETURN' AND "direction" = -1 GROUP BY "referenceId") rt ON rt."referenceId" = sr."id"
         WHERE sr."organizationId" = $1 AND sr."customerId" = $2 AND sr."saleId" IS NULL`,
        [orgId, partyId]
      ),
    ]);
    const finalSalesDue = sales.filter((s) => s.status === "FINAL").reduce((a, s) => a + Number(s.duePaisa ?? 0), 0);
    const finalPurchasesDue = purchases.filter((p) => p.status === "FINAL").reduce((a, p) => a + Number(p.duePaisa ?? 0), 0);
    const receivablePaisa =
      (!party.openingIsPayable ? Number(party.openingPaisa ?? 0) : 0) +
      finalSalesDue -
      Number(unallocRecRow?.sumUnalloc ?? 0) -
      Number(unlinkedRetRow?.sumCredit ?? 0);
    const payablePaisa =
      (party.openingIsPayable ? Number(party.openingPaisa ?? 0) : 0) +
      finalPurchasesDue -
      Number(unallocPayRow?.sumUnalloc ?? 0);
    return res.json({
      party: serialize({ ...party, receivablePaisa, payablePaisa }),
      sales: serialize(sales),
      purchases: serialize(purchases),
      payments: serialize(payments),
    });
  })
);

partiesRouter.patch(
  "/parties/:id",
  requirePermission(canMutate),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const body = readInput(updatePartySchema, req.body);
    const existing = await resolveParty(orgId, String(req.params.id));
    if (!existing) throw notFound("Party not found");
    const id = existing.id;
    const nextSlug =
      body.name && body.name !== existing.name
        ? await nextUniquePartySlug(orgId, body.name, existing.code, id)
        : existing.slug || (await nextUniquePartySlug(orgId, existing.name, existing.code, id));

    const updated = await queryOne(
      `UPDATE "Party"
       SET "name" = COALESCE($1, "name"),
           "type" = COALESCE($2::"PartyType", "type"),
           "phone" = CASE WHEN $3::boolean THEN $4 ELSE "phone" END,
           "email" = CASE WHEN $5::boolean THEN $6 ELSE "email" END,
           "address" = CASE WHEN $7::boolean THEN $8 ELSE "address" END,
           "contactPerson" = CASE WHEN $9::boolean THEN $10 ELSE "contactPerson" END,
           "shopName" = CASE WHEN $11::boolean THEN $12 ELSE "shopName" END,
           "nid" = CASE WHEN $13::boolean THEN $14 ELSE "nid" END,
           "area" = CASE WHEN $15::boolean THEN $16 ELSE "area" END,
           "district" = CASE WHEN $17::boolean THEN $18 ELSE "district" END,
           "customerType" = CASE WHEN $19::boolean THEN $20 ELSE "customerType" END,
           "notes" = CASE WHEN $21::boolean THEN $22 ELSE "notes" END,
           "openingPaisa" = COALESCE($23, "openingPaisa"),
           "openingIsPayable" = COALESCE($24, "openingIsPayable"),
           "creditLimitPaisa" = COALESCE($25, "creditLimitPaisa"),
           "isActive" = COALESCE($26, "isActive"),
           "updatedById" = $27,
           "slug" = $28,
           "updatedAt" = CURRENT_TIMESTAMP
       WHERE "id" = $29
       RETURNING *`,
      [
        body.name ?? null,
        body.type ?? null,
        body.phone !== undefined, body.phone || null,
        body.email !== undefined, body.email || null,
        body.address !== undefined, body.address || null,
        body.contactPerson !== undefined, body.contactPerson || null,
        body.shopName !== undefined, body.shopName || null,
        body.nid !== undefined, body.nid || null,
        body.area !== undefined, body.area || null,
        body.district !== undefined, body.district || null,
        body.customerType !== undefined, body.customerType || null,
        body.notes !== undefined, body.notes || null,
        body.openingTaka !== undefined ? Math.round(body.openingTaka * 100) : null,
        body.openingIsPayable ?? null,
        body.creditLimitTaka !== undefined ? Math.round(body.creditLimitTaka * 100) : null,
        body.isActive ?? null,
        req.authUser.id,
        nextSlug,
        id,
      ]
    );
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "PARTY_UPDATE", entityType: "PARTY", entityId: id });
    realtime.emitDashboardUpdated({ orgId: req.authUser.orgId, entityType: "PARTY", entityId: id, action: "updated" });
    return res.json({ ok: true, party: serialize(updated) });
  })
);

partiesRouter.delete(
  "/parties/:id",
  requirePermissionKey([PERMISSION_KEYS.CUSTOMER_DELETE, PERMISSION_KEYS.SUPPLIER_DELETE]),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const existing = await resolveParty(orgId, String(req.params.id));
    if (!existing) throw notFound("Party not found");
    const id = existing.id;

    const [sales, purchases, payments, returns] = await Promise.all([
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "Sale" WHERE "organizationId" = $1 AND "customerId" = $2`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "Purchase" WHERE "organizationId" = $1 AND "supplierId" = $2`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "Payment" WHERE "organizationId" = $1 AND "partyId" = $2`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "SalesReturn" WHERE "organizationId" = $1 AND "customerId" = $2`, [orgId, id]),
    ]);

    if ((sales?.cnt ?? 0) > 0 || (purchases?.cnt ?? 0) > 0 || (payments?.cnt ?? 0) > 0 || (returns?.cnt ?? 0) > 0) {
      await query(`UPDATE "Party" SET "isActive" = false, "updatedById" = $1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2`, [req.authUser.id, id]);
      await audit({ orgId, actorId: req.authUser.id, action: "PARTY_ARCHIVE", entityType: "PARTY", entityId: id });
      realtime.emitDashboardUpdated({ orgId, entityType: "PARTY", entityId: id, action: "updated" });
      return res.json({ ok: true, archived: true });
    }

    await query(`DELETE FROM "Party" WHERE "id" = $1`, [id]);
    await audit({ orgId, actorId: req.authUser.id, action: "PARTY_DELETE", entityType: "PARTY", entityId: id });
    realtime.emitDashboardUpdated({ orgId, entityType: "PARTY", entityId: id, action: "deleted" });
    return res.json({ ok: true, deleted: true });
  })
);

partiesRouter.get(
  "/customers/:id/profile",
  requireAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const party = await resolveParty(orgId, String(req.params.id));
    if (!party) throw notFound("Customer not found");
    const id = party.id;

    const [sales, saleItems, unallocRecRow, unlinkedRetRow] = await Promise.all([
      query<any>(`SELECT * FROM "Sale" WHERE "organizationId" = $1 AND "customerId" = $2 AND "status" = 'FINAL' ORDER BY "invoiceDate" DESC`, [orgId, id]),
      query<{ saleId: string; productId: string; productName: string; baseKg: number; lineTotalPaisa: number }>(
        `SELECT si."saleId", si."productId", p."nameEn" AS "productName", si."baseKg", si."lineTotalPaisa"
         FROM "SaleItem" si
         JOIN "Sale" s ON s."id" = si."saleId"
         JOIN "Product" p ON p."id" = si."productId"
         WHERE s."organizationId" = $1 AND s."customerId" = $2 AND s."status" = 'FINAL'`,
        [orgId, id]
      ),
      queryOne<{ unallocPaisa: number }>(
        `SELECT COALESCE(SUM(GREATEST(0, pay."amountPaisa" - COALESCE(al."allocPaisa", 0))), 0) AS "unallocPaisa"
         FROM "Payment" pay
         LEFT JOIN (SELECT "paymentId", SUM("amountPaisa") AS "allocPaisa" FROM "PaymentAllocation" GROUP BY "paymentId") al ON al."paymentId" = pay."id"
         WHERE pay."organizationId" = $1 AND pay."partyId" = $2 AND pay."direction" = 'RECEIPT'`,
        [orgId, id]
      ),
      queryOne<{ creditPaisa: number }>(
        `SELECT COALESCE(SUM(GREATEST(0, sr."amountPaisa" - COALESCE(rt."refundedPaisa", 0))), 0) AS "creditPaisa"
         FROM "SalesReturn" sr
         LEFT JOIN (
           SELECT "referenceId", SUM("amountPaisa") AS "refundedPaisa"
           FROM "AccountTransaction"
           WHERE "organizationId" = $1 AND "referenceType" = 'SALES_RETURN' AND "direction" = -1
           GROUP BY "referenceId"
         ) rt ON rt."referenceId" = sr."id"
         WHERE sr."organizationId" = $1 AND sr."customerId" = $2 AND sr."saleId" IS NULL`,
        [orgId, id]
      ),
    ]);

    const itemsBySale = new Map<string, typeof saleItems>();
    for (const it of saleItems) {
      const list = itemsBySale.get(it.saleId) ?? [];
      list.push(it);
      itemsBySale.set(it.saleId, list);
    }

    const rows: TxRow[] = sales.map((s) => ({
      date: new Date(s.invoiceDate),
      valuePaisa: Number(s.totalPaisa),
      qtyKg: (itemsBySale.get(s.id) ?? []).reduce((a, it) => a + Number(it.baseKg), 0),
    }));
    const summary = summarize(rows);
    const monthly = monthlySeries(rows, 12);
    const g3 = trailingComparison(rows, 3);
    const g6 = trailingComparison(rows, 6);
    const g12 = trailingComparison(rows, 12);

    const mixMap = new Map<string, { productId: string; name: string; qtyKg: number; valuePaisa: number }>();
    for (const it of saleItems) {
      const cur = mixMap.get(it.productId) ?? { productId: it.productId, name: it.productName, qtyKg: 0, valuePaisa: 0 };
      cur.qtyKg += Number(it.baseKg);
      cur.valuePaisa += Number(it.lineTotalPaisa);
      mixMap.set(it.productId, cur);
    }

    const segment = segmentCustomer({
      orders: summary.orders,
      totalValuePaisa: summary.totalValuePaisa,
      firstDate: summary.firstDate ?? new Date(),
      lastDate: summary.lastDate ?? new Date(),
      last3Value: g3.recent,
      prev3Value: g3.previous,
      highValuePaisa: 10_000_000,
    });

    return res.json({
      party: serialize(party),
      summary: serialize(summary),
      monthly,
      growth: { m3: g3.growth, m6: g6.growth, m12: g12.growth },
      productMix: [...mixMap.values()].sort((a, b) => b.valuePaisa - a.valuePaisa),
      segment,
      financials: {
        totalSales: summary.totalValuePaisa,
        totalPaid: sales.reduce((a, s) => a + Number(s.paidPaisa), 0) + Number(unallocRecRow?.unallocPaisa ?? 0),
        outstanding:
          (!party.openingIsPayable ? Number(party.openingPaisa ?? 0) : 0) +
          sales.reduce((a, s) => a + Number(s.duePaisa), 0) -
          Number(unallocRecRow?.unallocPaisa ?? 0) -
          Number(unlinkedRetRow?.creditPaisa ?? 0),
      },
      history: sales.map((s) => ({
        id: s.id,
        invoiceNo: s.invoiceNo,
        date: typeof s.invoiceDate === "string" ? s.invoiceDate : new Date(s.invoiceDate).toISOString(),
        totalPaisa: Number(s.totalPaisa),
        duePaisa: Number(s.duePaisa),
      })),
    });
  })
);
