import { Router } from "express";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { investorCreateInput, payoutInput, readInput } from "../../domain/api-input";
import { calcProfit, calcROI, investorHealth, sixMonthProjection } from "../../domain/finance";
import { canManageInvestors, canViewInvestors } from "../../domain/permissions";
import { investorAgreementSchema, investorCapitalSchema } from "../../domain/schemas";
import { audit } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { assertDateUnlocked, businessDate, nonnegativePaisa, positivePaisa, requireOrgAccount } from "../../lib/guards";
import { serialize } from "../../lib/serialize";
import { requirePermission } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

export const investorsRouter = Router();

investorsRouter.get(
  "/",
  requirePermission(canViewInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString().slice(0, 10);
    const sixMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 5, 1).toISOString().slice(0, 10);

    const [investors, capTxns, agreements, payouts, salesMonth, expensesMonth, trailingSales, trailingExpenses] = await Promise.all([
      query<any>(`SELECT * FROM "Investor" WHERE "organizationId" = $1 ORDER BY "createdAt" ASC`, [orgId]),
      query<any>(`SELECT * FROM "InvestorCapitalTransaction" WHERE "organizationId" = $1 ORDER BY "txnDate" DESC`, [orgId]),
      query<any>(`SELECT * FROM "InvestorPayoutAgreement" WHERE "organizationId" = $1 ORDER BY "effectiveFrom" DESC`, [orgId]),
      query<any>(`SELECT * FROM "InvestorPayout" WHERE "organizationId" = $1 ORDER BY "periodYear" DESC, "periodMonth" DESC`, [orgId]),
      queryOne<{ totalPaisa: number; cogsPaisa: number }>(`SELECT COALESCE(SUM("totalPaisa"),0) AS "totalPaisa", COALESCE(SUM("cogsPaisa"),0) AS "cogsPaisa" FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "invoiceDate" >= $2::date`, [orgId, monthStart]),
      queryOne<{ amountPaisa: number }>(`SELECT COALESCE(SUM("amountPaisa"),0) AS "amountPaisa" FROM "Expense" WHERE "organizationId" = $1 AND "expenseDate" >= $2::date`, [orgId, monthStart]),
      queryOne<{ totalPaisa: number; cogsPaisa: number }>(`SELECT COALESCE(SUM("totalPaisa"),0) AS "totalPaisa", COALESCE(SUM("cogsPaisa"),0) AS "cogsPaisa" FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "invoiceDate" >= $2::date`, [orgId, sixMonthsAgo]),
      queryOne<{ amountPaisa: number }>(`SELECT COALESCE(SUM("amountPaisa"),0) AS "amountPaisa" FROM "Expense" WHERE "organizationId" = $1 AND "expenseDate" >= $2::date`, [orgId, sixMonthsAgo]),
    ]);

    const capByInv = new Map<string, any[]>();
    for (const c of capTxns) { const l = capByInv.get(c.investorId) ?? []; l.push(c); capByInv.set(c.investorId, l); }
    const agrByInv = new Map<string, any[]>();
    for (const a of agreements) { const l = agrByInv.get(a.investorId) ?? []; l.push(a); agrByInv.set(a.investorId, l); }
    const payByInv = new Map<string, any[]>();
    for (const p of payouts) { const l = payByInv.get(p.investorId) ?? []; l.push(p); payByInv.set(p.investorId, l); }

    let totalCapitalPaisa = 0;
    let totalMonthlyObligationPaisa = 0;
    const enriched = investors.map((inv) => {
      const caps = capByInv.get(inv.id) ?? [];
      const agrs = agrByInv.get(inv.id) ?? [];
      const pays = payByInv.get(inv.id) ?? [];
      const capitalPaisa = caps.reduce((sum, t) => sum + (t.type === "CAPITAL_WITHDRAWAL" ? -Number(t.amountPaisa) : Number(t.amountPaisa)), 0);
      const activeAgreement = agrs.find((a) => new Date(a.effectiveFrom) <= now && (!a.effectiveTo || new Date(a.effectiveTo) >= now));
      const monthlyPayoutPaisa = activeAgreement ? Number(activeAgreement.monthlyPaisa) : 0;
      const totalPaidPaisa = pays.reduce((sum, p) => sum + Number(p.paidPaisa), 0);
      const totalDuePaisa = pays.reduce((sum, p) => sum + Math.max(0, Number(p.duePaisa) - Number(p.paidPaisa)), 0);
      totalCapitalPaisa += capitalPaisa;
      totalMonthlyObligationPaisa += monthlyPayoutPaisa;
      return {
        ...serialize(inv),
        capitalTxns: serialize(caps),
        agreements: serialize(agrs),
        payouts: serialize(pays),
        capitalPaisa,
        activeCapitalPaisa: capitalPaisa,
        monthlyPayoutPaisa,
        currentMonthlyPaisa: monthlyPayoutPaisa,
        totalPaidPaisa,
        totalDuePaisa,
        roiPct: calcROI(totalPaidPaisa, capitalPaisa),
      };
    });

    const revenue = Number(salesMonth?.totalPaisa ?? 0);
    const cogs = Number(salesMonth?.cogsPaisa ?? 0);
    const expenses = Number(expensesMonth?.amountPaisa ?? 0);
    const profit = calcProfit({ revenue, cogs, expenses, investorDue: totalMonthlyObligationPaisa });
    const avgRev = Number(trailingSales?.totalPaisa ?? 0) / 6;
    const avgCogs = Number(trailingSales?.cogsPaisa ?? 0) / 6;

    return res.json({
      investors: enriched.map((inv) => ({ ...inv, equityPct: totalCapitalPaisa > 0 ? Math.round((inv.capitalPaisa / totalCapitalPaisa) * 10000) / 100 : 0 })),
      summary: {
        totalCapitalPaisa,
        totalMonthlyObligationPaisa,
        profit: { ...profit, coverage: Number.isFinite(profit.coverage) ? profit.coverage : null },
        health: investorHealth(profit.coverage),
        projection: sixMonthProjection({
          avgRevenue: avgRev,
          avgGrossMarginPct: avgRev > 0 ? ((avgRev - avgCogs) / avgRev) * 100 : 0,
          avgExpenses: Number(trailingExpenses?.amountPaisa ?? 0) / 6,
          monthlyPayout: totalMonthlyObligationPaisa,
        }),
      },
    });
  })
);

investorsRouter.post(
  "/",
  requirePermission(canManageInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const data = readInput(investorCreateInput, req.body);
    const orgId = req.authUser.orgId;
    const invDateStr = data.investmentDate ?? new Date().toISOString().slice(0, 10);
    businessDate(invDateStr);
    const initPaisa = data.initialInvestmentTaka ? nonnegativePaisa(data.initialInvestmentTaka, "Initial investment") : 0;
    const monthlyPaisa = data.monthlyPayoutTaka ? nonnegativePaisa(data.monthlyPayoutTaka, "Monthly payout") : 0;

    const investor = await withTransaction(async (tx) => {
      const invId = newId();
      const created = await queryOne<any>(
        `INSERT INTO "Investor" ("id","organizationId","name","phone","address","notes","type","status")
         VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE') RETURNING *`,
        [invId, orgId, data.name.trim(), data.phone?.trim() || null, data.address?.trim() || null, data.notes?.trim() || null, data.type ?? "INVESTOR"],
        tx
      );
      if (initPaisa > 0) {
        await query(
          `INSERT INTO "InvestorCapitalTransaction" ("id","organizationId","investorId","txnDate","type","amountPaisa","notes","createdById")
           VALUES ($1,$2,$3,$4::date,'INITIAL_INVESTMENT',$5,'Initial capital',$6)`,
          [newId(), orgId, invId, invDateStr, initPaisa, req.authUser.id],
          tx
        );
      }
      if (monthlyPaisa > 0) {
        await query(
          `INSERT INTO "InvestorPayoutAgreement" ("id","organizationId","investorId","monthlyPaisa","effectiveFrom","reason","createdById")
           VALUES ($1,$2,$3,$4,$5::date,'Agreed monthly return',$6)`,
          [newId(), orgId, invId, monthlyPaisa, invDateStr, req.authUser.id],
          tx
        );
      }
      return created;
    });
    await audit({ orgId, actorId: req.authUser.id, action: "INVESTOR_CREATE", entityType: "INVESTOR", entityId: investor.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "INVESTOR", entityId: investor.id, action: "created" });
    return res.status(201).json({ ok: true, investor: serialize(investor) });
  })
);

investorsRouter.delete(
  "/:id",
  requirePermission(canManageInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const inv = await withTransaction(async (tx) => {
      const found = await queryOne<{ id: string; name: string }>(`SELECT "id","name" FROM "Investor" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), orgId], tx);
      if (!found) throw notFound("Investor not found");
      const payouts = await query<{ id: string }>(`SELECT "id" FROM "InvestorPayout" WHERE "organizationId" = $1 AND "investorId" = $2`, [orgId, found.id], tx);
      if (payouts.length > 0) {
        await query(`DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'INVESTOR_PAYOUT' AND "referenceId" = ANY($2::text[])`, [orgId, payouts.map((p) => p.id)], tx);
      }
      await query(`DELETE FROM "Investor" WHERE "id" = $1`, [found.id], tx);
      return found;
    });
    await audit({ orgId, actorId: req.authUser.id, action: "INVESTOR_DELETE", entityType: "INVESTOR", entityId: inv.id });
    return res.json({ ok: true, id: inv.id });
  })
);

investorsRouter.post(
  "/:id/capital",
  requirePermission(canManageInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const body = readInput(investorCapitalSchema, req.body);
    const orgId = req.authUser.orgId;
    const amt = positivePaisa(body.amountTaka);
    businessDate(body.txnDate);
    await assertDateUnlocked(orgId, body.txnDate);

    const row = await withTransaction(async (tx) => {
      const inv = await queryOne<{ id: string; name: string }>(`SELECT "id","name" FROM "Investor" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), orgId], tx);
      if (!inv) throw notFound("Investor not found");
      await requireOrgAccount(tx, orgId, body.accountId);
      const cid = newId();
      const created = await queryOne<any>(
        `INSERT INTO "InvestorCapitalTransaction" ("id","organizationId","investorId","txnDate","type","amountPaisa","notes","createdById")
         VALUES ($1,$2,$3,$4::date,$5::"CapitalTxnType",$6,$7,$8) RETURNING *`,
        [cid, orgId, inv.id, body.txnDate, body.type, amt, body.notes ?? null, req.authUser.id],
        tx
      );
      if (body.accountId) {
        const isWithdrawal = body.type === "CAPITAL_WITHDRAWAL";
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,$5::"AccountTxnType",$6,$7,'INVESTOR_CAPITAL',$8,$9,$10)`,
          [newId(), orgId, body.accountId, body.txnDate, isWithdrawal ? "PAYMENT" : "RECEIPT", isWithdrawal ? -1 : 1, amt, cid, `${inv.name} ${body.type}`, req.authUser.id],
          tx
        );
      }
      return created;
    });
    return res.status(201).json({ ok: true, transaction: serialize(row) });
  })
);

investorsRouter.post(
  "/:id/agreements",
  requirePermission(canManageInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const body = readInput(investorAgreementSchema, req.body);
    const orgId = req.authUser.orgId;
    const effectiveFrom = businessDate(body.effectiveFrom);
    const monthlyPaisa = nonnegativePaisa(body.monthlyTaka);
    const row = await withTransaction(async (tx) => {
      const inv = await queryOne<{ id: string }>(`SELECT "id" FROM "Investor" WHERE "id" = $1 AND "organizationId" = $2`, [String(req.params.id), orgId], tx);
      if (!inv) throw notFound("Investor not found");
      const prevEnd = new Date(effectiveFrom.getTime() - 86400000).toISOString().slice(0, 10);
      await query(
        `UPDATE "InvestorPayoutAgreement" SET "effectiveTo" = $1::date WHERE "organizationId" = $2 AND "investorId" = $3 AND "effectiveTo" IS NULL AND "effectiveFrom" < $4::date`,
        [prevEnd, orgId, inv.id, body.effectiveFrom],
        tx
      );
      return queryOne(
        `INSERT INTO "InvestorPayoutAgreement" ("id","organizationId","investorId","monthlyPaisa","effectiveFrom","reason","createdById")
         VALUES ($1,$2,$3,$4,$5::date,$6,$7) RETURNING *`,
        [newId(), orgId, inv.id, monthlyPaisa, body.effectiveFrom, body.reason ?? null, req.authUser.id],
        tx
      );
    });
    return res.status(201).json({ ok: true, agreement: serialize(row) });
  })
);

investorsRouter.post(
  "/payouts",
  requirePermission(canManageInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const data = readInput(payoutInput, req.body);
    const orgId = req.authUser.orgId;
    const amt = positivePaisa(data.paid, "Payout");
    const payDateStr = data.payDate ?? new Date().toISOString().slice(0, 10);
    if (data.payDate) await assertDateUnlocked(orgId, data.payDate);

    const row = await withTransaction(async (tx) => {
      const investor = await queryOne<{ id: string; name: string }>(`SELECT "id","name" FROM "Investor" WHERE "id" = $1 AND "organizationId" = $2`, [data.investorId, orgId], tx);
      if (!investor) throw notFound("Investor not found");
      await requireOrgAccount(tx, orgId, data.accountId);
      const agr = await query<any>(`SELECT * FROM "InvestorPayoutAgreement" WHERE "organizationId" = $1 AND "investorId" = $2 ORDER BY "effectiveFrom" DESC`, [orgId, data.investorId], tx);
      const periodStart = businessDate(`${data.year}-${String(data.month).padStart(2, "0")}-01`);
      const active = agr.find((a) => new Date(a.effectiveFrom) <= periodStart && (!a.effectiveTo || new Date(a.effectiveTo) >= periodStart));
      const due = active ? Number(active.monthlyPaisa) : 0;

      const existing = await queryOne<any>(
        `SELECT * FROM "InvestorPayout" WHERE "organizationId" = $1 AND "investorId" = $2 AND "periodYear" = $3 AND "periodMonth" = $4`,
        [orgId, data.investorId, data.year, data.month],
        tx
      );
      const newPaid = (existing ? Number(existing.paidPaisa) : 0) + amt;
      const status = newPaid >= due && due > 0 ? "PAID" : newPaid > 0 ? "PARTIAL" : "DUE";
      const payout = existing
        ? await queryOne<any>(
            `UPDATE "InvestorPayout" SET "paidPaisa" = $1, "payDate" = $2::date, "method" = $3, "accountId" = $4, "reference" = $5, "notes" = $6, "status" = $7::"PayoutStatus" WHERE "id" = $8 RETURNING *`,
            [newPaid, payDateStr, data.method ?? null, data.accountId || null, data.reference ?? null, data.notes ?? null, status, existing.id],
            tx
          )
        : await queryOne<any>(
            `INSERT INTO "InvestorPayout" ("id","organizationId","investorId","periodMonth","periodYear","duePaisa","paidPaisa","payDate","method","accountId","reference","notes","status","createdById")
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8::date,$9,$10,$11,$12,$13::"PayoutStatus",$14) RETURNING *`,
            [newId(), orgId, data.investorId, data.month, data.year, due, amt, payDateStr, data.method ?? null, data.accountId || null, data.reference ?? null, data.notes ?? null, status, req.authUser.id],
            tx
          );

      if (data.accountId && amt > 0) {
        await query(
          `INSERT INTO "AccountTransaction" ("id","organizationId","accountId","txnDate","type","direction","amountPaisa","referenceType","referenceId","description","createdById")
           VALUES ($1,$2,$3,$4::date,'PAYMENT',-1,$5,'INVESTOR_PAYOUT',$6,$7,$8)`,
          [newId(), orgId, data.accountId, payDateStr, amt, payout.id, `Investor payout (${investor.name})`, req.authUser.id],
          tx
        );
      }
      return payout;
    });
    await audit({ orgId, actorId: req.authUser.id, action: "PAYOUT_RECORD", entityType: "PAYOUT", entityId: row.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "PAYOUT", entityId: row.id, action: "created" });
    return res.status(201).json({ ok: true, payout: serialize(row) });
  })
);
