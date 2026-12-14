import { Router } from "express";
import { randomUUID } from "crypto";
import { newId, query, queryOne, withTransaction, type DbClient } from "../../lib/db";
import { expenseInput, paymentInput, readInput, transferInput } from "../../domain/api-input";
import { getDateFilter } from "../../domain/date-filter";
import { canCreateExpense, canCreatePayment, canManageAccounts, canManageSalaries, canReconcile, canViewOverheads, PERMISSION_KEYS } from "../../domain/permissions";
import { createAccountSchema, createSalarySchema, paySalarySchema, reconciliationSchema, updateAccountSchema, updateExpenseSchema, updatePaymentSchema, updateSalarySchema } from "../../domain/schemas";
import { audit } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { assertDateUnlocked, businessDate, positivePaisa, requireOrgAccount, requireOrgParty } from "../../lib/guards";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";
import { generatePaymentReceiptPdf } from "../../lib/pdf";

export async function deletePaymentTx(tx: DbClient, input: { orgId: string; paymentId: string }) {
  const pay = await queryOne<any>(
    `SELECT * FROM "Payment" WHERE "id" = $1 AND "organizationId" = $2 FOR UPDATE`,
    [input.paymentId, input.orgId],
    tx
  );
  if (!pay) throw notFound("Payment not found");
  await assertDateUnlocked(input.orgId, String(pay.payDate).slice(0, 10), true, tx);

  const allocations = await query<{ saleId: string | null; purchaseId: string | null; amountPaisa: number }>(
    `SELECT "saleId", "purchaseId", "amountPaisa" FROM "PaymentAllocation" WHERE "paymentId" = $1`,
    [pay.id],
    tx
  );
  for (const a of allocations) {
    const amt = Number(a.amountPaisa);
    if (amt <= 0) continue;
    if (a.saleId) {
      const retAgg = await queryOne<{ sumAmt: number }>(
        `SELECT COALESCE(SUM("amountPaisa"), 0) AS "sumAmt" FROM "SalesReturn" WHERE "organizationId" = $1 AND "saleId" = $2`,
        [input.orgId, a.saleId],
        tx
      );
      const returnedPaisa = Number(retAgg?.sumAmt ?? 0);
      await query(
        `UPDATE "Sale"
         SET "paidPaisa" = GREATEST(0, "paidPaisa" - $1),
             "duePaisa" = LEAST(GREATEST(0, "totalPaisa" - $4 - GREATEST(0, "paidPaisa" - $1)), "duePaisa" + $1),
             "updatedAt" = CURRENT_TIMESTAMP
         WHERE "id" = $2 AND "organizationId" = $3 AND "status" = 'FINAL'`,
        [amt, a.saleId, input.orgId, returnedPaisa],
        tx
      );
    }
    if (a.purchaseId) {
      await query(
        `UPDATE "Purchase"
         SET "paidPaisa" = GREATEST(0, "paidPaisa" - $1),
             "duePaisa" = LEAST("totalPaisa" - GREATEST(0, "paidPaisa" - $1), "duePaisa" + $1),
             "updatedAt" = CURRENT_TIMESTAMP
         WHERE "id" = $2 AND "organizationId" = $3 AND "status" = 'FINAL'`,
        [amt, a.purchaseId, input.orgId],
        tx
      );
    }
  }

  await query(`DELETE FROM "PaymentAllocation" WHERE "paymentId" = $1`, [pay.id], tx);
  await query(
    `DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'PAYMENT' AND "referenceId" = $2`,
    [input.orgId, pay.id],
    tx
  );
  await query(`DELETE FROM "Payment" WHERE "id" = $1 AND "organizationId" = $2`, [pay.id, input.orgId], tx);
  return pay;
}

export const financeRouter = Router();

async function computePartyBalancesMap(
  orgId: string,
  partyIds: string[]
): Promise<Map<string, { receivablePaisa: number; payablePaisa: number }>> {
  const uniqueIds = Array.from(new Set(partyIds.filter(Boolean)));
  const map = new Map<string, { receivablePaisa: number; payablePaisa: number }>();
  if (uniqueIds.length === 0) return map;

  const [partyRows, saleDueRows, purchDueRows, unallocRows, unlinkedRetRows] = await Promise.all([
    query<{ id: string; openingPaisa: number; openingIsPayable: boolean }>(
      `SELECT "id", COALESCE("openingPaisa", 0) AS "openingPaisa", COALESCE("openingIsPayable", false) AS "openingIsPayable"
       FROM "Party" WHERE "organizationId" = $1 AND "id" = ANY($2::text[])`,
      [orgId, uniqueIds]
    ),
    query<{ partyId: string; due: number }>(
      `SELECT "customerId" AS "partyId", COALESCE(SUM("duePaisa"), 0) AS "due"
       FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "customerId" = ANY($2::text[])
       GROUP BY "customerId"`,
      [orgId, uniqueIds]
    ),
    query<{ partyId: string; due: number }>(
      `SELECT "supplierId" AS "partyId", COALESCE(SUM("duePaisa"), 0) AS "due"
       FROM "Purchase" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "supplierId" = ANY($2::text[])
       GROUP BY "supplierId"`,
      [orgId, uniqueIds]
    ),
    query<{ partyId: string; direction: string; unalloc: number }>(
      `SELECT p."partyId", p."direction",
              COALESCE(SUM(GREATEST(0, p."amountPaisa" - COALESCE(pa."alloc", 0))), 0) AS "unalloc"
       FROM "Payment" p
       LEFT JOIN (SELECT "paymentId", SUM("amountPaisa") AS "alloc" FROM "PaymentAllocation" GROUP BY "paymentId") pa
         ON pa."paymentId" = p."id"
       WHERE p."organizationId" = $1 AND p."partyId" = ANY($2::text[])
       GROUP BY p."partyId", p."direction"`,
      [orgId, uniqueIds]
    ),
    query<{ partyId: string; credit: number }>(
      `SELECT sr."customerId" AS "partyId",
              COALESCE(SUM(GREATEST(0, sr."amountPaisa" - COALESCE(rt."refundedPaisa", 0))), 0) AS "credit"
       FROM "SalesReturn" sr
       LEFT JOIN (
         SELECT "referenceId", SUM("amountPaisa") AS "refundedPaisa"
         FROM "AccountTransaction"
         WHERE "organizationId" = $1 AND "referenceType" = 'SALES_RETURN' AND "direction" = -1
         GROUP BY "referenceId"
       ) rt ON rt."referenceId" = sr."id"
       WHERE sr."organizationId" = $1 AND sr."saleId" IS NULL AND sr."customerId" = ANY($2::text[])
       GROUP BY sr."customerId"`,
      [orgId, uniqueIds]
    ),
  ]);

  const saleDueBy = new Map(saleDueRows.map((r) => [r.partyId, Number(r.due || 0)]));
  const purchDueBy = new Map(purchDueRows.map((r) => [r.partyId, Number(r.due || 0)]));
  const unallocReceiptBy = new Map<string, number>();
  const unallocPayBy = new Map<string, number>();
  for (const r of unallocRows) {
    if (r.direction === "RECEIPT") unallocReceiptBy.set(r.partyId, Number(r.unalloc || 0));
    else if (r.direction === "PAYMENT") unallocPayBy.set(r.partyId, Number(r.unalloc || 0));
  }
  const unlinkedRetBy = new Map(unlinkedRetRows.map((r) => [r.partyId, Number(r.credit || 0)]));

  for (const pt of partyRows) {
    const opening = Number(pt.openingPaisa || 0);
    const openingRecv = !pt.openingIsPayable ? opening : 0;
    const openingPay = pt.openingIsPayable ? opening : 0;
    const receivablePaisa = Math.max(
      0,
      openingRecv + (saleDueBy.get(pt.id) ?? 0) - (unallocReceiptBy.get(pt.id) ?? 0) - (unlinkedRetBy.get(pt.id) ?? 0)
    );
    const payablePaisa = Math.max(
      0,
      openingPay + (purchDueBy.get(pt.id) ?? 0) - (unallocPayBy.get(pt.id) ?? 0)
    );
    map.set(pt.id, { receivablePaisa, payablePaisa });
  }
  return map;
}

financeRouter.get(
  "/payments",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 100, 500);
    const conds = [`p."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];

    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`p."payDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`p."payDate" <= $${params.length}::date`); }
    if (q.direction && q.direction !== "ALL") { params.push(q.direction); conds.push(`p."direction" = $${params.length}`); }
    if (q.partyId) { params.push(q.partyId); conds.push(`p."partyId" = $${params.length}`); }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(pt."name" ILIKE ${s} OR pt."code" ILIKE ${s} OR COALESCE(p."reference",'') ILIKE ${s} OR COALESCE(p."method",'') ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT p.*, pt."name" AS "partyName", pt."code" AS "partyCode", pt."slug" AS "partySlug", pt."type" AS "partyType"
         FROM "Payment" p JOIN "Party" pt ON pt."id" = p."partyId"
         WHERE ${conds.join(" AND ")}
         ORDER BY p."payDate" DESC, p."createdAt" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM "Payment" p JOIN "Party" pt ON pt."id" = p."partyId" WHERE ${conds.join(" AND ")}`,
        countParams
      ),
      queryOne<{ receiptsPaisa: number; payoutsPaisa: number; totalCount: number }>(
        `SELECT COALESCE(SUM(CASE WHEN p."direction" = 'RECEIPT' THEN p."amountPaisa" ELSE 0 END), 0) AS "receiptsPaisa",
                COALESCE(SUM(CASE WHEN p."direction" = 'PAYMENT' THEN p."amountPaisa" ELSE 0 END), 0) AS "payoutsPaisa",
                COUNT(*)::int AS "totalCount"
         FROM "Payment" p JOIN "Party" pt ON pt."id" = p."partyId"
         WHERE ${conds.join(" AND ")}`,
        countParams
      ),
    ]);
    const balanceMap = await computePartyBalancesMap(
      req.authUser.orgId,
      rows.map((p) => String(p.partyId))
    );
    const receiptsPaisa = Number(summaryRow?.receiptsPaisa ?? 0);
    const payoutsPaisa = Number(summaryRow?.payoutsPaisa ?? 0);
    return res.json({
      payments: rows.map((p) => {
        const bal = balanceMap.get(String(p.partyId)) ?? { receivablePaisa: 0, payablePaisa: 0 };
        const partyBalancePaisa = p.direction === "RECEIPT" ? bal.receivablePaisa : bal.payablePaisa;
        return serialize({
          ...p,
          partyReceivablePaisa: bal.receivablePaisa,
          partyPayablePaisa: bal.payablePaisa,
          partyBalancePaisa,
          party: { id: p.partyId, slug: p.partySlug, name: p.partyName, code: p.partyCode, type: p.partyType },
        });
      }),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
      summary: {
        receiptsPaisa,
        payoutsPaisa,
        netPaisa: receiptsPaisa - payoutsPaisa,
        totalCount: Number(summaryRow?.totalCount ?? 0),
      },
    });
  })
);

financeRouter.get(
  "/payments/:id/pdf",
  requireAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const pay = await queryOne<any>(
      `SELECT p.*,
              pt."name" AS "partyName", pt."code" AS "partyCode", pt."phone" AS "partyPhone", pt."address" AS "partyAddress",
              fa."name" AS "accountName"
       FROM "Payment" p
       JOIN "Party" pt ON pt."id" = p."partyId"
       LEFT JOIN "FinancialAccount" fa ON fa."id" = p."accountId"
       WHERE p."id" = $1 AND p."organizationId" = $2`,
      [String(req.params.id), orgId]
    );
    if (!pay) throw notFound("Payment record not found");

    const [org, allocRows, partyBalMap] = await Promise.all([
      queryOne<{ name: string; address: string | null; phone: string | null }>(
        `SELECT "name","address","phone" FROM "Organization" WHERE "id" = $1`,
        [orgId]
      ),
      query<{ amountPaisa: number; invoiceNo: string | null; purchaseRef: string | null; purchaseId: string | null }>(
        `SELECT pa."amountPaisa", s."invoiceNo", p."refNumber" AS "purchaseRef", pa."purchaseId"
         FROM "PaymentAllocation" pa
         LEFT JOIN "Sale" s ON s."id" = pa."saleId"
         LEFT JOIN "Purchase" p ON p."id" = pa."purchaseId"
         WHERE pa."paymentId" = $1`,
        [pay.id]
      ),
      computePartyBalancesMap(orgId, [String(pay.partyId)]),
    ]);

    const bal = partyBalMap.get(String(pay.partyId)) ?? { receivablePaisa: 0, payablePaisa: 0 };
    const remainingBalancePaisa = pay.direction === "RECEIPT" ? bal.receivablePaisa : bal.payablePaisa;

    const pdfBuffer = await generatePaymentReceiptPdf({
      org: { name: org?.name ?? "MillBooks Flour Mill", address: org?.address, phone: org?.phone },
      payment: {
        id: pay.id,
        payDate: String(pay.payDate).slice(0, 10),
        direction: pay.direction,
        amountPaisa: Number(pay.amountPaisa ?? 0),
        remainingBalancePaisa,
        method: pay.method ?? "Cash",
        reference: pay.reference,
        notes: pay.notes,
        accountName: pay.accountName,
        partyName: pay.partyName,
        partyPhone: pay.partyPhone,
        partyAddress: pay.partyAddress,
        partyCode: pay.partyCode,
        allocations: allocRows.map((a) => ({
          docNo: a.invoiceNo || a.purchaseRef || (a.purchaseId ? `PUR-${a.purchaseId.slice(0, 8).toUpperCase()}` : "Account Balance"),
          amountPaisa: Number(a.amountPaisa ?? 0),
        })),
      },
    });

    const prefix = pay.direction === "RECEIPT" ? "receipt" : "voucher";
    const filename = `${prefix}-${String(pay.id).slice(0, 8).toUpperCase()}.pdf`;
    await audit({ orgId, actorId: req.authUser.id, action: "EXPORT_GENERATE", entityType: "PAYMENT_PDF", entityId: pay.id });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    return res.send(pdfBuffer);
  })
);

financeRouter.post(
  "/payments",
  requirePermission(canCreatePayment),
  asyncHandler(async (req, res) => {
    const data = readInput(paymentInput, req.body);
    const orgId = req.authUser.orgId;
    const userId = req.authUser.id;
    const amt = positivePaisa(data.amount);
    businessDate(data.payDate);
    if (data.saleId && data.purchaseId) throw new Error("Allocate to either a sale or a purchase, not both");
    if (!data.accountId) {
      throw new Error("Please select a Cash/Bank account so balances stay synchronized");
    }
    await assertDateUnlocked(orgId, data.payDate);

    const pay = await withTransaction(async (tx) => {
      const party = await requireOrgParty(tx, orgId, data.partyId, true);
      if (data.direction === "RECEIPT" && party.type === "SUPPLIER") {
        throw new Error("Cannot log a Customer Receipt against a Supplier-only party");
      }
      if (data.direction === "PAYMENT" && party.type === "CUSTOMER") {
        throw new Error("Cannot log a Supplier Payment against a Customer-only party");
      }
      await requireOrgAccount(tx, orgId, data.accountId);

      if (data.saleId) {
        if (data.direction !== "RECEIPT") throw new Error("Only customer receipts can be allocated to sales");
        const upd = await queryOne(
          `UPDATE "Sale" SET "paidPaisa" = "paidPaisa" + $1, "duePaisa" = "duePaisa" - $1, "updatedAt" = CURRENT_TIMESTAMP
           WHERE "id" = $2 AND "organizationId" = $3 AND "customerId" = $4 AND "status" = 'FINAL' AND "duePaisa" >= $1
           RETURNING "id"`,
          [amt, data.saleId, orgId, data.partyId],
          tx
        );
        if (!upd) throw new Error("Invoice not found or payment exceeds unpaid balance");
      }
      if (data.purchaseId) {
        if (data.direction !== "PAYMENT") throw new Error("Only supplier payments can be allocated to purchases");
        const upd = await queryOne(
          `UPDATE "Purchase" SET "paidPaisa" = "paidPaisa" + $1, "duePaisa" = "duePaisa" - $1, "updatedAt" = CURRENT_TIMESTAMP
           WHERE "id" = $2 AND "organizationId" = $3 AND "supplierId" = $4 AND "status" = 'FINAL' AND "duePaisa" >= $1
           RETURNING "id"`,
          [amt, data.purchaseId, orgId, data.partyId],
          tx
        );
        if (!upd) throw new Error("Purchase not found or payment exceeds unpaid balance");
      }

      const payId = newId();
      const created = await queryOne<any>(
        `INSERT INTO "Payment" ("id","organizationId","partyId","payDate","direction","amountPaisa","method","accountId","reference","notes","createdById","idempotencyKey")
         VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
        [payId, orgId, data.partyId, data.payDate, data.direction, amt, data.method ?? "Cash", data.accountId || null, data.reference ?? null, data.notes ?? null, userId, data.idempotencyKey || randomUUID()],
        tx
      );

      if (data.saleId) {
        await query(`INSERT INTO "PaymentAllocation" ("id","paymentId","saleId","amountPaisa") VALUES ($1,$2,$3,$4)`, [newId(), payId, data.saleId, amt], tx);
      } else if (data.purchaseId) {
        await query(`INSERT INTO "PaymentAllocation" ("id","paymentId","purchaseId","amountPaisa") VALUES ($1,$2,$3,$4)`, [newId(), payId, data.purchaseId, amt], tx);
      } else {
        let remaining = amt;
        if (data.direction === "RECEIPT") {
          const openSales = await query<{ id: string; duePaisa: number }>(
            `SELECT "id","duePaisa" FROM "Sale" WHERE "organizationId" = $1 AND "customerId" = $2 AND "status" = 'FINAL' AND "duePaisa" > 0 ORDER BY "invoiceDate" ASC`,
            [orgId, data.partyId],
            tx
          );
          for (const s of openSales) {
            if (remaining <= 0) break;
            const take = Math.min(remaining, Number(s.duePaisa));
            if (take <= 0) continue;
            const upd = await queryOne(
              `UPDATE "Sale" SET "paidPaisa" = "paidPaisa" + $1, "duePaisa" = "duePaisa" - $1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2 AND "duePaisa" >= $1 RETURNING "id"`,
              [take, s.id],
              tx
            );
            if (upd) {
              await query(`INSERT INTO "PaymentAllocation" ("id","paymentId","saleId","amountPaisa") VALUES ($1,$2,$3,$4)`, [newId(), payId, s.id, take], tx);
              remaining -= take;
            }
          }
        } else {
          const openPurchases = await query<{ id: string; duePaisa: number }>(
            `SELECT "id","duePaisa" FROM "Purchase" WHERE "organizationId" = $1 AND "supplierId" = $2 AND "status" = 'FINAL' AND "duePaisa" > 0 ORDER BY "purchaseDate" ASC`,
            [orgId, data.partyId],
            tx
          );
          for (const p of openPurchases) {
            if (remaining <= 0) break;
            const take = Math.min(remaining, Number(p.duePaisa));
            if (take <= 0) continue;
            const upd = await queryOne(
              `UPDATE "Purchase" SET "paidPaisa" = "paidPaisa" + $1, "duePaisa" = "duePaisa" - $1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2 AND "duePaisa" >= $1 RETURNING "id"`,
              [take, p.id],
              tx
            );
            if (upd) {
              await query(`INSERT INTO "PaymentAllocation" ("id","paymentId","purchaseId","amountPaisa") VALUES ($1,$2,$3,$4)`, [newId(), payId, p.id, take], tx);
              remaining -= take;
            }
          }
        }
      }

      if (data.accountId) {
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,$5::"AccountTxnType",$6,$7,'PAYMENT',$8,$9,$10)`,
          [newId(), orgId, data.accountId, data.payDate, data.direction === "RECEIPT" ? "RECEIPT" : "PAYMENT", data.direction === "RECEIPT" ? 1 : -1, amt, payId, `${data.direction} ${data.reference ?? ""}`.trim(), userId],
          tx
        );
      }
      return created;
    });

    await audit({ orgId, actorId: userId, action: "PAYMENT_CREATE", entityType: "PAYMENT", entityId: pay.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "PAYMENT", entityId: pay.id, action: "created" });
    return res.status(201).json({ ok: true, payment: serialize(pay) });
  })
);

financeRouter.patch(
  "/payments/:id",
  requirePermissionKey(PERMISSION_KEYS.PAYMENT_EDIT),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const body = readInput(updatePaymentSchema, req.body);

    const updated = await withTransaction(async (tx) => {
      const existing = await queryOne<any>(`SELECT * FROM "Payment" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId], tx);
      if (!existing) throw notFound("Payment not found");
      await assertDateUnlocked(orgId, String(existing.payDate).slice(0, 10));
      if (body.payDate) {
        businessDate(body.payDate);
        await assertDateUnlocked(orgId, body.payDate);
      }

      const nextDate = body.payDate ?? String(existing.payDate).slice(0, 10);
      const nextRef = body.reference !== undefined ? body.reference?.trim() || null : existing.reference;
      const saved = await queryOne<any>(
        `UPDATE "Payment"
         SET "payDate" = $1::date,
             "method" = COALESCE($2, "method"),
             "reference" = $3,
             "notes" = CASE WHEN $4::boolean THEN $5 ELSE "notes" END
         WHERE "id" = $6 AND "organizationId" = $7
         RETURNING *`,
        [nextDate, body.method ?? null, nextRef, body.notes !== undefined, body.notes?.trim() || null, id, orgId],
        tx
      );
      await query(
        `UPDATE "AccountTransaction"
         SET "txnDate" = $1::date, "description" = $2
         WHERE "organizationId" = $3 AND "referenceType" = 'PAYMENT' AND "referenceId" = $4`,
        [nextDate, `${existing.direction} ${nextRef ?? ""}`.trim(), orgId, id],
        tx
      );
      return saved;
    });

    await audit({ orgId, actorId: req.authUser.id, action: "PAYMENT_UPDATE", entityType: "PAYMENT", entityId: id });
    realtime.emitDashboardUpdated({ orgId, entityType: "PAYMENT", entityId: id, action: "updated" });
    return res.json({ ok: true, payment: serialize(updated) });
  })
);

financeRouter.delete(
  "/payments/:id",
  requirePermissionKey(PERMISSION_KEYS.PAYMENT_DELETE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;

    const existing = await withTransaction((tx) => deletePaymentTx(tx, { orgId, paymentId: id }));

    await audit({ orgId, actorId: req.authUser.id, action: "PAYMENT_DELETE", entityType: "PAYMENT", entityId: id, oldJson: serialize(existing) });
    realtime.emitDashboardUpdated({ orgId, entityType: "PAYMENT", entityId: id, action: "deleted" });
    return res.json({ ok: true, id });
  })
);

financeRouter.get(
  "/expenses",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 150, 500);
    const conds = [`e."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];

    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`e."expenseDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`e."expenseDate" <= $${params.length}::date`); }
    if (q.categoryId && q.categoryId !== "ALL") { params.push(q.categoryId); conds.push(`e."categoryId" = $${params.length}`); }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(e."description" ILIKE ${s} OR COALESCE(e."vendor",'') ILIKE ${s} OR COALESCE(e."reference",'') ILIKE ${s} OR c."name" ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT e.*, c."name" AS "catName", c."pnlGroup" AS "catGroup", c."code" AS "catCode",
                fa."name" AS "accountName"
         FROM "Expense" e
         JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
         LEFT JOIN "FinancialAccount" fa ON fa."id" = e."accountId"
         WHERE ${conds.join(" AND ")}
         ORDER BY e."expenseDate" DESC, e."createdAt" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId" WHERE ${conds.join(" AND ")}`,
        countParams
      ),
      queryOne<{ totalPaisa: number; directPaisa: number; totalCount: number }>(
        `SELECT COALESCE(SUM(CASE WHEN c."direction" = 'EXPENSE' THEN e."amountPaisa" ELSE 0 END), 0) AS "totalPaisa",
                COALESCE(SUM(CASE WHEN c."direction" = 'EXPENSE' AND c."pnlGroup" IN ('DIRECT_PRODUCTION', 'FACTORY_OVERHEAD') THEN e."amountPaisa" ELSE 0 END), 0) AS "directPaisa",
                COUNT(*)::int AS "totalCount"
         FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
         WHERE ${conds.join(" AND ")}`,
        countParams
      ),
    ]);
    return res.json({
      expenses: rows.map((e) =>
        serialize({
          ...e,
          category: { id: e.categoryId, name: e.catName, pnlGroup: e.catGroup, code: e.catCode },
        })
      ),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
      summary: {
        totalPaisa: Number(summaryRow?.totalPaisa ?? 0),
        directPaisa: Number(summaryRow?.directPaisa ?? 0),
        totalCount: Number(summaryRow?.totalCount ?? 0),
      },
    });
  })
);

financeRouter.post(
  "/expenses",
  requirePermission(canCreateExpense),
  asyncHandler(async (req, res) => {
    const data = readInput(expenseInput, req.body);
    const orgId = req.authUser.orgId;
    const userId = req.authUser.id;
    const amt = positivePaisa(data.amount);
    businessDate(data.expenseDate);
    await assertDateUnlocked(orgId, data.expenseDate);
    let largeAlert: { id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string } | null = null;

    const exp = await withTransaction(async (tx) => {
      const category = await queryOne<any>(`SELECT * FROM "ExpenseCategory" WHERE "id" = $1 AND "organizationId" = $2`, [data.categoryId, orgId], tx);
      if (!category) throw new Error("Expense category not found");
      await requireOrgAccount(tx, orgId, data.accountId);
      const expId = newId();
      const created = await queryOne<any>(
        `INSERT INTO "Expense" ("id","organizationId","expenseDate","categoryId","description","amountPaisa","method","accountId","vendor","reference","notes","createdById","idempotencyKey")
         VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [expId, orgId, data.expenseDate, data.categoryId, data.description, amt, data.method ?? "Cash", data.accountId || null, data.vendor ?? null, data.reference ?? null, data.notes ?? null, userId, data.idempotencyKey || randomUUID()],
        tx
      );
      if (data.accountId) {
        const isIncome = category.direction === "INCOME";
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,$5::"AccountTxnType",$6,$7,'EXPENSE',$8,$9,$10)`,
          [newId(), orgId, data.accountId, data.expenseDate, isIncome ? "RECEIPT" : "PAYMENT", isIncome ? 1 : -1, amt, expId, data.description, userId],
          tx
        );
      }
      if (amt > 500000 * 100) {
        largeAlert = await queryOne<any>(
          `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId")
           VALUES ($1,$2,'LARGE_TRANSACTION','WARNING','Unusually large expense',$3,'EXPENSE',$4) RETURNING *`,
          [newId(), orgId, `Expense of ৳${(amt / 100).toLocaleString()} recorded.`, expId],
          tx
        );
      }
      return { ...created, category };
    });

    await audit({ orgId, actorId: userId, action: "EXPENSE_CREATE", entityType: "EXPENSE", entityId: exp.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "EXPENSE", entityId: exp.id, action: "created" });
    if (largeAlert) {
      const a = largeAlert as { id: string; type: string; severity: "INFO" | "WARNING" | "CRITICAL"; title: string; message: string };
      realtime.emitAlertCreated({ orgId, alertId: a.id, type: a.type, severity: a.severity, title: a.title, message: a.message });
    }
    return res.status(201).json({ ok: true, expense: serialize(exp) });
  })
);

financeRouter.patch(
  "/expenses/:id",
  requirePermissionKey(PERMISSION_KEYS.EXPENSE_EDIT),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const body = readInput(updateExpenseSchema, req.body);

    const updated = await withTransaction(async (tx) => {
      const existing = await queryOne<any>(`SELECT * FROM "Expense" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId], tx);
      if (!existing) throw notFound("Expense not found");
      await assertDateUnlocked(orgId, String(existing.expenseDate).slice(0, 10));
      if (body.expenseDate) {
        businessDate(body.expenseDate);
        await assertDateUnlocked(orgId, body.expenseDate);
      }

      const nextCategoryId = body.categoryId ?? existing.categoryId;
      const category = await queryOne<any>(`SELECT * FROM "ExpenseCategory" WHERE "id" = $1 AND "organizationId" = $2`, [nextCategoryId, orgId], tx);
      if (!category) throw new Error("Expense category not found");

      const nextAccountId = body.accountId !== undefined ? body.accountId : existing.accountId;
      if (nextAccountId) await requireOrgAccount(tx, orgId, nextAccountId);

      const nextDate = body.expenseDate ?? String(existing.expenseDate).slice(0, 10);
      const nextDesc = body.description !== undefined ? body.description.trim() : existing.description;
      const nextAmt = body.amount !== undefined ? positivePaisa(body.amount) : Number(existing.amountPaisa);
      const nextMethod = body.method ?? existing.method;

      const saved = await queryOne<any>(
        `UPDATE "Expense"
         SET "expenseDate" = $1::date,
             "categoryId" = $2,
             "description" = $3,
             "amountPaisa" = $4,
             "method" = $5,
             "accountId" = $6,
             "vendor" = CASE WHEN $7::boolean THEN $8 ELSE "vendor" END,
             "reference" = CASE WHEN $9::boolean THEN $10 ELSE "reference" END,
             "notes" = CASE WHEN $11::boolean THEN $12 ELSE "notes" END
         WHERE "id" = $13 AND "organizationId" = $14
         RETURNING *`,
        [
          nextDate,
          nextCategoryId,
          nextDesc,
          nextAmt,
          nextMethod,
          nextAccountId || null,
          body.vendor !== undefined,
          body.vendor?.trim() || null,
          body.reference !== undefined,
          body.reference?.trim() || null,
          body.notes !== undefined,
          body.notes?.trim() || null,
          id,
          orgId,
        ],
        tx
      );

      await query(
        `UPDATE "SalaryPayment"
         SET "paidPaisa" = $1, "payDate" = $2::date, "accountId" = $3, "method" = $4, "reference" = $5, "notes" = $6
         WHERE "organizationId" = $7 AND "expenseId" = $8`,
        [nextAmt, nextDate, nextAccountId || null, nextMethod, body.reference !== undefined ? body.reference?.trim() || null : existing.reference, body.notes !== undefined ? body.notes?.trim() || null : existing.notes, orgId, id],
        tx
      );
      await query(`DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'EXPENSE' AND "referenceId" = $2`, [orgId, id], tx);
      if (nextAccountId) {
        const isIncome = category.direction === "INCOME";
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,$5::"AccountTxnType",$6,$7,'EXPENSE',$8,$9,$10)`,
          [newId(), orgId, nextAccountId, nextDate, isIncome ? "RECEIPT" : "PAYMENT", isIncome ? 1 : -1, nextAmt, id, nextDesc, req.authUser.id],
          tx
        );
      }
      return { ...saved, category };
    });

    await audit({ orgId, actorId: req.authUser.id, action: "EXPENSE_UPDATE", entityType: "EXPENSE", entityId: id });
    realtime.emitDashboardUpdated({ orgId, entityType: "EXPENSE", entityId: id, action: "updated" });
    return res.json({ ok: true, expense: serialize(updated) });
  })
);

financeRouter.delete(
  "/expenses/:id",
  requirePermissionKey(PERMISSION_KEYS.EXPENSE_DELETE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const existing = await queryOne<any>(`SELECT * FROM "Expense" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Expense not found");
    await assertDateUnlocked(orgId, String(existing.expenseDate).slice(0, 10));

    await withTransaction(async (tx) => {
      await query(`DELETE FROM "SalaryPayment" WHERE "organizationId" = $1 AND "expenseId" = $2`, [orgId, id], tx);
      await query(`DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'EXPENSE' AND "referenceId" = $2`, [orgId, id], tx);
      await query(`DELETE FROM "Expense" WHERE "id" = $1`, [id], tx);
    });

    await audit({ orgId, actorId: req.authUser.id, action: "EXPENSE_DELETE", entityType: "EXPENSE", entityId: id, oldJson: serialize(existing) });
    realtime.emitDashboardUpdated({ orgId, entityType: "EXPENSE", entityId: id, action: "deleted" });
    return res.json({ ok: true });
  })
);

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

financeRouter.get(
  "/overheads",
  requirePermission(canViewOverheads),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const isOwner = canManageSalaries(req.authUser);
    const q = req.query as Record<string, string | undefined>;
    const now = new Date();
    const periodYear = Math.min(2055, Math.max(2015, Number(q.year) || now.getFullYear()));
    const periodMonth = Math.min(12, Math.max(1, Number(q.month) || now.getMonth() + 1));

    const [salaries, factoryExpenses] = await Promise.all([
      query<any>(
        `SELECT s.*,
                COALESCE(mp."paidThisMonthPaisa", 0) AS "paidThisMonthPaisa",
                COALESCE(mp."paymentCountThisMonth", 0)::int AS "paymentCountThisMonth",
                mp."lastPayDate" AS "lastPayDate",
                COALESCE(lp."lifetimePaidPaisa", 0) AS "lifetimePaidPaisa",
                COALESCE(lp."totalPaymentsCount", 0)::int AS "totalPaymentsCount"
         FROM "Salary" s
         LEFT JOIN (
           SELECT "salaryId",
                  COALESCE(SUM("paidPaisa"), 0) AS "paidThisMonthPaisa",
                  COUNT(*)::int AS "paymentCountThisMonth",
                  MAX("payDate") AS "lastPayDate"
           FROM "SalaryPayment"
           WHERE "organizationId" = $1 AND "periodYear" = $2 AND "periodMonth" = $3
           GROUP BY "salaryId"
         ) mp ON mp."salaryId" = s."id"
         LEFT JOIN (
           SELECT "salaryId",
                  COALESCE(SUM("paidPaisa"), 0) AS "lifetimePaidPaisa",
                  COUNT(*)::int AS "totalPaymentsCount"
           FROM "SalaryPayment"
           WHERE "organizationId" = $1
           GROUP BY "salaryId"
         ) lp ON lp."salaryId" = s."id"
         WHERE s."organizationId" = $1 AND s."isActive" = true
         ORDER BY s."name" ASC`,
        [orgId, periodYear, periodMonth]
      ),
      query<any>(
        `SELECT e.*, c."name" AS "catName", c."pnlGroup" AS "catGroup"
         FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
         WHERE e."organizationId" = $1 AND c."direction" = 'EXPENSE' AND c."pnlGroup" IN ('FACTORY_OVERHEAD','DIRECT_PRODUCTION','ADMIN','DEPRECIATION')
         ORDER BY e."expenseDate" DESC LIMIT 100`,
        [orgId]
      ),
    ]);

    const enriched = salaries.map((s) => {
      const agreed = Number(s.monthlySalaryPaisa ?? 0);
      const paidMonth = Number(s.paidThisMonthPaisa ?? 0);
      const remaining = Math.max(0, agreed - paidMonth);
      const monthStatus = paidMonth >= agreed && agreed > 0 ? "PAID" : paidMonth > 0 ? "PARTIAL" : "UNPAID";
      return serialize({
        ...s,
        monthlySalaryPaisa: agreed,
        paidThisMonthPaisa: paidMonth,
        remainingThisMonthPaisa: remaining,
        monthStatus,
        paymentCountThisMonth: Number(s.paymentCountThisMonth ?? 0),
        lifetimePaidPaisa: Number(s.lifetimePaidPaisa ?? 0),
        totalPaymentsCount: Number(s.totalPaymentsCount ?? 0),
      });
    });

    const monthlySalaryTotalPaisa = enriched.reduce((a, s) => a + Number(s.monthlySalaryPaisa), 0);
    const paidThisMonthTotalPaisa = enriched.reduce((a, s) => a + Number(s.paidThisMonthPaisa), 0);
    const remainingThisMonthTotalPaisa = enriched.reduce((a, s) => a + Number(s.remainingThisMonthPaisa), 0);
    const paidStaffCount = enriched.filter((s) => s.monthStatus === "PAID").length;
    const partialStaffCount = enriched.filter((s) => s.monthStatus === "PARTIAL").length;
    const unpaidStaffCount = enriched.filter((s) => s.monthStatus === "UNPAID").length;

    return res.json({
      periodYear,
      periodMonth,
      monthlySalaryTotalPaisa: isOwner ? monthlySalaryTotalPaisa : 0,
      paidThisMonthTotalPaisa: isOwner ? paidThisMonthTotalPaisa : 0,
      remainingThisMonthTotalPaisa: isOwner ? remainingThisMonthTotalPaisa : 0,
      paidStaffCount: isOwner ? paidStaffCount : 0,
      partialStaffCount: isOwner ? partialStaffCount : 0,
      unpaidStaffCount: isOwner ? unpaidStaffCount : 0,
      staffCount: isOwner ? enriched.length : 0,
      salaries: isOwner ? enriched : [],
      expenses: factoryExpenses.map((e) => serialize({ ...e, category: { id: e.categoryId, name: e.catName, pnlGroup: e.catGroup } })),
    });
  })
);

financeRouter.get(
  "/salaries/payments",
  requirePermission(canManageSalaries, "Salary permission required"),
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const orgId = req.authUser.orgId;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 20, 200);
    const conds = [`sp."organizationId" = $1`];
    const params: unknown[] = [orgId];

    if (q.salaryId && q.salaryId !== "ALL") {
      params.push(q.salaryId);
      conds.push(`sp."salaryId" = $${params.length}`);
    }
    if (q.year && Number(q.year) >= 2015) {
      params.push(Number(q.year));
      conds.push(`sp."periodYear" = $${params.length}`);
    }
    if (q.month && Number(q.month) >= 1 && Number(q.month) <= 12) {
      params.push(Number(q.month));
      conds.push(`sp."periodMonth" = $${params.length}`);
    }
    if (dateFilter?.gte) {
      params.push(dateFilter.gte.toISOString().slice(0, 10));
      conds.push(`sp."payDate" >= $${params.length}::date`);
    }
    if (dateFilter?.lte) {
      params.push(dateFilter.lte.toISOString().slice(0, 10));
      conds.push(`sp."payDate" <= $${params.length}::date`);
    }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(sal."name" ILIKE ${s} OR sal."designation" ILIKE ${s} OR COALESCE(sp."reference",'') ILIKE ${s} OR COALESCE(sp."notes",'') ILIKE ${s})`);
    }

    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow, sumRow] = await Promise.all([
      query<any>(
        `SELECT sp.*,
                sal."name" AS "staffName", sal."designation" AS "staffDesignation", sal."phone" AS "staffPhone",
                sal."monthlySalaryPaisa" AS "staffMonthlySalaryPaisa",
                a."name" AS "accountName", a."type" AS "accountType"
         FROM "SalaryPayment" sp
         JOIN "Salary" sal ON sal."id" = sp."salaryId"
         LEFT JOIN "FinancialAccount" a ON a."id" = sp."accountId"
         WHERE ${conds.join(" AND ")}
         ORDER BY sp."periodYear" DESC, sp."periodMonth" DESC, sp."payDate" DESC, sp."createdAt" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total
         FROM "SalaryPayment" sp
         JOIN "Salary" sal ON sal."id" = sp."salaryId"
         WHERE ${conds.join(" AND ")}`,
        countParams
      ),
      queryOne<{ totalPaidPaisa: number; totalCount: number }>(
        `SELECT COALESCE(SUM(sp."paidPaisa"), 0) AS "totalPaidPaisa", COUNT(*)::int AS "totalCount"
         FROM "SalaryPayment" sp
         JOIN "Salary" sal ON sal."id" = sp."salaryId"
         WHERE ${conds.join(" AND ")}`,
        countParams
      ),
    ]);

    return res.json({
      payments: rows.map((r) =>
        serialize({
          ...r,
          periodLabel: `${MONTH_NAMES[(Number(r.periodMonth) || 1) - 1] ?? r.periodMonth} ${r.periodYear}`,
          staff: {
            id: r.salaryId,
            name: r.staffName,
            designation: r.staffDesignation,
            phone: r.staffPhone,
            monthlySalaryPaisa: Number(r.staffMonthlySalaryPaisa ?? 0),
          },
          account: r.accountId ? { id: r.accountId, name: r.accountName, type: r.accountType } : null,
        })
      ),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
      summary: {
        totalPaidPaisa: Number(sumRow?.totalPaidPaisa ?? 0),
        totalCount: Number(sumRow?.totalCount ?? 0),
      },
    });
  })
);

financeRouter.post(
  "/salaries",
  requirePermission(canManageSalaries, "Owner only"),
  asyncHandler(async (req, res) => {
    const body = readInput(createSalarySchema, req.body);
    const salary = await queryOne<any>(
      `INSERT INTO "Salary" ("id","organizationId","name","designation","phone","monthlySalaryPaisa","isActive")
       VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING *`,
      [newId(), req.authUser.orgId, body.name, body.designation, body.phone ?? null, positivePaisa(body.monthlySalaryTaka, "Monthly salary")]
    );
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "SALARY_CREATE", entityType: "SALARY", entityId: salary.id });
    return res.status(201).json({ ok: true, salary: serialize(salary) });
  })
);

financeRouter.post(
  "/salaries/:id/pay",
  requirePermission(canManageSalaries, "Salary permission required"),
  asyncHandler(async (req, res) => {
    const salaryId = String(req.params.id);
    const orgId = req.authUser.orgId;
    const userId = req.authUser.id;
    const body = readInput(paySalarySchema, req.body);
    const paidPaisa = positivePaisa(body.amountTaka, "Salary payment amount");
    businessDate(body.payDate);
    await assertDateUnlocked(orgId, body.payDate);

    const created = await withTransaction(async (tx) => {
      await assertDateUnlocked(orgId, body.payDate, true, tx);
      const staff = await queryOne<any>(
        `SELECT * FROM "Salary" WHERE "id" = $1 AND "organizationId" = $2 AND "isActive" = true FOR UPDATE`,
        [salaryId, orgId],
        tx
      );
      if (!staff) throw notFound("Active staff member not found");
      await requireOrgAccount(tx, orgId, body.accountId);

      // Resolve ExpenseCategory for payroll so P&L and Expense Register stay 100% accurate
      let categoryId = body.categoryId ?? null;
      if (categoryId) {
        const cat = await queryOne<{ id: string; direction: string }>(
          `SELECT "id", "direction" FROM "ExpenseCategory" WHERE "id" = $1 AND "organizationId" = $2`,
          [categoryId, orgId],
          tx
        );
        if (!cat) throw new Error("Selected expense category not found");
        if (cat.direction === "INCOME") throw new Error("Salary must be posted to an EXPENSE category, not an INCOME category");
      } else {
        const defaultCat = await queryOne<{ id: string }>(
          `SELECT "id" FROM "ExpenseCategory"
           WHERE "organizationId" = $1 AND "direction" = 'EXPENSE'
             AND (LOWER("name") LIKE '%salar%' OR LOWER("name") LIKE '%payroll%' OR LOWER("name") LIKE '%labor%' OR LOWER("name") LIKE '%labour%')
           ORDER BY CASE WHEN LOWER("name") LIKE '%salar%' THEN 0 WHEN LOWER("name") LIKE '%payroll%' THEN 1 ELSE 2 END, "createdAt" ASC
           LIMIT 1`,
          [orgId],
          tx
        );
        if (defaultCat?.id) {
          categoryId = defaultCat.id;
        } else {
          const createdCat = await queryOne<{ id: string }>(
            `INSERT INTO "ExpenseCategory" ("id","organizationId","name","code","pnlGroup","direction")
             VALUES ($1,$2,'Staff Salaries','6110','ADMIN','EXPENSE')
             ON CONFLICT ("organizationId","name") DO UPDATE SET "direction" = 'EXPENSE'
             RETURNING "id"`,
            [newId(), orgId],
            tx
          );
          categoryId = createdCat?.id ?? null;
        }
      }

      const monthText = `${MONTH_NAMES[body.periodMonth - 1]} ${body.periodYear}`;
      const desc = `Salary — ${staff.name} (${monthText})`;

      let expenseId: string | null = null;
      if (categoryId) {
        expenseId = newId();
        await query(
          `INSERT INTO "Expense" ("id","organizationId","expenseDate","categoryId","description","amountPaisa","method","accountId","vendor","reference","notes","createdById","idempotencyKey")
           VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            expenseId,
            orgId,
            body.payDate,
            categoryId,
            desc,
            paidPaisa,
            body.method || "Cash",
            body.accountId || null,
            staff.name,
            body.reference || null,
            body.notes || null,
            userId,
            randomUUID(),
          ],
          tx
        );
      }

      const spId = newId();
      const sp = await queryOne<any>(
        `INSERT INTO "SalaryPayment" ("id","organizationId","salaryId","periodYear","periodMonth","duePaisa","paidPaisa","payDate","method","accountId","expenseId","reference","notes","createdById")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [
          spId,
          orgId,
          salaryId,
          body.periodYear,
          body.periodMonth,
          Number(staff.monthlySalaryPaisa),
          paidPaisa,
          body.payDate,
          body.method || "Cash",
          body.accountId || null,
          expenseId,
          body.reference || null,
          body.notes || null,
          userId,
        ],
        tx
      );

      if (body.accountId) {
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,'PAYMENT'::"AccountTxnType",-1,$5,$6,$7,$8,$9)`,
          [
            newId(),
            orgId,
            body.accountId,
            body.payDate,
            paidPaisa,
            expenseId ? "EXPENSE" : "SALARY_PAYMENT",
            expenseId ?? spId,
            desc,
            userId,
          ],
          tx
        );
      }

      return { ...sp, staffName: staff.name, staffDesignation: staff.designation };
    });

    await audit({ orgId, actorId: userId, action: "SALARY_PAYMENT_CREATE", entityType: "SALARY_PAYMENT", entityId: created.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "EXPENSE", entityId: created.id, action: "created" });
    return res.status(201).json({ ok: true, payment: serialize(created) });
  })
);

financeRouter.delete(
  "/salaries/payments/:paymentId",
  requirePermission(canManageSalaries, "Salary permission required"),
  asyncHandler(async (req, res) => {
    const paymentId = String(req.params.paymentId);
    const orgId = req.authUser.orgId;
    const existing = await queryOne<any>(
      `SELECT * FROM "SalaryPayment" WHERE "id" = $1 AND "organizationId" = $2`,
      [paymentId, orgId]
    );
    if (!existing) throw notFound("Salary payment not found");
    await assertDateUnlocked(orgId, String(existing.payDate).slice(0, 10));

    await withTransaction(async (tx) => {
      if (existing.expenseId) {
        await query(
          `DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'EXPENSE' AND "referenceId" = $2`,
          [orgId, existing.expenseId],
          tx
        );
        await query(`DELETE FROM "Expense" WHERE "id" = $1 AND "organizationId" = $2`, [existing.expenseId, orgId], tx);
      }
      await query(
        `DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'SALARY_PAYMENT' AND "referenceId" = $2`,
        [orgId, paymentId],
        tx
      );
      await query(`DELETE FROM "SalaryPayment" WHERE "id" = $1 AND "organizationId" = $2`, [paymentId, orgId], tx);
    });

    await audit({ orgId, actorId: req.authUser.id, action: "SALARY_PAYMENT_DELETE", entityType: "SALARY_PAYMENT", entityId: paymentId, oldJson: serialize(existing) });
    realtime.emitDashboardUpdated({ orgId, entityType: "EXPENSE", entityId: paymentId, action: "deleted" });
    return res.json({ ok: true, id: paymentId });
  })
);

financeRouter.patch(
  "/salaries/:id",
  requirePermission(canManageSalaries, "Owner only"),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const body = readInput(updateSalarySchema, req.body);
    const existing = await queryOne<any>(`SELECT * FROM "Salary" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Salary record not found");
    const updated = await queryOne<any>(
      `UPDATE "Salary"
       SET "name" = COALESCE($1, "name"),
           "designation" = COALESCE($2, "designation"),
           "phone" = CASE WHEN $3::boolean THEN $4 ELSE "phone" END,
           "monthlySalaryPaisa" = COALESCE($5, "monthlySalaryPaisa"),
           "updatedAt" = CURRENT_TIMESTAMP
       WHERE "id" = $6 AND "organizationId" = $7
       RETURNING *`,
      [
        body.name?.trim() ?? null,
        body.designation?.trim() ?? null,
        body.phone !== undefined,
        body.phone ?? null,
        body.monthlySalaryTaka !== undefined ? positivePaisa(body.monthlySalaryTaka, "Monthly salary") : null,
        id,
        orgId,
      ]
    );
    await audit({ orgId, actorId: req.authUser.id, action: "SALARY_UPDATE", entityType: "SALARY", entityId: id });
    return res.json({ ok: true, salary: serialize(updated) });
  })
);

financeRouter.delete(
  "/salaries/:id",
  requirePermission(canManageSalaries, "Owner only"),
  asyncHandler(async (req, res) => {
    const existing = await queryOne<{ id: string }>(`SELECT "id" FROM "Salary" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), req.authUser.orgId]);
    if (!existing) throw notFound("Salary record not found");
    await query(`UPDATE "Salary" SET "isActive" = false, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`, [existing.id]);
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "SALARY_ARCHIVE", entityType: "SALARY", entityId: existing.id });
    return res.json({ ok: true });
  })
);

financeRouter.get(
  "/accounts/transactions",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const orgId = req.authUser.orgId;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 20, 200);
    const conds = [`t."organizationId" = $1`];
    const params: unknown[] = [orgId];

    if (q.accountId && q.accountId !== "ALL") {
      params.push(q.accountId);
      conds.push(`t."accountId" = $${params.length}`);
    }
    if (q.referenceType && q.referenceType !== "ALL") {
      params.push(q.referenceType);
      conds.push(`t."referenceType" = $${params.length}`);
    }
    if (q.direction === "IN") conds.push(`t."direction" > 0`);
    else if (q.direction === "OUT") conds.push(`t."direction" < 0`);
    if (dateFilter?.gte) {
      params.push(dateFilter.gte.toISOString().slice(0, 10));
      conds.push(`t."txnDate" >= $${params.length}::date`);
    }
    if (dateFilter?.lte) {
      params.push(dateFilter.lte.toISOString().slice(0, 10));
      conds.push(`t."txnDate" <= $${params.length}::date`);
    }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(COALESCE(t."description",'') ILIKE ${s} OR a."name" ILIKE ${s} OR COALESCE(t."referenceType",'') ILIKE ${s})`);
    }

    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow, sumRow] = await Promise.all([
      query<any>(
        `SELECT t.*, a."name" AS "accountName", a."type" AS "accountType"
         FROM "AccountTransaction" t
         JOIN "FinancialAccount" a ON a."id" = t."accountId"
         WHERE ${conds.join(" AND ")}
         ORDER BY t."txnDate" DESC, t."createdAt" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM "AccountTransaction" t JOIN "FinancialAccount" a ON a."id" = t."accountId" WHERE ${conds.join(" AND ")}`,
        countParams
      ),
      queryOne<{ totalInPaisa: number; totalOutPaisa: number }>(
        `SELECT COALESCE(SUM(CASE WHEN t."direction" > 0 THEN t."amountPaisa" ELSE 0 END), 0) AS "totalInPaisa",
                COALESCE(SUM(CASE WHEN t."direction" < 0 THEN t."amountPaisa" ELSE 0 END), 0) AS "totalOutPaisa"
         FROM "AccountTransaction" t JOIN "FinancialAccount" a ON a."id" = t."accountId"
         WHERE ${conds.join(" AND ")}`,
        countParams
      ),
    ]);

    const totalInPaisa = Number(sumRow?.totalInPaisa ?? 0);
    const totalOutPaisa = Number(sumRow?.totalOutPaisa ?? 0);
    return res.json({
      transactions: rows.map((r) =>
        serialize({
          ...r,
          account: { id: r.accountId, name: r.accountName, type: r.accountType },
        })
      ),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
      summary: { totalInPaisa, totalOutPaisa, netPaisa: totalInPaisa - totalOutPaisa },
    });
  })
);

financeRouter.get(
  "/accounts",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const orgId = req.authUser.orgId;
    const { page, limit, offset } = parsePagination(q, 200, 500);
    const conds = [`a."organizationId" = $1`, `a."isActive" = true`];
    const params: unknown[] = [orgId];
    if (q.type && q.type !== "ALL") { params.push(q.type); conds.push(`a."type" = $${params.length}::"AccountType"`); }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(a."name" ILIKE ${s} OR COALESCE(a."provider",'') ILIKE ${s} OR COALESCE(a."numberRef",'') ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow, allRows] = await Promise.all([
      query<any>(
        `SELECT a.*,
                a."openingPaisa" + COALESCE((
                  SELECT SUM(t."amountPaisa" * t."direction") FROM "AccountTransaction" t
                  WHERE t."organizationId" = a."organizationId" AND t."accountId" = a."id"
                ), 0) AS "balancePaisa"
         FROM "FinancialAccount" a
         WHERE ${conds.join(" AND ")}
         ORDER BY a."createdAt" ASC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM "FinancialAccount" a WHERE ${conds.join(" AND ")}`, countParams),
      query<{ type: string; balancePaisa: number }>(
        `SELECT a."type",
                a."openingPaisa" + COALESCE((
                  SELECT SUM(t."amountPaisa" * t."direction") FROM "AccountTransaction" t
                  WHERE t."organizationId" = a."organizationId" AND t."accountId" = a."id"
                ), 0) AS "balancePaisa"
         FROM "FinancialAccount" a
         WHERE a."organizationId" = $1 AND a."isActive" = true`,
        [orgId]
      ),
    ]);
    const totalBalancePaisa = allRows.reduce((s, a) => s + Number(a.balancePaisa || 0), 0);
    const cashTotalPaisa = allRows.filter((a) => a.type === "CASH").reduce((s, a) => s + Number(a.balancePaisa || 0), 0);
    return res.json({
      accounts: serialize(rows),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
      summary: {
        totalCount: allRows.length,
        totalBalancePaisa,
        cashTotalPaisa,
        bankTotalPaisa: totalBalancePaisa - cashTotalPaisa,
      },
    });
  })
);

financeRouter.post(
  "/accounts",
  requirePermission(canManageAccounts, "Owner only"),
  asyncHandler(async (req, res) => {
    const body = readInput(createAccountSchema, req.body);
    const account = await queryOne<any>(
      `INSERT INTO "FinancialAccount" ("id","organizationId","name","type","provider","numberRef","openingPaisa")
       VALUES ($1,$2,$3,$4::"AccountType",$5,$6,$7) RETURNING *`,
      [newId(), req.authUser.orgId, body.name, body.type, body.provider || null, body.numberRef || null, Math.round(body.openingTaka * 100)]
    );
    realtime.emitDashboardUpdated({ orgId: req.authUser.orgId, entityType: "ACCOUNT", entityId: account.id, action: "created" });
    return res.status(201).json({ ok: true, account: serialize(account) });
  })
);

financeRouter.patch(
  "/accounts/:id",
  requirePermission(canManageAccounts, "Owner only"),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const body = readInput(updateAccountSchema, req.body);
    const existing = await queryOne<any>(`SELECT * FROM "FinancialAccount" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Account not found");

    const updated = await queryOne<any>(
      `UPDATE "FinancialAccount"
       SET "name" = COALESCE($1, "name"),
           "type" = COALESCE($2::"AccountType", "type"),
           "provider" = CASE WHEN $3::boolean THEN $4 ELSE "provider" END,
           "numberRef" = CASE WHEN $5::boolean THEN $6 ELSE "numberRef" END,
           "openingPaisa" = COALESCE($7, "openingPaisa")
       WHERE "id" = $8 AND "organizationId" = $9
       RETURNING *`,
      [
        body.name?.trim() ?? null,
        body.type ?? null,
        body.provider !== undefined,
        body.provider?.trim() || null,
        body.numberRef !== undefined,
        body.numberRef?.trim() || null,
        body.openingTaka !== undefined ? Math.round(body.openingTaka * 100) : null,
        id,
        orgId,
      ]
    );
    await audit({ orgId, actorId: req.authUser.id, action: "ACCOUNT_UPDATE", entityType: "ACCOUNT", entityId: id });
    realtime.emitDashboardUpdated({ orgId, entityType: "ACCOUNT", entityId: id, action: "updated" });
    return res.json({ ok: true, account: serialize(updated) });
  })
);

financeRouter.delete(
  "/accounts/:id",
  requirePermission(canManageAccounts, "Owner only"),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const existing = await queryOne<any>(`SELECT * FROM "FinancialAccount" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Account not found");

    const [txns, trs, recs, sales, purchases, payments, expenses, invPayouts] = await Promise.all([
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "AccountTransaction" WHERE "organizationId" = $1 AND "accountId" = $2`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "AccountTransfer" WHERE "organizationId" = $1 AND ("fromAccountId" = $2 OR "toAccountId" = $2)`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "BankReconciliation" WHERE "organizationId" = $1 AND "accountId" = $2`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "Sale" WHERE "organizationId" = $1 AND "accountId" = $2`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "Purchase" WHERE "organizationId" = $1 AND "accountId" = $2`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "Payment" WHERE "organizationId" = $1 AND "accountId" = $2`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "Expense" WHERE "organizationId" = $1 AND "accountId" = $2`, [orgId, id]),
      queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "InvestorPayout" WHERE "organizationId" = $1 AND "accountId" = $2`, [orgId, id]),
    ]);

    const hasHistory =
      (txns?.cnt ?? 0) > 0 ||
      (trs?.cnt ?? 0) > 0 ||
      (recs?.cnt ?? 0) > 0 ||
      (sales?.cnt ?? 0) > 0 ||
      (purchases?.cnt ?? 0) > 0 ||
      (payments?.cnt ?? 0) > 0 ||
      (expenses?.cnt ?? 0) > 0 ||
      (invPayouts?.cnt ?? 0) > 0;

    if (hasHistory) {
      await query(`UPDATE "FinancialAccount" SET "isActive" = false WHERE "id" = $1`, [id]);
      await audit({ orgId, actorId: req.authUser.id, action: "ACCOUNT_ARCHIVE", entityType: "ACCOUNT", entityId: id });
      realtime.emitDashboardUpdated({ orgId, entityType: "ACCOUNT", entityId: id, action: "updated" });
      return res.json({ ok: true, archived: true });
    }

    await query(`DELETE FROM "FinancialAccount" WHERE "id" = $1`, [id]);
    await audit({ orgId, actorId: req.authUser.id, action: "ACCOUNT_DELETE", entityType: "ACCOUNT", entityId: id });
    realtime.emitDashboardUpdated({ orgId, entityType: "ACCOUNT", entityId: id, action: "deleted" });
    return res.json({ ok: true, deleted: true });
  })
);

financeRouter.get(
  "/transfers",
  requirePermissionKey([PERMISSION_KEYS.ACCOUNT_TRANSFER, PERMISSION_KEYS.ACCOUNT_MANAGE, PERMISSION_KEYS.ACCOUNT_VIEW]),
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 100, 500);
    const conds = [`t."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];
    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`t."transferDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`t."transferDate" <= $${params.length}::date`); }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(fa."name" ILIKE ${s} OR ta."name" ILIKE ${s} OR COALESCE(t."notes",'') ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow] = await Promise.all([
      query<any>(
        `SELECT t.*, fa."name" AS "fromName", ta."name" AS "toName"
         FROM "AccountTransfer" t
         JOIN "FinancialAccount" fa ON fa."id" = t."fromAccountId"
         JOIN "FinancialAccount" ta ON ta."id" = t."toAccountId"
         WHERE ${conds.join(" AND ")}
         ORDER BY t."transferDate" DESC, t."createdAt" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total
         FROM "AccountTransfer" t
         JOIN "FinancialAccount" fa ON fa."id" = t."fromAccountId"
         JOIN "FinancialAccount" ta ON ta."id" = t."toAccountId"
         WHERE ${conds.join(" AND ")}`,
        countParams
      ),
    ]);
    return res.json({
      transfers: rows.map((t) =>
        serialize({
          ...t,
          fromAccount: { id: t.fromAccountId, name: t.fromName },
          toAccount: { id: t.toAccountId, name: t.toName },
        })
      ),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
    });
  })
);

financeRouter.post(
  "/transfers",
  requirePermissionKey([PERMISSION_KEYS.ACCOUNT_TRANSFER, PERMISSION_KEYS.ACCOUNT_MANAGE]),
  asyncHandler(async (req, res) => {
    const data = readInput(transferInput, req.body);
    if (data.fromAccountId === data.toAccountId) throw new Error("Accounts must differ");
    const orgId = req.authUser.orgId;
    const amt = positivePaisa(data.amount);
    businessDate(data.transferDate);
    await assertDateUnlocked(orgId, data.transferDate);

    const tr = await withTransaction(async (tx) => {
      await requireOrgAccount(tx, orgId, data.fromAccountId);
      await requireOrgAccount(tx, orgId, data.toAccountId);
      const trId = newId();
      const created = await queryOne<any>(
        `INSERT INTO "AccountTransfer" ("id","organizationId","fromAccountId","toAccountId","transferDate","amountPaisa","notes","createdById")
         VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8) RETURNING *`,
        [trId, orgId, data.fromAccountId, data.toAccountId, data.transferDate, amt, data.notes ?? null, req.authUser.id],
        tx
      );
      await query(
        `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
         VALUES ($1,$2,$3,$4::date,'TRANSFER_OUT',-1,$5,'TRANSFER',$6,'Transfer out',$7)`,
        [newId(), orgId, data.fromAccountId, data.transferDate, amt, trId, req.authUser.id],
        tx
      );
      await query(
        `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
         VALUES ($1,$2,$3,$4::date,'TRANSFER_IN',1,$5,'TRANSFER',$6,'Transfer in',$7)`,
        [newId(), orgId, data.toAccountId, data.transferDate, amt, trId, req.authUser.id],
        tx
      );
      return created;
    });
    await audit({ orgId, actorId: req.authUser.id, action: "TRANSFER_CREATE", entityType: "TRANSFER", entityId: tr.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "ACCOUNT", entityId: tr.id, action: "updated" });
    return res.status(201).json({ ok: true, transfer: serialize(tr) });
  })
);

financeRouter.delete(
  "/transfers/:id",
  requirePermissionKey([PERMISSION_KEYS.ACCOUNT_TRANSFER, PERMISSION_KEYS.ACCOUNT_MANAGE]),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const existing = await queryOne<any>(`SELECT * FROM "AccountTransfer" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Transfer not found");
    await assertDateUnlocked(orgId, String(existing.transferDate).slice(0, 10));

    await withTransaction(async (tx) => {
      await query(`DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'TRANSFER' AND "referenceId" = $2`, [orgId, id], tx);
      await query(`DELETE FROM "AccountTransfer" WHERE "id" = $1`, [id], tx);
    });
    await audit({ orgId, actorId: req.authUser.id, action: "TRANSFER_DELETE", entityType: "TRANSFER", entityId: id });
    realtime.emitDashboardUpdated({ orgId, entityType: "ACCOUNT", entityId: id, action: "deleted" });
    return res.json({ ok: true, id });
  })
);

financeRouter.get(
  "/reconciliations",
  requirePermissionKey([PERMISSION_KEYS.ACCOUNT_RECONCILE, PERMISSION_KEYS.ACCOUNT_MANAGE]),
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const { page, limit, offset } = parsePagination(q, 100, 500);
    const conds = [`r."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];
    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`r."reconDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`r."reconDate" <= $${params.length}::date`); }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(a."name" ILIKE ${s} OR COALESCE(r."notes",'') ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow] = await Promise.all([
      query<any>(
        `SELECT r.*, a."name" AS "accountName"
         FROM "BankReconciliation" r JOIN "FinancialAccount" a ON a."id" = r."accountId"
         WHERE ${conds.join(" AND ")}
         ORDER BY r."reconDate" DESC, r."createdAt" DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM "BankReconciliation" r JOIN "FinancialAccount" a ON a."id" = r."accountId" WHERE ${conds.join(" AND ")}`,
        countParams
      ),
    ]);
    return res.json({
      reconciliations: rows.map((r) => serialize({ ...r, account: { id: r.accountId, name: r.accountName } })),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
    });
  })
);

financeRouter.post(
  "/reconciliations",
  requirePermissionKey([PERMISSION_KEYS.ACCOUNT_RECONCILE, PERMISSION_KEYS.ACCOUNT_MANAGE]),
  asyncHandler(async (req, res) => {
    const data = readInput(reconciliationSchema, req.body);
    const orgId = req.authUser.orgId;
    businessDate(data.reconDate);
    const account = await queryOne<any>(`SELECT * FROM "FinancialAccount" WHERE "id" = $1 AND "organizationId" = $2`, [data.accountId, orgId]);
    if (!account) throw notFound("Account not found");
    const agg = await queryOne<{ net: number }>(
      `SELECT COALESCE(SUM("amountPaisa" * "direction"), 0) AS net FROM "AccountTransaction" WHERE "organizationId" = $1 AND "accountId" = $2 AND "txnDate" <= $3::date`,
      [orgId, data.accountId, data.reconDate]
    );
    const system = Number(account.openingPaisa) + Number(agg?.net ?? 0);
    const statement = Math.round(data.statementTaka * 100);
    const variance = statement - system;
    const rec = await queryOne<any>(
      `INSERT INTO "BankReconciliation" ("id","organizationId","accountId","reconDate","systemPaisa","statementPaisa","variancePaisa","notes","createdById")
       VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9) RETURNING *`,
      [newId(), orgId, data.accountId, data.reconDate, system, statement, variance, data.notes ?? null, req.authUser.id]
    );
    if (Math.abs(variance) > 100000) {
      const alert = await queryOne<any>(
        `INSERT INTO "Alert" ("id","organizationId","type","severity","title","message","entityType","entityId")
         VALUES ($1,$2,'RECONCILIATION_MISMATCH','WARNING','Reconciliation variance',$3,'RECONCILIATION',$4) RETURNING *`,
        [newId(), orgId, `Variance ৳${(variance / 100).toLocaleString()} on ${account.name}.`, rec.id]
      );
      if (alert) realtime.emitAlertCreated({ orgId, alertId: alert.id, type: alert.type, severity: alert.severity, title: alert.title, message: alert.message });
    }
    await audit({ orgId, actorId: req.authUser.id, action: "RECONCILIATION_CREATE", entityType: "RECONCILIATION", entityId: rec.id });
    return res.status(201).json({ ok: true, reconciliation: serialize(rec) });
  })
);

financeRouter.delete(
  "/reconciliations/:id",
  requirePermissionKey([PERMISSION_KEYS.ACCOUNT_RECONCILE, PERMISSION_KEYS.ACCOUNT_MANAGE]),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const existing = await queryOne<any>(`SELECT "id" FROM "BankReconciliation" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Reconciliation not found");
    await query(`DELETE FROM "BankReconciliation" WHERE "id" = $1`, [id]);
    await audit({ orgId, actorId: req.authUser.id, action: "RECONCILIATION_DELETE", entityType: "RECONCILIATION", entityId: id });
    return res.json({ ok: true, id });
  })
);
