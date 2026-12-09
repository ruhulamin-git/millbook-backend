import { Router } from "express";
import { randomUUID } from "crypto";
import { newId, query, queryOne, withTransaction, type DbClient } from "../../lib/db";
import { generateSalesInvoicePdf } from "../../lib/pdf";
import { readInput, returnInput, saleInput } from "../../domain/api-input";
import { getDateFilter } from "../../domain/date-filter";
import { invoiceNumber } from "../../domain/invoice";
import { canCreateSale } from "../../domain/permissions";
import { voidDocumentSchema } from "../../domain/schemas";
import { toBaseKg } from "../../domain/units";
import { audit } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { assertDateUnlocked, businessDate, nonnegativePaisa, requireOrgAccount, requireOrgParty, requireOrgProducts } from "../../lib/guards";
import { writeMovement } from "../../lib/inventory";
import { serialize } from "../../lib/serialize";
import { requireAuth, requireOwner, requirePermission } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

export async function voidSaleTx(
  tx: DbClient,
  input: { orgId: string; saleId: string; userId: string; reason: string }
) {
  const sale = await queryOne<any>(`SELECT * FROM "Sale" WHERE "id" = $1 AND "organizationId" = $2`, [input.saleId, input.orgId], tx);
  if (!sale) throw notFound("Sale not found");
  if (sale.status === "VOID") throw new Error("Sale already voided");

  const items = await query<any>(`SELECT * FROM "SaleItem" WHERE "saleId" = $1`, [sale.id], tx);
  for (const it of items) {
    const bal = await queryOne<{ qtyBaseKg: number; valuePaisa: number }>(
      `SELECT "qtyBaseKg","valuePaisa" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2`,
      [input.orgId, it.productId],
      tx
    );
    const avg = bal && Number(bal.qtyBaseKg) > 0 ? Math.round(Number(bal.valuePaisa) / Number(bal.qtyBaseKg)) : Number(it.unitCostPaisa);
    await writeMovement(tx, {
      orgId: input.orgId,
      productId: it.productId,
      qtyBaseKg: Number(it.baseKg),
      unitCostPaisa: avg,
      type: "REVERSAL",
      referenceType: "SALE_VOID",
      referenceId: sale.id,
      createdById: input.userId,
    });
  }
  if (Number(sale.paidPaisa) > 0 && sale.accountId) {
    await query(
      `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
       VALUES ($1,$2,$3,CURRENT_DATE,'REVERSAL',-1,$4,'SALE_VOID',$5,$6,$7)`,
      [newId(), input.orgId, sale.accountId, Number(sale.paidPaisa), sale.id, `Void reversal ${sale.invoiceNo}`, input.userId],
      tx
    );
  }
  await query(`UPDATE "Sale" SET "status" = 'VOID', "duePaisa" = 0, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`, [sale.id], tx);
  return { ...sale, items };
}

export const salesRouter = Router();

salesRouter.get(
  "/",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const conds = [`s."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];

    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`s."invoiceDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`s."invoiceDate" <= $${params.length}::date`); }
    if (q.customerId) { params.push(q.customerId); conds.push(`s."customerId" = $${params.length}`); }
    if (q.status) { params.push(q.status); conds.push(`s."status" = $${params.length}::"DocStatus"`); }
    params.push(Math.min(Number(q.limit) || 100, 500));

    const sales = await query<any>(
      `SELECT s.*, c."name" AS "customerName", c."code" AS "customerCode", c."slug" AS "customerSlug"
       FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId"
       WHERE ${conds.join(" AND ")}
       ORDER BY s."invoiceDate" DESC, s."createdAt" DESC
       LIMIT $${params.length}`,
      params
    );

    const ids = sales.map((s) => s.id);
    const items = ids.length
      ? await query<any>(
          `SELECT si.*, p."nameEn", p."code" FROM "SaleItem" si JOIN "Product" p ON p."id" = si."productId" WHERE si."saleId" = ANY($1::text[])`,
          [ids]
        )
      : [];
    const itemsMap = new Map<string, any[]>();
    for (const it of items) {
      const list = itemsMap.get(it.saleId) ?? [];
      list.push({ ...it, product: { id: it.productId, nameEn: it.nameEn, code: it.code } });
      itemsMap.set(it.saleId, list);
    }

    return res.json({
      sales: sales.map((s) =>
        serialize({
          ...s,
          customer: { id: s.customerId, slug: s.customerSlug, name: s.customerName, code: s.customerCode },
          items: itemsMap.get(s.id) ?? [],
        })
      ),
    });
  })
);

salesRouter.get(
  "/returns",
  requireAuth,
  asyncHandler(async (req, res) => {
    const returns = await query<any>(
      `SELECT sr.*, c."name" AS "customerName", s."invoiceNo"
       FROM "SalesReturn" sr
       LEFT JOIN "Party" c ON c."id" = sr."customerId"
       LEFT JOIN "Sale" s ON s."id" = sr."saleId"
       WHERE sr."organizationId" = $1
       ORDER BY sr."returnDate" DESC, sr."createdAt" DESC
       LIMIT 100`,
      [req.authUser.orgId]
    );
    return res.json({
      returns: returns.map((r) =>
        serialize({
          ...r,
          totalPaisa: Number(r.amountPaisa ?? 0),
          customer: r.customerName ? { id: r.customerId, name: r.customerName } : null,
          sale: r.invoiceNo ? { id: r.saleId, invoiceNo: r.invoiceNo } : null,
        })
      ),
    });
  })
);

salesRouter.post(
  "/returns",
  requirePermission(canCreateSale),
  asyncHandler(async (req, res) => {
    const data = readInput(returnInput, req.body);
    const orgId = req.authUser.orgId;
    const userId = req.authUser.id;
    const returnDate = businessDate(data.returnDate);
    await assertDateUnlocked(orgId, data.returnDate);
    const total = data.items.reduce((sum, it) => sum + nonnegativePaisa(it.amountTaka, "Return amount"), 0);

    const ret = await withTransaction(async (tx) => {
      await requireOrgProducts(tx, orgId, data.items.map((i) => i.productId));
      if (data.customerId) await requireOrgParty(tx, orgId, data.customerId);

      let sale: any = null;
      if (data.saleId) {
        sale = await queryOne<any>(`SELECT * FROM "Sale" WHERE "id" = $1 AND "organizationId" = $2 AND "status" = 'FINAL'`, [data.saleId, orgId], tx);
        if (!sale || (data.customerId && sale.customerId !== data.customerId)) throw new Error("Sale not found");
        const saleItems = await query<any>(`SELECT * FROM "SaleItem" WHERE "saleId" = $1`, [sale.id], tx);
        const priorItems = await query<{ productId: string; sumKg: number }>(
          `SELECT sri."productId", COALESCE(SUM(sri."baseKg"),0) AS "sumKg"
           FROM "SalesReturnItem" sri JOIN "SalesReturn" sr ON sr."id" = sri."salesReturnId"
           WHERE sr."organizationId" = $1 AND sr."saleId" = $2 GROUP BY sri."productId"`,
          [orgId, data.saleId],
          tx
        );
        const priorMap = new Map(priorItems.map((r) => [r.productId, Number(r.sumKg)]));
        for (const it of data.items) {
          const sold = saleItems.find((x) => x.productId === it.productId);
          if (!sold) throw new Error("Returned product was not on this invoice");
          if (it.qtyKg > Number(sold.baseKg) - (priorMap.get(it.productId) ?? 0) + 1e-9) throw new Error("Return quantity exceeds quantity sold");
        }
        const priorAgg = await queryOne<{ sumAmt: number }>(
          `SELECT COALESCE(SUM("amountPaisa"),0) AS "sumAmt" FROM "SalesReturn" WHERE "organizationId" = $1 AND "saleId" = $2`,
          [orgId, data.saleId],
          tx
        );
        if (total + Number(priorAgg?.sumAmt ?? 0) > Number(sale.totalPaisa)) throw new Error("Return amount exceeds invoice total");
      }

      const retId = newId();
      const created = await queryOne<any>(
        `INSERT INTO "SalesReturn" ("id","organizationId","customerId","saleId","returnDate","amountPaisa","reason","createdById","idempotencyKey")
         VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9) RETURNING *`,
        [retId, orgId, data.customerId || sale?.customerId || null, data.saleId || null, data.returnDate, total, data.reason ?? null, userId, data.idempotencyKey || randomUUID()],
        tx
      );

      for (const it of data.items) {
        const bal = await queryOne<{ qtyBaseKg: number; valuePaisa: number }>(
          `SELECT "qtyBaseKg","valuePaisa" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2`,
          [orgId, it.productId],
          tx
        );
        const avail = bal ? Number(bal.qtyBaseKg) : 0;
        const avg = avail > 0 && bal ? Math.round(Number(bal.valuePaisa) / avail) : 0;
        await query(
          `INSERT INTO "SalesReturnItem" ("id","salesReturnId","productId","baseKg","valuePaisa","unitCostPaisa") VALUES ($1,$2,$3,$4,$5,$6)`,
          [newId(), retId, it.productId, it.qtyKg, Math.round(it.amountTaka * 100), avg],
          tx
        );
        await writeMovement(tx, {
          orgId,
          productId: it.productId,
          qtyBaseKg: it.qtyKg,
          unitCostPaisa: avg,
          type: "RETURN_IN",
          referenceType: "SALES_RETURN",
          referenceId: retId,
          createdById: userId,
          moveDate: returnDate,
        });
      }
      if (sale) {
        const applied = Math.min(Number(sale.duePaisa), total);
        if (applied > 0) await query(`UPDATE "Sale" SET "duePaisa" = "duePaisa" - $1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2`, [applied, sale.id], tx);
      }
      return created;
    });

    await audit({ orgId, actorId: userId, action: "SALES_RETURN_CREATE", entityType: "SALES_RETURN", entityId: ret.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "SALE", entityId: ret.id, action: "updated" });
    realtime.emitStockUpdated({ orgId, productIds: data.items.map((i) => i.productId), reason: "RETURN_IN" });
    return res.status(201).json({ ok: true, salesReturn: serialize(ret) });
  })
);

salesRouter.get(
  "/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const sale = await queryOne<any>(
      `SELECT s.*, c."name" AS "customerName", c."phone" AS "customerPhone", c."address" AS "customerAddress", c."code" AS "customerCode", c."slug" AS "customerSlug"
       FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId"
       WHERE (s."id" = $1 OR LOWER(s."invoiceNo") = LOWER($1)) AND s."organizationId" = $2`,
      [String(req.params.id), req.authUser.orgId]
    );
    if (!sale) throw notFound("Sale not found");
    const items = await query<any>(
      `SELECT si.*, p."nameEn", p."code" FROM "SaleItem" si JOIN "Product" p ON p."id" = si."productId" WHERE si."saleId" = $1`,
      [sale.id]
    );
    return res.json({
      sale: serialize({
        ...sale,
        customer: {
          id: sale.customerId,
          slug: sale.customerSlug,
          name: sale.customerName,
          phone: sale.customerPhone,
          address: sale.customerAddress,
          code: sale.customerCode,
        },
        items: items.map((it) => ({ ...it, product: { id: it.productId, nameEn: it.nameEn, code: it.code } })),
      }),
    });
  })
);

salesRouter.post(
  "/",
  requirePermission(canCreateSale),
  asyncHandler(async (req, res) => {
    const data = readInput(saleInput, req.body);
    const orgId = req.authUser.orgId;
    const userId = req.authUser.id;
    businessDate(data.invoiceDate);
    await assertDateUnlocked(orgId, data.invoiceDate);
    nonnegativePaisa(data.invoiceDiscount ?? 0, "Invoice discount");
    nonnegativePaisa(data.paid ?? 0, "Paid amount");

    const createdAlerts: Array<{ id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string }> = [];

    const sale = await withTransaction(async (tx) => {
      const customer = await requireOrgParty(tx, orgId, data.customerId);
      await requireOrgAccount(tx, orgId, data.accountId);
      const productIds = [...new Set(data.items.map((i) => i.productId))];
      await requireOrgProducts(tx, orgId, productIds);

      const productRows = await query<{ id: string; bagKg: number | null; tracked: boolean; nameEn: string; code: string }>(
        `SELECT "id","bagKg","tracked","nameEn","code" FROM "Product" WHERE "organizationId" = $1 AND "id" = ANY($2::text[])`,
        [orgId, productIds],
        tx
      );
      const bagById = new Map(productRows.map((p) => [p.id, p.bagKg ? Number(p.bagKg) : 50]));
      const trackedById = new Map(productRows.map((p) => [p.id, p.tracked]));

      const year = new Date(data.invoiceDate).getFullYear();
      const seq = await queryOne<{ lastNumber: number }>(
        `INSERT INTO "InvoiceSequence" ("id","organizationId","year","lastNumber","updatedAt")
         VALUES ($1,$2,$3,1,CURRENT_TIMESTAMP)
         ON CONFLICT ("organizationId","year") DO UPDATE
           SET "lastNumber" = "InvoiceSequence"."lastNumber" + 1, "updatedAt" = CURRENT_TIMESTAMP
         RETURNING "lastNumber"`,
        [newId(), orgId, year],
        tx
      );
      const invNo = invoiceNumber(year, Number(seq?.lastNumber ?? 1));

      let subtotal = 0, itemDisc = 0, cogs = 0;
      const norm: Array<{ productId: string; qty: number; unitCode: string; baseKg: number; ratePaisa: number; disc: number; line: number; unitCost: number; tracked: boolean }> = [];

      for (const it of data.items) {
        const baseKg = toBaseKg(it.qty, it.unitCode, it.unitCode.toLowerCase() === "bag" ? bagById.get(it.productId) ?? 50 : undefined);
        const tracked = trackedById.get(it.productId) ?? true;
        const bal = tracked
          ? await queryOne<{ qtyBaseKg: number; valuePaisa: number }>(
              `SELECT "qtyBaseKg","valuePaisa" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2`,
              [orgId, it.productId],
              tx
            )
          : null;
        const avail = bal ? Number(bal.qtyBaseKg) : 0;
        if (tracked && baseKg > avail) throw new Error(`Insufficient stock for product (have ${avail} kg)`);
        const avgCost = tracked && avail > 0 ? Math.round(Number(bal!.valuePaisa) / avail) : 0;
        const ratePaisa = Math.round(it.ratePerKg * 100);
        const disc = Math.round((it.discountTaka ?? 0) * 100);
        const line = Math.round(baseKg * ratePaisa) - disc;
        if (line < 0) throw new Error("Line total cannot be negative");

        subtotal += Math.round(baseKg * ratePaisa);
        itemDisc += disc;
        cogs += Math.round(baseKg * avgCost);
        norm.push({ productId: it.productId, qty: it.qty, unitCode: it.unitCode, baseKg, ratePaisa, disc, line, unitCost: avgCost, tracked });

        if (avgCost > 0 && ratePaisa < avgCost) {
          const alert = await queryOne<any>(
            `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId")
             VALUES ($1,$2,'SALE_BELOW_COST','WARNING','Sale below cost',$3,'SALE',$4) RETURNING *`,
            [newId(), orgId, `Rate ৳${(ratePaisa / 100).toFixed(2)}/kg below avg cost ৳${(avgCost / 100).toFixed(2)}/kg.`, invNo],
            tx
          );
          if (alert) createdAlerts.push(alert);
        }
      }

      const invDisc = Math.round((data.invoiceDiscount ?? 0) * 100);
      const total = subtotal - itemDisc - invDisc;
      if (total < 0) throw new Error("Invoice total cannot be negative");
      const paid = Math.round((data.paid ?? 0) * 100);
      if (paid > total) throw new Error("Paid exceeds total");
      const due = total - paid;

      if (Number(customer.creditLimitPaisa) > 0) {
        const prior = await queryOne<{ sumDue: number }>(
          `SELECT COALESCE(SUM("duePaisa"),0) AS "sumDue" FROM "Sale" WHERE "organizationId" = $1 AND "customerId" = $2 AND "status" = 'FINAL'`,
          [orgId, data.customerId],
          tx
        );
        const outstanding = Number(prior?.sumDue ?? 0) + due;
        if (outstanding > Number(customer.creditLimitPaisa)) {
          const setting = await queryOne<{ value: string }>(`SELECT "value" FROM "AppSetting" WHERE "organizationId" = $1 AND "key" = 'CREDIT_CHECK'`, [orgId], tx);
          const alert = await queryOne<any>(
            `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId")
             VALUES ($1,$2,'CREDIT_LIMIT_EXCEEDED','WARNING','Customer credit limit exceeded',$3,'SALE',$4) RETURNING *`,
            [newId(), orgId, `${customer.name} outstanding exceeds credit limit.`, invNo],
            tx
          );
          if (alert) createdAlerts.push(alert);
          if ((setting?.value ?? "WARN") === "BLOCK") throw new Error(`Credit limit exceeded for ${customer.name}`);
        }
      }

      const saleId = newId();
      const created = await queryOne<any>(
        `INSERT INTO "Sale"
          ("id","organizationId","customerId","invoiceNo","invoiceDate","subtotalPaisa","discountPaisa","totalPaisa","paidPaisa","duePaisa","cogsPaisa","paymentMethod","accountId","notes","createdById","idempotencyKey")
         VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         RETURNING *`,
        [saleId, orgId, data.customerId, invNo, data.invoiceDate, subtotal, itemDisc + invDisc, total, paid, due, cogs, data.paymentMethod ?? null, data.accountId || null, data.notes ?? null, userId, data.idempotencyKey || randomUUID()],
        tx
      );

      for (const n of norm) {
        await query(
          `INSERT INTO "SaleItem" ("id","saleId","productId","qty","unitCode","baseKg","ratePerKgPaisa","discountPaisa","lineTotalPaisa","unitCostPaisa")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [newId(), saleId, n.productId, n.qty, n.unitCode, n.baseKg, n.ratePaisa, n.disc, n.line, n.unitCost],
          tx
        );
        if (n.tracked) {
          await writeMovement(tx, {
            orgId,
            productId: n.productId,
            qtyBaseKg: -n.baseKg,
            unitCostPaisa: n.unitCost,
            type: "SALE_OUT",
            referenceType: "SALE",
            referenceId: saleId,
            createdById: userId,
            moveDate: new Date(data.invoiceDate),
          });
        }
      }

      if (paid > 0 && data.accountId) {
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,'RECEIPT',1,$5,'SALE',$6,$7,$8)`,
          [newId(), orgId, data.accountId, data.invoiceDate, paid, saleId, `Receipt for ${invNo}`, userId],
          tx
        );
      }
      return { ...created, customer };
    });

    await audit({ orgId, actorId: userId, action: "SALE_CREATE", entityType: "SALE", entityId: sale.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "SALE", entityId: sale.id, action: "created" });
    realtime.emitStockUpdated({ orgId, productIds: data.items.map((i) => i.productId), reason: "SALE_OUT" });
    for (const a of createdAlerts) realtime.emitAlertCreated({ orgId, alertId: a.id, type: a.type, severity: a.severity, title: a.title, message: a.message });
    return res.status(201).json({ ok: true, sale: serialize(sale) });
  })
);

salesRouter.post(
  "/:id/void",
  requireOwner,
  asyncHandler(async (req, res) => {
    const body = readInput(voidDocumentSchema, req.body);
    const orgId = req.authUser.orgId;
    const sale = await withTransaction((tx) => voidSaleTx(tx, { orgId, saleId: String(req.params.id), userId: req.authUser.id, reason: body.reason }));
    await audit({ orgId, actorId: req.authUser.id, action: "VOID", entityType: "SALE", entityId: sale.id, reason: body.reason });
    realtime.emitDashboardUpdated({ orgId, entityType: "SALE", entityId: sale.id, action: "voided" });
    realtime.emitStockUpdated({ orgId, productIds: sale.items.map((i: any) => i.productId), reason: "SALE_VOID" });
    return res.json({ ok: true, id: sale.id });
  })
);

salesRouter.get(
  "/:id/pdf",
  requireAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const sale = await queryOne<any>(
      `SELECT s.*, c."name" AS "customerName", c."phone" AS "customerPhone", c."address" AS "customerAddress"
       FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId"
       WHERE (s."id" = $1 OR LOWER(s."invoiceNo") = LOWER($1)) AND s."organizationId" = $2`,
      [String(req.params.id), orgId]
    );
    if (!sale) throw notFound("Sale not found");
    const [items, org] = await Promise.all([
      query<any>(
        `SELECT si.*, p."nameEn", p."code"
         FROM "SaleItem" si JOIN "Product" p ON p."id" = si."productId"
         WHERE si."saleId" = $1`,
        [sale.id]
      ),
      queryOne<{ name: string; address: string | null; phone: string | null }>(
        `SELECT "name","address","phone" FROM "Organization" WHERE "id" = $1`,
        [orgId]
      ),
    ]);

    const pdfBuffer = await generateSalesInvoicePdf({
      org: { name: org?.name ?? "MillBooks Flour Mill", address: org?.address, phone: org?.phone },
      sale: {
        invoiceNo: sale.invoiceNo,
        invoiceDate: String(sale.invoiceDate).slice(0, 10),
        status: sale.status,
        subtotalPaisa: Number(sale.subtotalPaisa ?? 0),
        discountPaisa: Number(sale.discountPaisa ?? 0),
        totalPaisa: Number(sale.totalPaisa ?? 0),
        paidPaisa: Number(sale.paidPaisa ?? 0),
        duePaisa: Number(sale.duePaisa ?? 0),
        paymentMethod: sale.paymentMethod,
        notes: sale.notes,
        customerName: sale.customerName,
        customerPhone: sale.customerPhone,
        customerAddress: sale.customerAddress,
      },
      items: items.map((it) => ({
        nameEn: it.nameEn,
        code: it.code,
        qty: Number(it.qty ?? 0),
        unitCode: it.unitCode,
        baseKg: Number(it.baseKg ?? 0),
        ratePerKgPaisa: Number(it.ratePerKgPaisa ?? 0),
        lineTotalPaisa: Number(it.lineTotalPaisa ?? 0),
      })),
    });

    await audit({ orgId, actorId: req.authUser.id, action: "EXPORT_GENERATE", entityType: "INVOICE_PDF", entityId: sale.id });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${sale.invoiceNo}.pdf"`);
    return res.send(pdfBuffer);
  })
);
