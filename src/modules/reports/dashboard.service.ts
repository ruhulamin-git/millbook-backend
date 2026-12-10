import { query, queryOne } from "../../lib/db";
import { getDateFilter } from "../../domain/date-filter";
import { computeInvestorCoverage, computeMoneyFlow, computeStockDays, computeVerdict, generateActions, stockBand } from "../../domain/insights";
import { buildPnlReport } from "./pnl.service";

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;

export async function buildDashboardData(orgId: string, user: { id: string; role: string }, opts?: { month?: string; fromDate?: string; toDate?: string }) {
  const dateFilter = getDateFilter(opts ?? {});
  const now = dateFilter?.lte ?? new Date();
  const monthStart = dateFilter?.gte ?? new Date(now.getFullYear(), now.getMonth(), 1);
  const prevStart = new Date(monthStart.getFullYear(), monthStart.getMonth() - 1, 1);
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59);
  const from12m = new Date(now.getFullYear(), now.getMonth() - 11, 1);
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const d14Ago = new Date(now.getTime() - 14 * 86400000);

  const localDate = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const nowStr = localDate(now);
  const monthStartStr = localDate(monthStart);
  const prevStartStr = localDate(prevStart);
  const from12mStr = localDate(from12m);
  const todayStr = localDate(todayStart);

  const [
    salesMonth,
    salesPrev,
    expensesMonth,
    wheatCostMonth,
    accountBalances,
    balances,
    products,
    consumption,
    recentBatches,
    overdueSalesAgg,
    overdueSalesTop,
    payoutsDue,
    payoutsPaidMonth,
    criticalAlertsRow,
    closingToday,
    payablesAgg,
    prodToday,
    agreements,
    settings,
    sales12m,
    purchases12m,
    expenses12m,
    recentSales,
    recentPurchases,
    recentExpenses,
    recentPayments,
    pendingClosings,
    pendingCorrections,
    pendingStockTakes,
    openAlertsList,
    todaySalesAgg,
    todayReceipts,
  ] = await Promise.all([
    queryOne<{ totalPaisa: number; cogsPaisa: number }>(
      `SELECT COALESCE(SUM("totalPaisa"),0) AS "totalPaisa", COALESCE(SUM("cogsPaisa"),0) AS "cogsPaisa"
       FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "invoiceDate" >= $2::date AND "invoiceDate" <= $3::date`,
      [orgId, monthStartStr, nowStr]
    ),
    queryOne<{ totalPaisa: number; cogsPaisa: number }>(
      `SELECT COALESCE(SUM("totalPaisa"),0) AS "totalPaisa", COALESCE(SUM("cogsPaisa"),0) AS "cogsPaisa"
       FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "invoiceDate" >= $2::date AND "invoiceDate" < $3::date`,
      [orgId, prevStartStr, monthStartStr]
    ),
    query<{ amountPaisa: number; catName: string; direction: string }>(
      `SELECT e."amountPaisa", c."name" AS "catName", c."direction"
       FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
       WHERE e."organizationId" = $1 AND c."direction" = 'EXPENSE' AND e."expenseDate" >= $2::date AND e."expenseDate" <= $3::date`,
      [orgId, monthStartStr, nowStr]
    ),
    queryOne<{ total: number }>(
      `SELECT COALESCE(SUM(pi."lineTotalPaisa"),0) AS total FROM "PurchaseItem" pi JOIN "Purchase" p ON p."id" = pi."purchaseId"
       WHERE p."organizationId" = $1 AND p."status" = 'FINAL' AND p."purchaseDate" >= $2::date AND p."purchaseDate" <= $3::date`,
      [orgId, monthStartStr, nowStr]
    ),
    query<{ id: string; type: string; balancePaisa: number }>(
      `SELECT a."id", a."type",
              a."openingPaisa" + COALESCE((SELECT SUM(t."amountPaisa" * t."direction") FROM "AccountTransaction" t WHERE t."organizationId" = a."organizationId" AND t."accountId" = a."id"), 0) AS "balancePaisa"
       FROM "FinancialAccount" a WHERE a."organizationId" = $1 AND a."isActive" = true`,
      [orgId]
    ),
    query<any>(
      `SELECT ib.*, p."code", p."nameEn", p."nameBn" FROM "InventoryBalance" ib JOIN "Product" p ON p."id" = ib."productId" WHERE ib."organizationId" = $1`,
      [orgId]
    ),
    query<any>(`SELECT * FROM "Product" WHERE "organizationId" = $1`, [orgId]),
    query<{ productId: string; qtyBaseKg: number }>(
      `SELECT "productId", COALESCE(SUM(ABS("qtyBaseKg")),0) AS "qtyBaseKg" FROM "InventoryMovement"
       WHERE "organizationId" = $1 AND "type" = 'PRODUCTION_CONSUMPTION' AND "moveDate" >= $2::timestamp GROUP BY "productId"`,
      [orgId, d14Ago.toISOString()]
    ),
    query<any>(`SELECT * FROM "ProductionBatch" WHERE "organizationId" = $1 ORDER BY "batchDate" DESC LIMIT 7`, [orgId]),
    queryOne<{ duePaisa: number; cnt: number }>(
      `SELECT COALESCE(SUM("duePaisa"),0) AS "duePaisa", COUNT(*)::int AS cnt FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "duePaisa" > 0`,
      [orgId]
    ),
    query<{ invoiceDate: string; duePaisa: number; customerName: string }>(
      `SELECT s."invoiceDate", s."duePaisa", c."name" AS "customerName" FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId"
       WHERE s."organizationId" = $1 AND s."status" = 'FINAL' AND s."duePaisa" > 0 ORDER BY s."duePaisa" DESC LIMIT 50`,
      [orgId]
    ),
    query<{ duePaisa: number; investorName: string }>(
      `SELECT p."duePaisa", i."name" AS "investorName" FROM "InvestorPayout" p JOIN "Investor" i ON i."id" = p."investorId"
       WHERE p."organizationId" = $1 AND i."status" = 'ACTIVE' AND p."status" IN ('DUE','PARTIAL','OVERDUE')`,
      [orgId]
    ),
    query<{ paidPaisa: number }>(
      `SELECT "paidPaisa" FROM "InvestorPayout" WHERE "organizationId" = $1 AND "payDate" >= $2::date AND "payDate" <= $3::date`,
      [orgId, monthStartStr, nowStr]
    ),
    queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "Alert" WHERE "organizationId" = $1 AND "status" = 'OPEN' AND "severity" = 'CRITICAL'`, [orgId]),
    queryOne<{ status: string }>(`SELECT "status" FROM "DailyClosing" WHERE "organizationId" = $1 AND "businessDate" >= $2::date ORDER BY "businessDate" DESC LIMIT 1`, [orgId, todayStr]),
    queryOne<{ duePaisa: number; unpaidCount: number }>(
      `SELECT COALESCE(SUM("duePaisa"),0) AS "duePaisa", COUNT(*) FILTER (WHERE "duePaisa" > 0)::int AS "unpaidCount"
       FROM "Purchase" WHERE "organizationId" = $1 AND "status" = 'FINAL'`,
      [orgId]
    ),
    queryOne<{ wheatKg: number; totalOutputKg: number; cnt: number; avgYield: number }>(
      `SELECT COALESCE(SUM("wheatKg"),0) AS "wheatKg", COALESCE(SUM("totalOutputKg"),0) AS "totalOutputKg",
              COUNT(*)::int AS cnt, COALESCE(AVG("extractionPct"),0) AS "avgYield"
       FROM "ProductionBatch" WHERE "organizationId" = $1 AND "batchDate" >= $2::date`,
      [orgId, monthStartStr]
    ),
    query<any>(
      `SELECT a.* FROM "InvestorPayoutAgreement" a JOIN "Investor" i ON i."id" = a."investorId"
       WHERE a."organizationId" = $1 AND i."status" = 'ACTIVE'`,
      [orgId]
    ),
    query<{ key: string; value: string }>(`SELECT "key","value" FROM "AppSetting" WHERE "organizationId" = $1`, [orgId]),
    query<{ invoiceDate: string; totalPaisa: number; cogsPaisa: number }>(
      `SELECT "invoiceDate","totalPaisa","cogsPaisa" FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "invoiceDate" >= $2::date`,
      [orgId, from12mStr]
    ),
    query<{ purchaseDate: string; totalPaisa: number }>(
      `SELECT "purchaseDate","totalPaisa" FROM "Purchase" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "purchaseDate" >= $2::date`,
      [orgId, from12mStr]
    ),
    query<{ expenseDate: string; amountPaisa: number; direction: string }>(
      `SELECT e."expenseDate", e."amountPaisa", c."direction"
       FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
       WHERE e."organizationId" = $1 AND e."expenseDate" >= $2::date`,
      [orgId, from12mStr]
    ),
    query<any>(`SELECT s."id", s."invoiceNo", s."totalPaisa", s."duePaisa", s."createdAt", c."name" AS "customerName" FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId" WHERE s."organizationId" = $1 ORDER BY s."createdAt" DESC LIMIT 6`, [orgId]),
    query<any>(`SELECT p."id", p."refNumber", p."totalPaisa", p."duePaisa", p."createdAt", s."name" AS "supplierName" FROM "Purchase" p JOIN "Party" s ON s."id" = p."supplierId" WHERE p."organizationId" = $1 ORDER BY p."createdAt" DESC LIMIT 5`, [orgId]),
    query<any>(`SELECT e."id", e."description", e."amountPaisa", e."createdAt", c."name" AS "catName" FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId" WHERE e."organizationId" = $1 ORDER BY e."createdAt" DESC LIMIT 5`, [orgId]),
    query<any>(`SELECT p."id", p."direction", p."reference", p."amountPaisa", p."createdAt", pt."name" AS "partyName" FROM "Payment" p JOIN "Party" pt ON pt."id" = p."partyId" WHERE p."organizationId" = $1 ORDER BY p."createdAt" DESC LIMIT 5`, [orgId]),
    query<any>(`SELECT * FROM "DailyClosing" WHERE "organizationId" = $1 AND "status" = 'SUBMITTED' ORDER BY "businessDate" DESC LIMIT 5`, [orgId]),
    query<any>(`SELECT * FROM "CorrectionRequest" WHERE "organizationId" = $1 AND "status" = 'PENDING' ORDER BY "requestDate" DESC LIMIT 5`, [orgId]),
    query<any>(`SELECT * FROM "StockTake" WHERE "organizationId" = $1 AND "status" = 'PENDING' ORDER BY "takeDate" DESC LIMIT 5`, [orgId]),
    query<any>(`SELECT * FROM "Alert" WHERE "organizationId" = $1 AND "status" = 'OPEN' ORDER BY "createdAt" DESC LIMIT 6`, [orgId]),
    queryOne<{ totalPaisa: number; cnt: number }>(
      `SELECT COALESCE(SUM("totalPaisa"),0) AS "totalPaisa", COUNT(*)::int AS cnt FROM "Sale" WHERE "organizationId" = $1 AND "status" = 'FINAL' AND "invoiceDate" >= $2::date`,
      [orgId, todayStr]
    ),
    queryOne<{ amountPaisa: number }>(
      `SELECT COALESCE(SUM("amountPaisa"),0) AS "amountPaisa" FROM "Payment" WHERE "organizationId" = $1 AND "direction" = 'RECEIPT' AND "payDate" >= $2::date`,
      [orgId, todayStr]
    ),
  ]);

  const pnl = await buildPnlReport(orgId, { preset: "custom", opts: { from: monthStartStr, to: nowStr } }, false).catch(() => null);

  const revenue = pnl ? pnl.statement.revenue.netSales : Number(salesMonth?.totalPaisa ?? 0);
  const cogs = pnl ? pnl.statement.cogs.cogs : Number(salesMonth?.cogsPaisa ?? 0);
  const expenses = pnl ? pnl.statement.operatingExpenses.total : expensesMonth.reduce((a, e) => a + Number(e.amountPaisa), 0);
  const net = pnl ? pnl.statement.netProfit : revenue - cogs - expenses;
  const revenuePrev = Number(salesPrev?.totalPaisa ?? 0);
  const netPrev = revenuePrev - Number(salesPrev?.cogsPaisa ?? 0);

  let cashBank = 0, cash = 0, bank = 0;
  for (const a of accountBalances) {
    const bal = Number(a.balancePaisa ?? 0);
    cashBank += bal;
    if (a.type === "CASH") cash += bal;
    else bank += bal;
  }

  const receivables = Number(overdueSalesAgg?.duePaisa ?? 0);
  const payables = Number(payablesAgg?.duePaisa ?? 0);
  const unpaidPurchasesCount = Number(payablesAgg?.unpaidCount ?? 0);
  const criticalAlerts = Number(criticalAlertsRow?.cnt ?? 0);

  const overdueCustomers = overdueSalesTop
    .map((s) => ({ name: s.customerName, amountPaisa: Number(s.duePaisa), days: Math.floor((now.getTime() - new Date(s.invoiceDate).getTime()) / 86400000) }))
    .filter((c) => c.days > 14)
    .sort((a, b) => b.amountPaisa - a.amountPaisa);

  const usageByProduct = new Map(consumption.map((m) => [m.productId, Number(m.qtyBaseKg)]));

  const stock = balances.map((b) => {
    const daily = (usageByProduct.get(b.productId) ?? 0) / 14;
    const kg = Number(b.qtyBaseKg);
    const days = computeStockDays(kg, daily);
    return {
      productId: b.productId,
      code: b.code,
      product: b.nameEn,
      productBn: b.nameBn,
      kg,
      days: Number.isFinite(days) ? days : null,
      band: stockBand(days),
      valuePaisa: Number(b.valuePaisa),
    };
  });

  const inventoryValue = stock.reduce((a, s) => a + s.valuePaisa, 0);
  const lowStock = products
    .filter((p) => p.tracked && p.reorderKg)
    .map((p) => {
      const b = balances.find((x) => x.productId === p.id);
      return { product: p.nameEn, kg: b ? Number(b.qtyBaseKg) : 0, minKg: Number(p.reorderKg) };
    })
    .filter((s) => s.kg < s.minKg);

  const activeMonthly = agreements
    .filter((a) => new Date(a.effectiveFrom) <= now && (!a.effectiveTo || new Date(a.effectiveTo) >= now))
    .reduce((sum, a) => sum + Number(a.monthlyPaisa), 0);
  const coverage = computeInvestorCoverage(net, activeMonthly);
  const getSetting = (k: string, fb: string) => settings.find((s) => s.key === k)?.value ?? fb;
  const lastBatch = recentBatches[0];

  const actions = generateActions({
    overdueCustomers,
    stock: stock.map((s) => ({ product: s.product, kg: s.kg, dailyUsageKg: (usageByProduct.get(s.productId) ?? 0) / 14 })),
    lastExtractionPct: lastBatch ? Number(lastBatch.extractionPct) : undefined,
    extractionMin: parseFloat(getSetting("EXTRACTION_MIN", "68")),
    extractionMax: parseFloat(getSetting("EXTRACTION_MAX", "78")),
    closingSubmittedToday: closingToday?.status === "SUBMITTED" || closingToday?.status === "APPROVED",
    upcomingPayout: payoutsDue[0]
      ? { investor: payoutsDue[0].investorName, amountPaisa: Number(payoutsDue[0].duePaisa), dueInDays: Math.max(0, Math.ceil((endOfMonth.getTime() - now.getTime()) / 86400000)) }
      : undefined,
    criticalAlerts,
    unpaidPurchases: { count: unpaidPurchasesCount, amountPaisa: payables },
    lowStock,
  });

  const verdict = computeVerdict({ netPaisa: net, prevNetPaisa: netPrev, coverage, overdueCustomerCount: overdueCustomers.length, criticalAlerts });
  const wheatCost = Number(wheatCostMonth?.total ?? 0);
  const wagesElectricity = expensesMonth.filter((e) => /electricity|labor|salary|wage/i.test(e.catName)).reduce((a, e) => a + Number(e.amountPaisa), 0);
  const moneyFlow = computeMoneyFlow({
    revenue,
    wheatCost,
    wagesElectricity,
    transportOther: expenses - wagesElectricity,
    investorPayouts: payoutsPaidMonth.length > 0 ? payoutsPaidMonth.reduce((a, p) => a + Number(p.paidPaisa), 0) : activeMonthly,
  });

  type Point = { label: string; revenue: number; purchases: number; expenses: number; profit: number };
  const dailyMap = new Map<string, Point>();
  const monthMap = new Map<string, Point>();
  const blank = (label: string): Point => ({ label, revenue: 0, purchases: 0, expenses: 0, profit: 0 });
  const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    dailyMap.set(dayKey(d), blank(WEEKDAYS[d.getDay()]));
  }
  for (let i = 11; i >= 0; i--) {
    const d = new Date();
    d.setMonth(d.getMonth() - i);
    monthMap.set(monthKey(d), blank(MONTHS_SHORT[d.getMonth()]));
  }
  for (const s of sales12m) {
    const dt = new Date(s.invoiceDate);
    const kd = dayKey(dt);
    const km = monthKey(dt);
    const rev = Number(s.totalPaisa);
    const prof = rev - Number(s.cogsPaisa);
    if (dailyMap.has(kd)) { dailyMap.get(kd)!.revenue += rev; dailyMap.get(kd)!.profit += prof; }
    if (monthMap.has(km)) { monthMap.get(km)!.revenue += rev; monthMap.get(km)!.profit += prof; }
  }
  for (const p of purchases12m) {
    const dt = new Date(p.purchaseDate);
    const kd = dayKey(dt);
    const km = monthKey(dt);
    if (dailyMap.has(kd)) dailyMap.get(kd)!.purchases += Number(p.totalPaisa);
    if (monthMap.has(km)) monthMap.get(km)!.purchases += Number(p.totalPaisa);
  }
  for (const e of expenses12m) {
    const dt = new Date(e.expenseDate);
    const kd = dayKey(dt);
    const km = monthKey(dt);
    const amt = Number(e.amountPaisa);
    if (e.direction === "INCOME") {
      if (dailyMap.has(kd)) dailyMap.get(kd)!.profit += amt;
      if (monthMap.has(km)) monthMap.get(km)!.profit += amt;
    } else {
      if (dailyMap.has(kd)) { dailyMap.get(kd)!.expenses += amt; dailyMap.get(kd)!.profit -= amt; }
      if (monthMap.has(km)) { monthMap.get(km)!.expenses += amt; monthMap.get(km)!.profit -= amt; }
    }
  }

  const activity = [
    ...recentSales.map((s) => ({ id: s.id, kind: "Sale", href: `/sales/${String(s.invoiceNo || s.id).toLowerCase()}`, ref: s.invoiceNo, party: s.customerName, amountPaisa: Number(s.totalPaisa), status: Number(s.duePaisa) === 0 ? "Paid" : "Due", at: new Date(s.createdAt).toISOString() })),
    ...recentPurchases.map((p) => ({ id: p.id, kind: "Purchase", href: "/purchases", ref: p.refNumber ?? p.id.slice(0, 6), party: p.supplierName, amountPaisa: Number(p.totalPaisa), status: Number(p.duePaisa) === 0 ? "Paid" : "Due", at: new Date(p.createdAt).toISOString() })),
    ...recentExpenses.map((e) => ({ id: e.id, kind: "Expense", href: "/expenses", ref: e.catName, party: e.description, amountPaisa: Number(e.amountPaisa), status: "Logged", at: new Date(e.createdAt).toISOString() })),
    ...recentPayments.map((p) => ({ id: p.id, kind: p.direction === "RECEIPT" ? "Receipt" : "Payment", href: "/payments", ref: p.reference ?? p.id.slice(0, 6), party: p.partyName, amountPaisa: Number(p.amountPaisa), status: p.direction, at: new Date(p.createdAt).toISOString() })),
  ]
    .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime())
    .slice(0, 8);

  const approvalQueue = [
    ...pendingClosings.map((c) => ({ id: c.id, kind: "CLOSING" as const, title: `Daily Closing (${String(c.businessDate).slice(0, 10)})`, subtitle: `Variance: ৳${(Number(c.variancePaisa) / 100).toLocaleString()}`, status: "Pending", href: "/closing" })),
    ...pendingCorrections.map((c) => ({ id: c.id, kind: "CORRECTION" as const, title: `${c.entityType} Correction`, subtitle: c.reason, status: "Pending", href: "/corrections" })),
    ...pendingStockTakes.map((s) => ({ id: s.id, kind: "STOCKTAKE" as const, title: `Stock Take (${String(s.takeDate).slice(0, 10)})`, subtitle: s.reason ?? "Physical verification", status: "Pending", href: "/stock?tab=stocktakes" })),
    ...openAlertsList.map((a) => ({ id: a.id, kind: "ALERT" as const, title: a.title, subtitle: a.message, status: a.severity === "CRITICAL" ? "Critical" : "Warning", href: "/alerts" })),
  ].slice(0, 6);

  const yieldSeries = [...recentBatches].reverse().map((b) => ({
    label: b.batchNo.slice(-4),
    extractionPct: Number(b.extractionPct),
    outputKg: Number(b.totalOutputKg),
  }));

  return {
    role: user.role,
    verdict,
    coverage: { ...coverage, ratio: Number.isFinite(coverage.ratio) ? coverage.ratio : null },
    actions,
    moneyFlow,
    kpis: {
      revenue,
      net,
      cash,
      bank,
      cashBank,
      receivables,
      payables,
      inventoryValue,
      expenses,
      deltaRevenue: revenuePrev > 0 ? Math.round(((revenue - revenuePrev) / revenuePrev) * 1000) / 10 : 0,
      deltaNet: netPrev !== 0 ? Math.round(((net - netPrev) / Math.abs(netPrev)) * 1000) / 10 : 0,
    },
    today: {
      salesPaisa: Number(todaySalesAgg?.totalPaisa ?? 0),
      salesCount: Number(todaySalesAgg?.cnt ?? 0),
      receiptsPaisa: Number(todayReceipts?.amountPaisa ?? 0),
      closingStatus: closingToday?.status ?? "OPEN",
    },
    production: {
      outputKg: Number(prodToday?.totalOutputKg ?? 0),
      wheatKg: Number(prodToday?.wheatKg ?? 0),
      batches: Number(prodToday?.cnt ?? 0),
      yieldPct: Number(prodToday?.avgYield ?? 0),
      yieldSeries,
    },
    stock,
    approvals: {
      closings: pendingClosings.length,
      corrections: pendingCorrections.length,
      stockTakes: pendingStockTakes.length,
      criticalAlerts,
      total: pendingClosings.length + pendingCorrections.length + pendingStockTakes.length + criticalAlerts,
      items: approvalQueue,
    },
    series: { daily: [...dailyMap.values()], monthly: [...monthMap.values()] },
    activity,
  };
}
