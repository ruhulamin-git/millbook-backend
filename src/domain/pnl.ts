/* ============================================================
   /lib/pnl — pure, framework-free Profit & Loss engine.

   Accrual, inventory-aware, production-aware, product-aware.
   All amounts are integer paisa. The engine NEVER reads cash
   flow: revenue comes from invoices, cost from inventory issue
   and production — not from receipts/payments.
   ============================================================ */

export type PType = "RAW_MATERIAL" | "FINISHED_GOOD" | "BY_PRODUCT" | "WASTE";
export type PnlGroup =
  | "DIRECT_PRODUCTION"
  | "ADMIN"
  | "SELLING"
  | "FACTORY_OVERHEAD"
  | "DEPRECIATION"
  | "FINANCE"
  | "TAX"
  | "OTHER_OPERATING_INCOME"
  | "NON_OPERATING_INCOME"
  | "NON_OPERATING_EXPENSE";

export interface PnlPeriod { start: Date; end: Date; label: string }

export interface PnlSaleItem { productId: string; productName: string; productType: PType; qtyKg: number; revenue: number; cogs: number }
export interface PnlSale {
  id: string; invoiceNo: string; date: Date; customer: string;
  subtotal: number; discount: number; total: number; cogs: number; items: PnlSaleItem[];
}
export interface PnlReturn { id: string; date: Date; amount: number; productId?: string | null; qtyKg?: number }
export interface PnlPurchase {
  id: string; date: Date; supplier: string;
  subtotal: number; discount: number; returnAmount: number; transport: number; otherCost: number;
}
export interface PnlExpense {
  id: string; date: Date; category: string; group: PnlGroup; direction: "EXPENSE" | "INCOME"; amount: number; description: string;
}
export interface PnlProduction {
  id: string; batchNo: string; date: Date; wheatKg: number; wheatCost: number; directCost: number; wastageKg: number;
  outputs: { productId: string; productType: PType; qtyKg: number; cost: number }[];
}
export interface PnlInventoryProduct { productId: string; name: string; type: PType; openingValue: number; closingValue: number }

export interface PnlInput {
  period: PnlPeriod;
  sales: PnlSale[];
  salesReturns: PnlReturn[];
  purchases: PnlPurchase[];
  expenses: PnlExpense[];
  production: PnlProduction[];
  inventory: PnlInventoryProduct[];
  /** transaction COGS already stored on sales (Σ item qty × unitCost) */
  transactionCogs: number;
  /** optional tax rate applied only when no explicit tax entries exist */
  taxRatePct?: number;
}

export interface PnlWarning { code: string; severity: "error" | "warning" | "info"; message: string }

export interface ProductProfitRow {
  productId: string; name: string; type: PType;
  qtyKg: number; revenue: number; avgPrice: number; cogs: number; grossProfit: number; marginPct: number;
}

export interface PnlStatement {
  period: { start: string; end: string; label: string };
  revenue: {
    flourSales: number; byProductSales: number; otherProductSales: number; otherOperatingIncome: number;
    grossSales: number; salesReturns: number; salesDiscounts: number; netSales: number;
  };
  cogs: {
    openingRawMaterial: number; purchases: number; purchaseReturns: number; purchaseDiscounts: number;
    inwardFreight: number; directPurchaseCosts: number; netPurchases: number;
    closingRawMaterial: number; rawMaterialConsumed: number;
    directProductionCosts: number; batchDirectCost: number; categoryDirectCost: number; costOfProduction: number;
    openingFinishedGoods: number; closingFinishedGoods: number;
    cogs: number; transactionCogs: number; variance: number;
  };
  grossProfit: number; grossMarginPct: number;
  operatingExpenses: { admin: number; selling: number; factoryOverhead: number; depreciation: number; total: number };
  operatingProfit: number; operatingMarginPct: number;
  other: { otherOperatingIncome: number; nonOperatingIncome: number; totalIncome: number; nonOperatingExpense: number; financeCosts: number };
  profitBeforeTax: number;
  tax: number;
  netProfit: number; netMarginPct: number;
  ratios: { cogsPct: number; expensePct: number };
  production: {
    wheatKg: number; flourKg: number; branKg: number; otherKg: number; totalOutputKg: number; wastageKg: number;
    flourYieldPct: number; overallYieldPct: number; wastagePct: number;
    costPerKgWheat: number; costPerKgFlour: number; avgSellingPerKg: number; grossProfitPerKg: number; soldKg: number;
  };
  productProfitability: ProductProfitRow[];
  warnings: PnlWarning[];
}

const s = (n: number) => Math.round(n);
const pct = (a: number, b: number) => (b !== 0 ? s((a / b) * 10000) / 100 : 0);

export function computePnl(input: PnlInput): PnlStatement {
  const { sales, salesReturns, purchases, expenses, production, inventory } = input;

  // ---------- Revenue ----------
  const isFlour = (t: PType) => t === "FINISHED_GOOD";
  const isByProduct = (t: PType) => t === "BY_PRODUCT";

  let grossSales = 0, salesDiscounts = 0;
  const byProduct = new Map<string, ProductProfitRow>();
  let soldKg = 0;
  for (const sale of sales) {
    grossSales += sale.subtotal;
    salesDiscounts += sale.discount;
    for (const it of sale.items) {
      soldKg += it.qtyKg;
      const row = byProduct.get(it.productId) ?? { productId: it.productId, name: it.productName, type: it.productType, qtyKg: 0, revenue: 0, avgPrice: 0, cogs: 0, grossProfit: 0, marginPct: 0 };
      row.qtyKg += it.qtyKg; row.revenue += it.revenue; row.cogs += it.cogs;
      byProduct.set(it.productId, row);
    }
  }
  for (const r of byProduct.values()) {
    row_finalise(r);
  }
  const productProfitability = [...byProduct.values()].sort((a, b) => b.revenue - a.revenue);

  const flavourSales = productProfitability.filter((p) => isFlour(p.type)).reduce((a, p) => a + p.revenue, 0);
  const byProductSales = productProfitability.filter((p) => isByProduct(p.type)).reduce((a, p) => a + p.revenue, 0);
  const otherProductSales = productProfitability.filter((p) => !isFlour(p.type) && !isByProduct(p.type)).reduce((a, p) => a + p.revenue, 0);
  const salesReturnsTotal = salesReturns.reduce((a, r) => a + r.amount, 0);

  const otherOperatingIncome = expenses.filter((e) => e.group === "OTHER_OPERATING_INCOME" && e.direction === "INCOME").reduce((a, e) => a + e.amount, 0);
  const netSales = grossSales - salesReturnsTotal - salesDiscounts;

  // ---------- COGS (manufacturing reconciliation from inventory movements) ----------
  const raw = inventory.filter((p) => p.type === "RAW_MATERIAL");
  const fg = inventory.filter((p) => p.type !== "RAW_MATERIAL");
  const openingRawMaterial = s(raw.reduce((a, p) => a + p.openingValue, 0));
  const closingRawMaterial = s(raw.reduce((a, p) => a + p.closingValue, 0));
  const openingFinishedGoods = s(fg.reduce((a, p) => a + p.openingValue, 0));
  const closingFinishedGoods = s(fg.reduce((a, p) => a + p.closingValue, 0));

  const purchasesTotal = s(purchases.reduce((a, p) => a + p.subtotal, 0));
  const purchaseReturns = s(purchases.reduce((a, p) => a + p.returnAmount, 0));
  const purchaseDiscounts = s(purchases.reduce((a, p) => a + p.discount, 0));
  const inwardFreight = s(purchases.reduce((a, p) => a + p.transport, 0));
  const directPurchaseCosts = s(purchases.reduce((a, p) => a + p.otherCost, 0));
  const netPurchases = purchasesTotal - purchaseReturns - purchaseDiscounts;

  const rawMaterialConsumed = openingRawMaterial + netPurchases + inwardFreight + directPurchaseCosts - closingRawMaterial;

  const batchDirectCost = s(production.reduce((a, b) => a + b.directCost, 0));
  const categoryDirectCost = s(expenses.filter((e) => e.group === "DIRECT_PRODUCTION" && e.direction === "EXPENSE").reduce((a, e) => a + e.amount, 0));
  const directProductionCosts = batchDirectCost + categoryDirectCost;
  const costOfProduction = rawMaterialConsumed + directProductionCosts;

  const cogs = openingFinishedGoods + costOfProduction - closingFinishedGoods;
  const variance = cogs - input.transactionCogs;

  const grossProfit = netSales - cogs;

  // ---------- Operating expenses (finance & tax excluded; direct production excluded) ----------
  const expSum = (g: PnlGroup) => s(expenses.filter((e) => e.group === g && e.direction === "EXPENSE").reduce((a, e) => a + e.amount, 0));
  const admin = expSum("ADMIN");
  const selling = expSum("SELLING");
  const factoryOverhead = expSum("FACTORY_OVERHEAD");
  const depreciation = expSum("DEPRECIATION");
  const totalOpex = admin + selling + factoryOverhead + depreciation;
  const operatingProfit = grossProfit - totalOpex;

  // ---------- Other / non-operating ----------
  const nonOperatingIncome = expenses.filter((e) => e.group === "NON_OPERATING_INCOME" && e.direction === "INCOME").reduce((a, e) => a + e.amount, 0);
  const totalIncome = otherOperatingIncome + nonOperatingIncome;
  const nonOperatingExpense = expSum("NON_OPERATING_EXPENSE");
  const financeCosts = expSum("FINANCE");
  const profitBeforeTax = operatingProfit + totalIncome - nonOperatingExpense - financeCosts;

  // ---------- Tax ----------
  const explicitTax = expSum("TAX");
  const tax = explicitTax > 0 ? explicitTax : input.taxRatePct && profitBeforeTax > 0 ? s((profitBeforeTax * input.taxRatePct) / 100) : 0;
  const netProfit = profitBeforeTax - tax;

  // ---------- Production analysis ----------
  const wheatKg = production.reduce((a, b) => a + b.wheatKg, 0);
  const wheatCost = production.reduce((a, b) => a + b.wheatCost, 0);
  const wastageKg = production.reduce((a, b) => a + b.wastageKg, 0);
  let flourKg = 0, branKg = 0, otherKg = 0, totalOutputKg = 0;
  for (const b of production) {
    for (const o of b.outputs) {
      totalOutputKg += o.qtyKg;
      if (isFlour(o.productType)) flourKg += o.qtyKg;
      else if (isByProduct(o.productType)) branKg += o.qtyKg;
      else otherKg += o.qtyKg;
    }
  }

  // ---------- Warnings ----------
  const warnings: PnlWarning[] = [];
  if (cogs > netSales && netSales > 0) warnings.push({ code: "COGS_GT_SALES", severity: "error", message: "Cost of goods sold exceeds net sales — check inventory valuation and pricing." });
  const negInv = inventory.filter((p) => p.closingValue < 0);
  if (negInv.length) warnings.push({ code: "NEGATIVE_INVENTORY", severity: "error", message: `Negative inventory valuation for: ${negInv.map((p) => p.name).join(", ")}.` });
  if (wheatKg > 0 && wastageKg / wheatKg > 0.15) warnings.push({ code: "HIGH_WASTAGE", severity: "warning", message: `Wastage is ${pct(wastageKg, wheatKg)}% of wheat input (above 15%).` });
  if (batchDirectCost > 0 && categoryDirectCost > 0) warnings.push({ code: "DIRECT_COST_DOUBLE", severity: "warning", message: "Direct production cost recorded both on production batches and as DIRECT_PRODUCTION expense categories — verify no double counting." });
  const missingTax = explicitTax === 0 && tax === 0 && profitBeforeTax > 0;
  if (missingTax) warnings.push({ code: "NO_TAX", severity: "info", message: "No tax rate set and no tax entries for a profitable period; net profit is before tax. Set the standard rate in Settings." });
  if (input.transactionCogs > 0 && netSales > 0 && Math.abs(variance) / netSales > 0.02) warnings.push({ code: "COGS_VARIANCE", severity: "warning", message: `Inventory-derived COGS differs from transaction COGS by ৳${(Math.abs(variance) / 100).toLocaleString("en-IN")} (wastage/adjustments).` });
  const salesNoItems = sales.filter((x) => x.items.length === 0).length;
  if (salesNoItems) warnings.push({ code: "SALE_NO_ITEM", severity: "error", message: `${salesNoItems} invoice(s) have no product lines.` });
  if (production.length === 0 && netSales > 0 && closingFinishedGoods === 0) warnings.push({ code: "NO_INVENTORY", severity: "info", message: "No production/inventory in this period — COGS relies on purchased goods." });

  return {
    period: { start: input.period.start.toISOString(), end: input.period.end.toISOString(), label: input.period.label },
    revenue: { flourSales: flavourSales, byProductSales, otherProductSales, otherOperatingIncome, grossSales, salesReturns: salesReturnsTotal, salesDiscounts, netSales },
    cogs: {
      openingRawMaterial, purchases: purchasesTotal, purchaseReturns, purchaseDiscounts, inwardFreight, directPurchaseCosts, netPurchases,
      closingRawMaterial, rawMaterialConsumed, directProductionCosts, batchDirectCost, categoryDirectCost, costOfProduction,
      openingFinishedGoods, closingFinishedGoods, cogs, transactionCogs: input.transactionCogs, variance,
    },
    grossProfit, grossMarginPct: pct(grossProfit, netSales),
    operatingExpenses: { admin, selling, factoryOverhead, depreciation, total: totalOpex },
    operatingProfit, operatingMarginPct: pct(operatingProfit, netSales),
    other: { otherOperatingIncome, nonOperatingIncome, totalIncome, nonOperatingExpense, financeCosts },
    profitBeforeTax,
    tax,
    netProfit, netMarginPct: pct(netProfit, netSales),
    ratios: { cogsPct: pct(cogs, netSales), expensePct: pct(totalOpex, netSales) },
    production: {
      wheatKg, flourKg, branKg, otherKg, totalOutputKg, wastageKg,
      flourYieldPct: pct(flourKg, wheatKg), overallYieldPct: pct(totalOutputKg, wheatKg), wastagePct: pct(wastageKg, wheatKg),
      costPerKgWheat: wheatKg > 0 ? s(wheatCost / wheatKg) : 0,
      costPerKgFlour: flourKg > 0 ? s(costOfProduction / flourKg) : 0,
      avgSellingPerKg: soldKg > 0 ? s(netSales / soldKg) : 0,
      grossProfitPerKg: soldKg > 0 ? s(grossProfit / soldKg) : 0,
      soldKg,
    },
    productProfitability,
    warnings,
  };
}

function row_finalise(r: ProductProfitRow) {
  r.avgPrice = r.qtyKg > 0 ? s(r.revenue / r.qtyKg) : 0;
  r.grossProfit = r.revenue - r.cogs;
  r.marginPct = r.revenue > 0 ? s((r.grossProfit / r.revenue) * 10000) / 100 : 0;
}

/* ---------------- Data readiness / heads-up ---------------- */

export interface ReadinessItem {
  key: string;
  area: "Sales" | "Purchases" | "Expenses" | "Tax" | "Masters";
  status: "ok" | "missing" | "info";
  message: string;
  href: string;
}

/** Heads-up check over the three feeds (Sales / Purchases / Expenses) + tax, so nothing is silently missing. */
export function assessPnlReadiness(input: PnlInput, taxRatePct: number): ReadinessItem[] {
  const out: ReadinessItem[] = [];
  const hasSales = input.sales.length > 0;
  const hasPurchases = input.purchases.length > 0;
  const hasProduction = input.production.length > 0;
  const hasExpenses = input.expenses.some((e) => e.direction === "EXPENSE" && ["ADMIN", "SELLING", "FACTORY_OVERHEAD", "DEPRECIATION"].includes(e.group));
  const hasDirectCost = input.expenses.some((e) => e.group === "DIRECT_PRODUCTION") || input.production.some((b) => b.directCost > 0);
  const openingTotal = input.inventory.reduce((a, p) => a + p.openingValue, 0);

  out.push(hasSales
    ? { key: "sales", area: "Sales", status: "ok", message: `${input.sales.length} invoice(s) feed revenue.`, href: "/sales" }
    : { key: "sales", area: "Sales", status: "missing", message: "No sales recorded for this period — enter sales in the Sales module.", href: "/sales" });

  out.push(hasPurchases || hasProduction
    ? { key: "purchases", area: "Purchases", status: "ok", message: `${input.purchases.length} purchase(s)${hasProduction ? ` + ${input.production.length} production batch(es)` : ""} feed COGS.`, href: "/purchases" }
    : { key: "purchases", area: "Purchases", status: "missing", message: "No purchases or production for this period — COGS has no source. Enter purchases (raw material).", href: "/purchases" });

  out.push(hasExpenses
    ? { key: "expenses", area: "Expenses", status: "ok", message: "Operating expenses recorded.", href: "/expenses" }
    : { key: "expenses", area: "Expenses", status: "missing", message: "No operating expenses recorded — enter them in the Expenses module.", href: "/expenses" });

  if (!hasDirectCost && hasProduction) {
    out.push({ key: "directcost", area: "Expenses", status: "info", message: "No direct production cost entered — add labor/electricity/fuel on the batch or as a DIRECT_PRODUCTION category.", href: "/production" });
  }
  if (openingTotal === 0 && hasSales) {
    out.push({ key: "opening", area: "Masters", status: "info", message: "No opening stock recorded — opening inventory is assumed to be zero.", href: "/stock" });
  }
  out.push(taxRatePct > 0
    ? { key: "tax", area: "Tax", status: "ok", message: `Tax is applied automatically at ${taxRatePct}% when no explicit tax entries exist.`, href: "/settings" }
    : { key: "tax", area: "Tax", status: "missing", message: "Tax rate is not set — set the standard rate (e.g. 15%).", href: "/settings" });

  return out;
}

/* ---------------- Period helpers ---------------- */

export type PeriodPreset =
  | "today" | "yesterday" | "this_week" | "this_month" | "prev_month" | "last_month"
  | "this_quarter" | "last_6m"
  | "this_year" | "last_year" | "this_fy" | "last_fy" | "custom"
  | "month" | "year" | "day";

/** P&L is only meaningful on a monthly, 6-monthly or yearly basis — no day/week granularity. */
export const PNL_ALLOWED_PRESETS: PeriodPreset[] = [
  "this_month", "prev_month", "month", "last_6m",
  "this_year", "last_year", "year", "this_fy", "last_fy",
];

export function isAllowedPnlPreset(p: string): p is PeriodPreset {
  return (PNL_ALLOWED_PRESETS as string[]).includes(p);
}

export interface PeriodDef { start: Date; end: Date; label: string }

export function startOfDay(d: Date) { return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0); }
export function endOfDay(d: Date) { return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999); }
export function startOfMonth(d: Date) { return new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0); }
export function endOfMonth(d: Date) { return new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999); }

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Bangladesh financial year: July (month index 6) → June. */
export function fyStart(d: Date): Date {
  const y = d.getMonth() >= 6 ? d.getFullYear() : d.getFullYear() - 1;
  return new Date(y, 6, 1, 0, 0, 0, 0);
}
export function fyLabel(d: Date): string {
  const y = fyStart(d).getFullYear();
  return `FY ${y}-${String((y + 1) % 100).padStart(2, "0")}`;
}

export function resolvePeriod(preset: PeriodPreset, opts: { date?: string; month?: number; year?: number; from?: string; to?: string } = {}): PeriodDef {
  const now = opts.date ? new Date(opts.date) : new Date();
  switch (preset) {
    case "today": return { start: startOfDay(now), end: endOfDay(now), label: fmt(now) };
    case "yesterday": { const y = new Date(now); y.setDate(y.getDate() - 1); return { start: startOfDay(y), end: endOfDay(y), label: fmt(y) }; }
    case "day": { const d = opts.date ? new Date(opts.date) : now; return { start: startOfDay(d), end: endOfDay(d), label: fmt(d) }; }
    case "this_week": { const d = new Date(now); const day = (d.getDay() + 6) % 7; d.setDate(d.getDate() - day); return { start: startOfDay(d), end: endOfDay(now), label: "This week" }; }
    case "this_month": return { start: startOfMonth(now), end: endOfDay(now), label: `${MONTHS[now.getMonth()]} ${now.getFullYear()}` };
    case "prev_month":
    case "last_month": { const p = new Date(now.getFullYear(), now.getMonth() - 1, 1); return { start: startOfMonth(p), end: endOfMonth(p), label: `${MONTHS[p.getMonth()]} ${p.getFullYear()}` }; }
    case "this_quarter": {
      const qIdx = Math.floor(now.getMonth() / 3);
      const qStart = new Date(now.getFullYear(), qIdx * 3, 1);
      const qEnd = endOfMonth(new Date(now.getFullYear(), qIdx * 3 + 2, 1));
      return { start: startOfMonth(qStart), end: qEnd, label: `Q${qIdx + 1} ${now.getFullYear()}` };
    }
    case "last_6m": {
      const st = new Date(now.getFullYear(), now.getMonth() - 5, 1);
      const sameYear = st.getFullYear() === now.getFullYear();
      const label = sameYear
        ? `${MONTHS[st.getMonth()].slice(0, 3)} – ${MONTHS[now.getMonth()].slice(0, 3)} ${now.getFullYear()}`
        : `${MONTHS[st.getMonth()].slice(0, 3)} ${st.getFullYear()} – ${MONTHS[now.getMonth()].slice(0, 3)} ${now.getFullYear()}`;
      return { start: startOfMonth(st), end: endOfDay(now), label };
    }
    case "month": { const m = (opts.month ?? now.getMonth()); const y = opts.year ?? now.getFullYear(); const d = new Date(y, m, 1); return { start: startOfMonth(d), end: endOfMonth(d), label: `${MONTHS[m]} ${y}` }; }
    case "this_year": return { start: new Date(now.getFullYear(), 0, 1), end: new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999), label: `${now.getFullYear()}` };
    case "last_year": { const y = now.getFullYear() - 1; return { start: new Date(y, 0, 1), end: new Date(y, 11, 31, 23, 59, 59, 999), label: `${y}` }; }
    case "year": { const y = opts.year ?? now.getFullYear(); return { start: new Date(y, 0, 1), end: new Date(y, 11, 31, 23, 59, 59, 999), label: `${y}` }; }
    case "this_fy": { const st = fyStart(now); const en = new Date(st.getFullYear() + 1, 5, 30, 23, 59, 59, 999); return { start: st, end: en, label: fyLabel(now) }; }
    case "last_fy": { const st = new Date(fyStart(now).getFullYear() - 1, 6, 1); const en = new Date(st.getFullYear() + 1, 5, 30, 23, 59, 59, 999); return { start: st, end: en, label: `FY ${st.getFullYear()}-${String((st.getFullYear() + 1) % 100).padStart(2, "0")}` }; }
    case "custom": {
      const f = opts.from ? new Date(opts.from) : now;
      const t = opts.to ? new Date(opts.to) : now;
      return { start: startOfDay(f), end: endOfDay(t), label: `${fmt(f)} – ${fmt(t)}` };
    }
    default: return { start: startOfMonth(now), end: endOfDay(now), label: `${MONTHS[now.getMonth()]} ${now.getFullYear()}` };
  }
}

function fmt(d: Date) {
  const dd = String(d.getDate()).padStart(2, "0");
  return `${dd}-${MONTHS[d.getMonth()].slice(0, 3)}-${d.getFullYear()}`;
}

/* ---------------- Comparison ---------------- */

export interface PnlDelta { key: string; label: string; current: number; previous: number; changePct: number; direction: "up" | "down" | "flat" }
export function comparePnl(current: PnlStatement, previous: PnlStatement): PnlDelta[] {
  const rows: { key: string; label: string; c: number; p: number }[] = [
    { key: "netSales", label: "Net Sales", c: current.revenue.netSales, p: previous.revenue.netSales },
    { key: "cogs", label: "COGS", c: current.cogs.cogs, p: previous.cogs.cogs },
    { key: "grossProfit", label: "Gross Profit", c: current.grossProfit, p: previous.grossProfit },
    { key: "opex", label: "Operating Expenses", c: current.operatingExpenses.total, p: previous.operatingExpenses.total },
    { key: "operatingProfit", label: "Operating Profit", c: current.operatingProfit, p: previous.operatingProfit },
    { key: "netProfit", label: "Net Profit", c: current.netProfit, p: previous.netProfit },
  ];
  return rows.map((r) => {
    const changePct = r.p !== 0 ? Math.round(((r.c - r.p) / Math.abs(r.p)) * 10000) / 100 : 0;
    return { key: r.key, label: r.label, current: r.c, previous: r.p, changePct, direction: changePct > 0.01 ? "up" : changePct < -0.01 ? "down" : "flat" };
  });
}
