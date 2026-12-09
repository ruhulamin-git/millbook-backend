import { Router } from "express";
import { randomUUID } from "crypto";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { expenseInput, paymentInput, readInput, transferInput } from "../../domain/api-input";
import { getDateFilter } from "../../domain/date-filter";
import { canCreateExpense, canCreatePayment, canManageAccounts, canManageSalaries, canReconcile, canViewOverheads, PERMISSION_KEYS } from "../../domain/permissions";
import { createAccountSchema, createSalarySchema, reconciliationSchema } from "../../domain/schemas";
import { audit } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { assertDateUnlocked, businessDate, positivePaisa, requireOrgAccount, requireOrgParty } from "../../lib/guards";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";
import { generatePaymentReceiptPdf } from "../../lib/pdf";

export const financeRouter = Router();

financeRouter.get(
  "/payments",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const conds = [`p."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];

    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`p."payDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`p."payDate" <= $${params.length}::date`); }
    if (q.direction) { params.push(q.direction); conds.push(`p."direction" = $${params.length}`); }
    if (q.partyId) { params.push(q.partyId); conds.push(`p."partyId" = $${params.length}`); }
    params.push(Math.min(Number(q.limit) || 100, 500));

    const rows = await query<any>(
      `SELECT p.*, pt."name" AS "partyName", pt."code" AS "partyCode", pt."slug" AS "partySlug", pt."type" AS "partyType"
       FROM "Payment" p JOIN "Party" pt ON pt."id" = p."partyId"
       WHERE ${conds.join(" AND ")}
       ORDER BY p."payDate" DESC, p."createdAt" DESC
       LIMIT $${params.length}`,
      params
    );
    return res.json({
      payments: rows.map((p) =>
        serialize({
          ...p,
          party: { id: p.partyId, slug: p.partySlug, name: p.partyName, code: p.partyCode, type: p.partyType },
        })
      ),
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

    const org = await queryOne<{ name: string; address: string | null; phone: string | null }>(
      `SELECT "name","address","phone" FROM "Organization" WHERE "id" = $1`,
      [orgId]
    );

    const pdfBuffer = await generatePaymentReceiptPdf({
      org: { name: org?.name ?? "MillBooks Flour Mill", address: org?.address, phone: org?.phone },
      payment: {
        id: pay.id,
        payDate: String(pay.payDate).slice(0, 10),
        direction: pay.direction,
        amountPaisa: Number(pay.amountPaisa ?? 0),
        method: pay.method ?? "Cash",
        reference: pay.reference,
        notes: pay.notes,
        accountName: pay.accountName,
        partyName: pay.partyName,
        partyPhone: pay.partyPhone,
        partyAddress: pay.partyAddress,
        partyCode: pay.partyCode,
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
    await assertDateUnlocked(orgId, data.payDate);

    const pay = await withTransaction(async (tx) => {
      await requireOrgParty(tx, orgId, data.partyId);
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

financeRouter.get(
  "/expenses",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const dateFilter = getDateFilter(q);
    const conds = [`e."organizationId" = $1`];
    const params: unknown[] = [req.authUser.orgId];

    if (dateFilter?.gte) { params.push(dateFilter.gte.toISOString().slice(0, 10)); conds.push(`e."expenseDate" >= $${params.length}::date`); }
    if (dateFilter?.lte) { params.push(dateFilter.lte.toISOString().slice(0, 10)); conds.push(`e."expenseDate" <= $${params.length}::date`); }
    if (q.categoryId) { params.push(q.categoryId); conds.push(`e."categoryId" = $${params.length}`); }
    params.push(Math.min(Number(q.limit) || 150, 500));

    const rows = await query<any>(
      `SELECT e.*, c."name" AS "catName", c."pnlGroup" AS "catGroup", c."code" AS "catCode"
       FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
       WHERE ${conds.join(" AND ")}
       ORDER BY e."expenseDate" DESC, e."createdAt" DESC
       LIMIT $${params.length}`,
      params
    );
    return res.json({
      expenses: rows.map((e) =>
        serialize({
          ...e,
          category: { id: e.categoryId, name: e.catName, pnlGroup: e.catGroup, code: e.catCode },
        })
      ),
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
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,'PAYMENT',-1,$5,'EXPENSE',$6,$7,$8)`,
          [newId(), orgId, data.accountId, data.expenseDate, amt, expId, data.description, userId],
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
      await query(`DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'EXPENSE' AND "referenceId" = $2`, [orgId, id], tx);
      await query(`DELETE FROM "Expense" WHERE "id" = $1`, [id], tx);
    });

    await audit({ orgId, actorId: req.authUser.id, action: "EXPENSE_DELETE", entityType: "EXPENSE", entityId: id, oldJson: serialize(existing) });
    realtime.emitDashboardUpdated({ orgId, entityType: "EXPENSE", entityId: id, action: "deleted" });
    return res.json({ ok: true });
  })
);

financeRouter.get(
  "/overheads",
  requirePermission(canViewOverheads),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const isOwner = canManageSalaries(req.authUser);
    const [salaries, factoryExpenses] = await Promise.all([
      query<any>(`SELECT * FROM "Salary" WHERE "organizationId" = $1 AND "isActive" = true ORDER BY "name" ASC`, [orgId]),
      query<any>(
        `SELECT e.*, c."name" AS "catName", c."pnlGroup" AS "catGroup"
         FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
         WHERE e."organizationId" = $1 AND c."pnlGroup" IN ('FACTORY_OVERHEAD','DIRECT_PRODUCTION','ADMIN','DEPRECIATION')
         ORDER BY e."expenseDate" DESC LIMIT 100`,
        [orgId]
      ),
    ]);
    return res.json({
      monthlySalaryTotalPaisa: salaries.reduce((a, s) => a + Number(s.monthlySalaryPaisa), 0),
      staffCount: salaries.length,
      salaries: isOwner ? serialize(salaries) : [],
      expenses: factoryExpenses.map((e) => serialize({ ...e, category: { id: e.categoryId, name: e.catName, pnlGroup: e.catGroup } })),
    });
  })
);

financeRouter.post(
  "/salaries",
  requirePermission(canManageSalaries, "Owner only"),
  asyncHandler(async (req, res) => {
    const body = readInput(createSalarySchema, req.body);
    const salary = await queryOne(
      `INSERT INTO "Salary" ("id","organizationId","name","designation","monthlySalaryPaisa","isActive")
       VALUES ($1,$2,$3,$4,$5,true) RETURNING *`,
      [newId(), req.authUser.orgId, body.name, body.designation, positivePaisa(body.monthlySalaryTaka, "Monthly salary")]
    );
    return res.status(201).json({ ok: true, salary: serialize(salary) });
  })
);

financeRouter.delete(
  "/salaries/:id",
  requirePermission(canManageSalaries, "Owner only"),
  asyncHandler(async (req, res) => {
    const existing = await queryOne<{ id: string }>(`SELECT "id" FROM "Salary" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), req.authUser.orgId]);
    if (!existing) throw notFound("Salary record not found");
    await query(`UPDATE "Salary" SET "isActive" = false, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $1`, [existing.id]);
    return res.json({ ok: true });
  })
);

financeRouter.get(
  "/accounts",
  requireAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const rows = await query<any>(
      `SELECT a.*,
              a."openingPaisa" + COALESCE((
                SELECT SUM(t."amountPaisa" * t."direction") FROM "AccountTransaction" t
                WHERE t."organizationId" = a."organizationId" AND t."accountId" = a."id"
              ), 0) AS "balancePaisa"
       FROM "FinancialAccount" a
       WHERE a."organizationId" = $1 AND a."isActive" = true
       ORDER BY a."createdAt" ASC`,
      [orgId]
    );
    return res.json({ accounts: serialize(rows) });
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

financeRouter.get(
  "/transfers",
  requirePermission(canManageAccounts, "Owner only"),
  asyncHandler(async (req, res) => {
    const rows = await query<any>(
      `SELECT t.*, fa."name" AS "fromName", ta."name" AS "toName"
       FROM "AccountTransfer" t
       JOIN "FinancialAccount" fa ON fa."id" = t."fromAccountId"
       JOIN "FinancialAccount" ta ON ta."id" = t."toAccountId"
       WHERE t."organizationId" = $1
       ORDER BY t."transferDate" DESC, t."createdAt" DESC LIMIT 100`,
      [req.authUser.orgId]
    );
    return res.json({
      transfers: rows.map((t) =>
        serialize({
          ...t,
          fromAccount: { id: t.fromAccountId, name: t.fromName },
          toAccount: { id: t.toAccountId, name: t.toName },
        })
      ),
    });
  })
);

financeRouter.post(
  "/transfers",
  requirePermission(canManageAccounts, "Owner only"),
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
    realtime.emitDashboardUpdated({ orgId, entityType: "ACCOUNT", entityId: tr.id, action: "updated" });
    return res.status(201).json({ ok: true, transfer: serialize(tr) });
  })
);

financeRouter.get(
  "/reconciliations",
  requirePermission(canReconcile, "Owner only"),
  asyncHandler(async (req, res) => {
    const rows = await query<any>(
      `SELECT r.*, a."name" AS "accountName"
       FROM "BankReconciliation" r JOIN "FinancialAccount" a ON a."id" = r."accountId"
       WHERE r."organizationId" = $1 ORDER BY r."reconDate" DESC, r."createdAt" DESC LIMIT 100`,
      [req.authUser.orgId]
    );
    return res.json({
      reconciliations: rows.map((r) => serialize({ ...r, account: { id: r.accountId, name: r.accountName } })),
    });
  })
);

financeRouter.post(
  "/reconciliations",
  requirePermission(canReconcile, "Owner only"),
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
    return res.status(201).json({ ok: true, reconciliation: serialize(rec) });
  })
);
