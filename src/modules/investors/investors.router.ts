import { Router } from "express";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { investorCreateInput, investorUpdateInput, payoutInput, readInput } from "../../domain/api-input";
import { calcProfit, calcROI, investorHealth, sixMonthProjection } from "../../domain/finance";
import { canManageInvestors, canViewInvestors } from "../../domain/permissions";
import { investorAgreementSchema, investorCapitalSchema } from "../../domain/schemas";
import { audit } from "../../lib/audit";
import { asyncHandler, notFound } from "../../lib/errors";
import { assertDateUnlocked, businessDate, nonnegativePaisa, positivePaisa, requireOrgAccount } from "../../lib/guards";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requirePermission } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

export const investorsRouter = Router();

function slugifyInvestorName(name: string, id: string): string {
  const cleaned = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return cleaned || `investor-${id.slice(0, 8).toLowerCase()}`;
}

function buildInvestorSlugMap(investors: Array<{ id: string; name: string }>): Map<string, string> {
  const used = new Set<string>();
  const map = new Map<string, string>();
  for (const inv of investors) {
    const base = slugifyInvestorName(inv.name, inv.id);
    let candidate = base;
    let n = 2;
    while (used.has(candidate)) {
      candidate = `${base}-${n++}`;
    }
    used.add(candidate);
    map.set(inv.id, candidate);
  }
  return map;
}

investorsRouter.get(
  "/",
  requirePermission(canViewInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const dhakaNow = new Date(Date.now() + 6 * 60 * 60 * 1000);
    const curY = dhakaNow.getUTCFullYear();
    const curM = dhakaNow.getUTCMonth();
    const monthStart = `${curY}-${String(curM + 1).padStart(2, "0")}-01`;
    const sixAgoDate = new Date(Date.UTC(curY, curM - 5, 1));
    const sixMonthsAgo = sixAgoDate.toISOString().slice(0, 10);
    const now = new Date(Date.UTC(curY, curM, dhakaNow.getUTCDate()));

    const [investors, capTxns, agreements, payouts, acctTxns, salesMonth, expensesMonth, trailingSales, trailingExpenses] = await Promise.all([
      query<any>(`SELECT * FROM "Investor" WHERE "organizationId" = $1 ORDER BY "createdAt" ASC`, [orgId]),
      query<any>(`SELECT * FROM "InvestorCapitalTransaction" WHERE "organizationId" = $1 ORDER BY "txnDate" DESC, "createdAt" DESC`, [orgId]),
      query<any>(`SELECT * FROM "InvestorPayoutAgreement" WHERE "organizationId" = $1 ORDER BY "effectiveFrom" DESC`, [orgId]),
      query<any>(`SELECT * FROM "InvestorPayout" WHERE "organizationId" = $1 ORDER BY "periodYear" DESC, "periodMonth" DESC`, [orgId]),
      query<any>(
        `SELECT t."id", t."txnDate", t."amountPaisa", t."referenceType", t."referenceId", t."description", a."name" AS "accountName"
         FROM "AccountTransaction" t
         JOIN "FinancialAccount" a ON a."id" = t."accountId"
         WHERE t."organizationId" = $1 AND t."referenceType" IN ('INVESTOR_PAYOUT', 'INVESTOR_CAPITAL')
         ORDER BY t."txnDate" DESC, t."createdAt" DESC`,
        [orgId]
      ),
      queryOne<{ totalPaisa: number; cogsPaisa: number }>(`SELECT COALESCE(SUM("totalPaisa"),0) AS "totalPaisa", COALESCE(SUM("cogsPaisa"),0) AS "cogsPaisa" FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "invoiceDate" >= $2::date`, [orgId, monthStart]),
      queryOne<{ amountPaisa: number }>(
        `SELECT COALESCE(SUM(e."amountPaisa"),0) AS "amountPaisa"
         FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
         WHERE e."organizationId" = $1 AND c."direction" = 'EXPENSE' AND e."expenseDate" >= $2::date`,
        [orgId, monthStart]
      ),
      queryOne<{ totalPaisa: number; cogsPaisa: number }>(`SELECT COALESCE(SUM("totalPaisa"),0) AS "totalPaisa", COALESCE(SUM("cogsPaisa"),0) AS "cogsPaisa" FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "invoiceDate" >= $2::date`, [orgId, sixMonthsAgo]),
      queryOne<{ amountPaisa: number }>(
        `SELECT COALESCE(SUM(e."amountPaisa"),0) AS "amountPaisa"
         FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
         WHERE e."organizationId" = $1 AND c."direction" = 'EXPENSE' AND e."expenseDate" >= $2::date`,
        [orgId, sixMonthsAgo]
      ),
    ]);

    const capAccountById = new Map<string, string>();
    const payoutInstById = new Map<string, Array<{ id: string; txnDate: string; amountPaisa: number; accountName: string }>>();
    for (const t of acctTxns) {
      if (t.referenceType === "INVESTOR_CAPITAL" && t.referenceId) {
        capAccountById.set(t.referenceId, t.accountName);
      } else if (t.referenceType === "INVESTOR_PAYOUT" && t.referenceId) {
        const list = payoutInstById.get(t.referenceId) ?? [];
        list.push({ id: t.id, txnDate: t.txnDate, amountPaisa: Number(t.amountPaisa), accountName: t.accountName });
        payoutInstById.set(t.referenceId, list);
      }
    }

    const capByInv = new Map<string, any[]>();
    for (const c of capTxns) {
      const l = capByInv.get(c.investorId) ?? [];
      l.push({ ...c, accountName: capAccountById.get(c.id) ?? null });
      capByInv.set(c.investorId, l);
    }
    const agrByInv = new Map<string, any[]>();
    for (const a of agreements) { const l = agrByInv.get(a.investorId) ?? []; l.push(a); agrByInv.set(a.investorId, l); }
    const payByInv = new Map<string, any[]>();
    for (const p of payouts) {
      const l = payByInv.get(p.investorId) ?? [];
      l.push({ ...p, installments: payoutInstById.get(p.id) ?? [] });
      payByInv.set(p.investorId, l);
    }

    const slugMap = buildInvestorSlugMap(investors);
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
      if ((inv.status ?? "ACTIVE") === "ACTIVE") {
        totalMonthlyObligationPaisa += monthlyPayoutPaisa;
      }
      return {
        ...serialize(inv),
        slug: slugMap.get(inv.id) ?? inv.id,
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

    const q = req.query as Record<string, string | undefined>;
    const { page, limit, offset, hasPage } = parsePagination(q, 200, 500);
    const search = (q.search ?? "").trim().toLowerCase();
    const typeFilter = q.type && q.type !== "ALL" ? q.type : null;
    const statusFilter = q.status && q.status !== "ALL" ? q.status : null;

    const allWithEquity = enriched.map((inv) => ({
      ...inv,
      equityPct: totalCapitalPaisa > 0 ? Math.round((inv.capitalPaisa / totalCapitalPaisa) * 10000) / 100 : 0,
    }));
    const filtered = allWithEquity.filter((inv) => {
      if (typeFilter && inv.type !== typeFilter) return false;
      if (statusFilter && (inv.status ?? "ACTIVE") !== statusFilter) return false;
      if (!search) return true;
      return (
        inv.name.toLowerCase().includes(search) ||
        (inv.phone ?? "").toLowerCase().includes(search) ||
        (inv.address ?? "").toLowerCase().includes(search)
      );
    });
    const paged = hasPage ? filtered.slice(offset, offset + limit) : filtered.slice(0, limit);
    const totalPaidPaisaAll = allWithEquity.reduce((s, i) => s + Number(i.totalPaidPaisa || 0), 0);

    return res.json({
      investors: paged,
      pagination: buildPagination(filtered.length, page, limit),
      summary: {
        totalCount: allWithEquity.length,
        totalCapitalPaisa,
        totalMonthlyObligationPaisa,
        totalPaidPaisa: totalPaidPaisaAll,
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

investorsRouter.get(
  "/:id",
  requirePermission(canViewInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const key = decodeURIComponent(String(req.params.id)).trim().toLowerCase();
    const now = new Date();

    const [allInvestors, allCaps] = await Promise.all([
      query<any>(`SELECT * FROM "Investor" WHERE "organizationId" = $1 ORDER BY "createdAt" ASC`, [orgId]),
      query<{ investorId: string; type: string; amountPaisa: number }>(
        `SELECT "investorId", "type", "amountPaisa" FROM "InvestorCapitalTransaction" WHERE "organizationId" = $1`,
        [orgId]
      ),
    ]);

    const slugMap = buildInvestorSlugMap(allInvestors);
    const inv = allInvestors.find(
      (row) => row.id.toLowerCase() === key || (slugMap.get(row.id) ?? "").toLowerCase() === key
    );
    if (!inv) throw notFound("Investor not found");

    const totalOrgCapitalPaisa = allCaps.reduce(
      (sum, t) => sum + (t.type === "CAPITAL_WITHDRAWAL" ? -Number(t.amountPaisa) : Number(t.amountPaisa)),
      0
    );

    const [caps, agrs, pays, acctTxns] = await Promise.all([
      query<any>(
        `SELECT * FROM "InvestorCapitalTransaction" WHERE "organizationId" = $1 AND "investorId" = $2 ORDER BY "txnDate" DESC, "createdAt" DESC`,
        [orgId, inv.id]
      ),
      query<any>(
        `SELECT * FROM "InvestorPayoutAgreement" WHERE "organizationId" = $1 AND "investorId" = $2 ORDER BY "effectiveFrom" DESC`,
        [orgId, inv.id]
      ),
      query<any>(
        `SELECT * FROM "InvestorPayout" WHERE "organizationId" = $1 AND "investorId" = $2 ORDER BY "periodYear" DESC, "periodMonth" DESC`,
        [orgId, inv.id]
      ),
      query<any>(
        `SELECT t."id", t."txnDate", t."amountPaisa", t."referenceType", t."referenceId", a."name" AS "accountName"
         FROM "AccountTransaction" t
         JOIN "FinancialAccount" a ON a."id" = t."accountId"
         WHERE t."organizationId" = $1 AND t."referenceType" IN ('INVESTOR_PAYOUT', 'INVESTOR_CAPITAL')
         ORDER BY t."txnDate" DESC, t."createdAt" DESC`,
        [orgId]
      ),
    ]);

    const capAccountById = new Map<string, string>();
    const payoutInstById = new Map<string, Array<{ id: string; txnDate: string; amountPaisa: number; accountName: string }>>();
    for (const t of acctTxns) {
      if (t.referenceType === "INVESTOR_CAPITAL" && t.referenceId) {
        capAccountById.set(t.referenceId, t.accountName);
      } else if (t.referenceType === "INVESTOR_PAYOUT" && t.referenceId) {
        const list = payoutInstById.get(t.referenceId) ?? [];
        list.push({ id: t.id, txnDate: t.txnDate, amountPaisa: Number(t.amountPaisa), accountName: t.accountName });
        payoutInstById.set(t.referenceId, list);
      }
    }

    const capitalPaisa = caps.reduce(
      (sum, t) => sum + (t.type === "CAPITAL_WITHDRAWAL" ? -Number(t.amountPaisa) : Number(t.amountPaisa)),
      0
    );
    const activeAgreement = agrs.find((a) => new Date(a.effectiveFrom) <= now && (!a.effectiveTo || new Date(a.effectiveTo) >= now));
    const monthlyPayoutPaisa = activeAgreement ? Number(activeAgreement.monthlyPaisa) : 0;
    const totalPaidPaisa = pays.reduce((sum, p) => sum + Number(p.paidPaisa), 0);
    const totalDuePaisa = pays.reduce((sum, p) => sum + Math.max(0, Number(p.duePaisa) - Number(p.paidPaisa)), 0);

    return res.json({
      investor: {
        ...serialize(inv),
        slug: slugMap.get(inv.id) ?? inv.id,
        capitalTxns: serialize(caps.map((c) => ({ ...c, accountName: capAccountById.get(c.id) ?? null }))),
        agreements: serialize(agrs),
        payouts: serialize(pays.map((p) => ({ ...p, installments: payoutInstById.get(p.id) ?? [] }))),
        capitalPaisa,
        activeCapitalPaisa: capitalPaisa,
        monthlyPayoutPaisa,
        currentMonthlyPaisa: monthlyPayoutPaisa,
        totalPaidPaisa,
        totalDuePaisa,
        equityPct: totalOrgCapitalPaisa > 0 ? Math.round((capitalPaisa / totalOrgCapitalPaisa) * 10000) / 100 : 0,
        roiPct: calcROI(totalPaidPaisa, capitalPaisa),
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
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [invId, orgId, data.name.trim(), data.phone?.trim() || null, data.address?.trim() || null, data.notes?.trim() || null, data.type ?? "INVESTOR", data.status ?? "ACTIVE"],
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

investorsRouter.patch(
  "/:id",
  requirePermission(canManageInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const data = readInput(investorUpdateInput, req.body);
    const orgId = req.authUser.orgId;
    const id = String(req.params.id);
    const existing = await queryOne<any>(
      `SELECT * FROM "Investor" WHERE "id" = $1 AND "organizationId" = $2`,
      [id, orgId]
    );
    if (!existing) throw notFound("Investor not found");

    const updated = await queryOne<any>(
      `UPDATE "Investor"
       SET "name" = COALESCE($1, "name"),
           "phone" = CASE WHEN $2::boolean THEN $3 ELSE "phone" END,
           "address" = CASE WHEN $4::boolean THEN $5 ELSE "address" END,
           "notes" = CASE WHEN $6::boolean THEN $7 ELSE "notes" END,
           "type" = COALESCE($8, "type"),
           "status" = COALESCE($9, "status")
       WHERE "id" = $10 AND "organizationId" = $11
       RETURNING *`,
      [
        data.name?.trim() ?? null,
        data.phone !== undefined,
        data.phone ?? null,
        data.address !== undefined,
        data.address?.trim() || null,
        data.notes !== undefined,
        data.notes?.trim() || null,
        data.type ?? null,
        data.status ?? null,
        id,
        orgId,
      ]
    );

    await audit({ orgId, actorId: req.authUser.id, action: "INVESTOR_UPDATE", entityType: "INVESTOR", entityId: id });
    realtime.emitDashboardUpdated({ orgId, entityType: "INVESTOR", entityId: id, action: "updated" });
    return res.json({ ok: true, investor: serialize(updated) });
  })
);

investorsRouter.delete(
  "/:id",
  requirePermission(canManageInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const inv = await withTransaction(async (tx) => {
      const found = await queryOne<{ id: string; name: string }>(
        `SELECT "id","name" FROM "Investor" WHERE "id" = $1 AND "organizationId" = $2 FOR UPDATE`,
        [String(req.params.id), orgId],
        tx
      );
      if (!found) throw notFound("Investor not found");
      const [payouts, capTxns] = await Promise.all([
        query<{ id: string; payDate: string | null }>(`SELECT "id", "payDate" FROM "InvestorPayout" WHERE "organizationId" = $1 AND "investorId" = $2`, [orgId, found.id], tx),
        query<{ id: string; txnDate: string }>(`SELECT "id", "txnDate" FROM "InvestorCapitalTransaction" WHERE "organizationId" = $1 AND "investorId" = $2`, [orgId, found.id], tx),
      ]);
      // Ensure NO associated account transaction falls inside a locked daily closing date
      const payoutIds = payouts.map((p) => p.id);
      const capIds = capTxns.map((c) => c.id);
      const linkedTxnDates = await query<{ txnDate: string }>(
        `SELECT DISTINCT "txnDate"::text AS "txnDate" FROM "AccountTransaction"
         WHERE "organizationId" = $1
           AND (("referenceType" = 'INVESTOR_PAYOUT' AND "referenceId" = ANY($2::text[]))
             OR ("referenceType" = 'INVESTOR_CAPITAL' AND "referenceId" = ANY($3::text[])))`,
        [orgId, payoutIds, capIds],
        tx
      );
      for (const row of linkedTxnDates) {
        await assertDateUnlocked(orgId, String(row.txnDate).slice(0, 10), true, tx);
      }
      if (payoutIds.length > 0) {
        await query(`DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'INVESTOR_PAYOUT' AND "referenceId" = ANY($2::text[])`, [orgId, payoutIds], tx);
      }
      if (capIds.length > 0) {
        await query(`DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'INVESTOR_CAPITAL' AND "referenceId" = ANY($2::text[])`, [orgId, capIds], tx);
      }
      await query(`DELETE FROM "Investor" WHERE "id" = $1`, [found.id], tx);
      return found;
    });
    await audit({ orgId, actorId: req.authUser.id, action: "INVESTOR_DELETE", entityType: "INVESTOR", entityId: inv.id });
    realtime.emitDashboardUpdated({ orgId, entityType: "INVESTOR", entityId: inv.id, action: "deleted" });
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
      await assertDateUnlocked(orgId, body.txnDate, true, tx);
      const inv = await queryOne<{ id: string; name: string }>(
        `SELECT "id","name" FROM "Investor" WHERE "id" = $1 AND "organizationId" = $2 FOR UPDATE`,
        [String(req.params.id), orgId],
        tx
      );
      if (!inv) throw notFound("Investor not found");
      if (body.type === "CAPITAL_WITHDRAWAL") {
        const capAgg = await queryOne<{ netCap: number }>(
          `SELECT COALESCE(SUM(CASE WHEN "type" = 'CAPITAL_WITHDRAWAL' THEN -"amountPaisa" ELSE "amountPaisa" END), 0) AS "netCap"
           FROM "InvestorCapitalTransaction"
           WHERE "organizationId" = $1 AND "investorId" = $2`,
          [orgId, inv.id],
          tx
        );
        const currentCap = Number(capAgg?.netCap ?? 0);
        if (amt > currentCap) {
          throw new Error(`Withdrawal exceeds investor's current capital balance (৳${(currentCap / 100).toLocaleString("en-IN")})`);
        }
      }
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
    await audit({ orgId, actorId: req.authUser.id, action: "INVESTOR_CAPITAL_CREATE", entityType: "INVESTOR", entityId: row.investorId });
    realtime.emitDashboardUpdated({ orgId, entityType: "INVESTOR", entityId: row.investorId, action: "updated" });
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
      const nextAgr = await queryOne<{ effectiveFrom: string }>(
        `SELECT "effectiveFrom"::text AS "effectiveFrom" FROM "InvestorPayoutAgreement"
         WHERE "organizationId" = $1 AND "investorId" = $2 AND "effectiveFrom" > $3::date
         ORDER BY "effectiveFrom" ASC LIMIT 1`,
        [orgId, inv.id, body.effectiveFrom],
        tx
      );
      const effectiveTo = nextAgr ? new Date(businessDate(String(nextAgr.effectiveFrom).slice(0, 10)).getTime() - 86400000).toISOString().slice(0, 10) : null;
      const prevEnd = new Date(effectiveFrom.getTime() - 86400000).toISOString().slice(0, 10);
      await query(
        `UPDATE "InvestorPayoutAgreement" SET "effectiveTo" = $1::date WHERE "organizationId" = $2 AND "investorId" = $3 AND ("effectiveTo" IS NULL OR "effectiveTo" >= $4::date) AND "effectiveFrom" < $4::date`,
        [prevEnd, orgId, inv.id, body.effectiveFrom],
        tx
      );
      return queryOne(
        `INSERT INTO "InvestorPayoutAgreement" ("id","organizationId","investorId","monthlyPaisa","effectiveFrom","effectiveTo","reason","createdById")
         VALUES ($1,$2,$3,$4,$5::date,$6::date,$7,$8) RETURNING *`,
        [newId(), orgId, inv.id, monthlyPaisa, body.effectiveFrom, effectiveTo, body.reason ?? null, req.authUser.id],
        tx
      );
    });
    await audit({ orgId, actorId: req.authUser.id, action: "INVESTOR_AGREEMENT_CREATE", entityType: "INVESTOR", entityId: String(req.params.id) });
    realtime.emitDashboardUpdated({ orgId, entityType: "INVESTOR", entityId: String(req.params.id), action: "updated" });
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
    await assertDateUnlocked(orgId, payDateStr);
    if (!data.accountId) {
      throw new Error("Please select a Cash/Bank account to pay out the investor profit");
    }

    const row = await withTransaction(async (tx) => {
      const investor = await queryOne<{ id: string; name: string }>(`SELECT "id","name" FROM "Investor" WHERE "id" = $1 AND "organizationId" = $2`, [data.investorId, orgId], tx);
      if (!investor) throw notFound("Investor not found");
      await requireOrgAccount(tx, orgId, data.accountId);
      const agr = await query<any>(`SELECT * FROM "InvestorPayoutAgreement" WHERE "organizationId" = $1 AND "investorId" = $2 ORDER BY "effectiveFrom" DESC`, [orgId, data.investorId], tx);
      const pad2 = (n: number) => String(n).padStart(2, "0");
      const lastDay = new Date(Date.UTC(data.year, data.month, 0)).getUTCDate();
      const periodStartIso = `${data.year}-${pad2(data.month)}-01`;
      const periodEndIso = `${data.year}-${pad2(data.month)}-${pad2(lastDay)}`;
      const active = agr.find((a) => {
        const fromIso = String(a.effectiveFrom).slice(0, 10);
        const toIso = a.effectiveTo ? String(a.effectiveTo).slice(0, 10) : null;
        return fromIso <= periodEndIso && (!toIso || toIso >= periodStartIso);
      });
      const due = active ? Number(active.monthlyPaisa) : 0;

      const existing = await queryOne<any>(
        `SELECT * FROM "InvestorPayout" WHERE "organizationId" = $1 AND "investorId" = $2 AND "periodYear" = $3 AND "periodMonth" = $4`,
        [orgId, data.investorId, data.year, data.month],
        tx
      );
      const periodLabel = `${data.year}-${String(data.month).padStart(2, "0")}`;
      const existingPaid = existing ? Number(existing.paidPaisa) : 0;
      const effectiveDue = existing && Number(existing.duePaisa) > 0 ? Number(existing.duePaisa) : due;
      if (effectiveDue > 0) {
        const remaining = Math.max(0, effectiveDue - existingPaid);
        if (remaining <= 0) {
          throw new Error(`Monthly payout for ${periodLabel} is already fully paid (৳${(effectiveDue / 100).toLocaleString()}).`);
        }
        if (amt > remaining) {
          throw new Error(
            `Amount exceeds remaining due for ${periodLabel}. Remaining unpaid due is ৳${(remaining / 100).toLocaleString()}.`
          );
        }
      }
      const newPaid = existingPaid + amt;
      const status = effectiveDue > 0 ? (newPaid >= effectiveDue ? "PAID" : "PARTIAL") : newPaid > 0 ? "PAID" : "DUE";
      const payout = existing
        ? await queryOne<any>(
            `UPDATE "InvestorPayout" SET "duePaisa" = $1, "paidPaisa" = $2, "payDate" = $3::date, "method" = $4, "accountId" = $5, "reference" = $6, "notes" = $7, "status" = $8::"PayoutStatus" WHERE "id" = $9 RETURNING *`,
            [effectiveDue, newPaid, payDateStr, data.method ?? null, data.accountId || null, data.reference ?? null, data.notes ?? null, status, existing.id],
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

investorsRouter.delete(
  "/payouts/:payoutId",
  requirePermission(canManageInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const payoutId = String(req.params.payoutId);
    const orgId = req.authUser.orgId;

    const deleted = await withTransaction(async (tx) => {
      const existing = await queryOne<any>(
        `SELECT * FROM "InvestorPayout" WHERE "id" = $1 AND "organizationId" = $2 FOR UPDATE`,
        [payoutId, orgId],
        tx
      );
      if (!existing) throw notFound("Investor payout not found");
      if (existing.payDate) await assertDateUnlocked(orgId, String(existing.payDate).slice(0, 10), true, tx);
      // Check every installment's AccountTransaction date so no locked-date installment can be deleted
      const instDates = await query<{ txnDate: string }>(
        `SELECT DISTINCT "txnDate"::text AS "txnDate" FROM "AccountTransaction"
         WHERE "organizationId" = $1 AND "referenceType" = 'INVESTOR_PAYOUT' AND "referenceId" = $2`,
        [orgId, existing.id],
        tx
      );
      for (const d of instDates) {
        await assertDateUnlocked(orgId, String(d.txnDate).slice(0, 10), true, tx);
      }
      await query(
        `DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'INVESTOR_PAYOUT' AND "referenceId" = $2`,
        [orgId, existing.id],
        tx
      );
      await query(`DELETE FROM "InvestorPayout" WHERE "id" = $1 AND "organizationId" = $2`, [existing.id, orgId], tx);
      return existing;
    });

    await audit({ orgId, actorId: req.authUser.id, action: "PAYOUT_DELETE", entityType: "PAYOUT", entityId: deleted.id, oldJson: serialize(deleted) });
    realtime.emitDashboardUpdated({ orgId, entityType: "PAYOUT", entityId: deleted.id, action: "deleted" });
    return res.json({ ok: true, id: deleted.id });
  })
);

investorsRouter.delete(
  "/:id/capital/:txnId",
  requirePermission(canManageInvestors, "Owner only"),
  asyncHandler(async (req, res) => {
    const investorId = String(req.params.id);
    const txnId = String(req.params.txnId);
    const orgId = req.authUser.orgId;

    const deleted = await withTransaction(async (tx) => {
      const existing = await queryOne<any>(
        `SELECT * FROM "InvestorCapitalTransaction" WHERE "id" = $1 AND "investorId" = $2 AND "organizationId" = $3 FOR UPDATE`,
        [txnId, investorId, orgId],
        tx
      );
      if (!existing) throw notFound("Capital transaction not found");
      await assertDateUnlocked(orgId, String(existing.txnDate).slice(0, 10), true, tx);
      if (existing.type !== "CAPITAL_WITHDRAWAL") {
        const capAgg = await queryOne<{ netCap: number }>(
          `SELECT COALESCE(SUM(CASE WHEN "type" = 'CAPITAL_WITHDRAWAL' THEN -"amountPaisa" ELSE "amountPaisa" END), 0) AS "netCap"
           FROM "InvestorCapitalTransaction" WHERE "organizationId" = $1 AND "investorId" = $2 AND "id" <> $3`,
          [orgId, investorId, existing.id],
          tx
        );
        if (Number(capAgg?.netCap ?? 0) < 0) {
          throw new Error("Cannot delete this capital deposit because capital withdrawals would exceed remaining balance");
        }
      }
      await query(
        `DELETE FROM "AccountTransaction" WHERE "organizationId" = $1 AND "referenceType" = 'INVESTOR_CAPITAL' AND "referenceId" = $2`,
        [orgId, existing.id],
        tx
      );
      await query(`DELETE FROM "InvestorCapitalTransaction" WHERE "id" = $1 AND "organizationId" = $2`, [existing.id, orgId], tx);
      return existing;
    });

    await audit({ orgId, actorId: req.authUser.id, action: "INVESTOR_CAPITAL_DELETE", entityType: "INVESTOR", entityId: investorId, oldJson: serialize(deleted) });
    realtime.emitDashboardUpdated({ orgId, entityType: "INVESTOR", entityId: investorId, action: "updated" });
    return res.json({ ok: true, id: deleted.id });
  })
);
