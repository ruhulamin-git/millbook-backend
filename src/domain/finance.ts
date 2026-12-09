export interface ExtractionInput {
  wheatKg: number;
  outputsKg: number[];
  saleableKg?: number; // defaults to sum(outputs)
}

export function calcProduction(input: { wheatKg: number; outputsKg: number[]; saleableKg?: number }) {
  const totalOutput = input.outputsKg.reduce((a, b) => a + b, 0);
  const wastage = Math.round((input.wheatKg - totalOutput) * 1000) / 1000;
  const saleable = input.saleableKg ?? totalOutput;
  const extractionPct = input.wheatKg > 0 ? Math.round((saleable / input.wheatKg) * 100 * 1000) / 1000 : 0;
  return { totalOutput, wastage, extractionPct };
}

/** Weighted Average Cost update. Returns new avg cost per kg (paisa). */
export function weightedAvgCost(prevQty: number, prevAvgPaisa: number, inQty: number, inCostPaisa: number): number {
  const totalQty = prevQty + inQty;
  if (totalQty <= 0) return 0;
  const totalVal = prevQty * prevAvgPaisa + inQty * inCostPaisa;
  return Math.round(totalVal / totalQty);
}

export interface ProfitBreakdown {
  revenue: number;
  cogs: number;
  grossProfit: number;
  expenses: number;
  netProfit: number;
  investorDue: number;
  retained: number;
  coverage: number; // netProfit / investorDue (0 if due=0 -> Infinity handled as 0-safe)
}

export function calcProfit(p: { revenue: number; cogs: number; expenses: number; investorDue?: number }): ProfitBreakdown {
  const revenue = Math.round(p.revenue);
  const cogs = Math.round(p.cogs);
  const expenses = Math.round(p.expenses);
  const grossProfit = revenue - cogs;
  const netProfit = grossProfit - expenses;
  const investorDue = Math.round(p.investorDue ?? 0);
  const retained = netProfit - investorDue;
  const coverage = investorDue > 0 ? netProfit / investorDue : netProfit > 0 ? Number.POSITIVE_INFINITY : 0;
  return { revenue, cogs, grossProfit, expenses, netProfit, investorDue, retained, coverage };
}

/** Period ROI = payouts received / avg invested capital * 100 */
export function calcROI(payoutsPaisa: number, avgCapitalPaisa: number, annualize = false, months = 1): number {
  if (avgCapitalPaisa <= 0) return 0;
  const roi = (payoutsPaisa / avgCapitalPaisa) * 100;
  if (annualize && months > 0) return Math.round(roi * (12 / months) * 100) / 100;
  return Math.round(roi * 100) / 100;
}

export type Health = "Healthy" | "Watch" | "At Risk";
export function investorHealth(coverage: number, thresholds = { healthy: 1.2, watch: 1.0 }): { status: Health; message: string } {
  if (!Number.isFinite(coverage)) return { status: "Healthy", message: "No fixed payout obligation this period." };
  if (coverage >= thresholds.healthy) return { status: "Healthy", message: `Net profit covered ${Math.round(coverage * 100)}% of fixed investor payouts.` };
  if (coverage >= thresholds.watch) return { status: "Watch", message: `Net profit covered ${Math.round(coverage * 100)}% of required payouts. Margin is thin.` };
  return { status: "At Risk", message: `Net profit covered ${Math.round(coverage * 100)}% of required payouts. The full payout would require using existing reserves or other cash sources.` };
}

/** Explainable 6-month projection from trailing averages. */
export function sixMonthProjection(input: {
  avgRevenue: number;
  avgGrossMarginPct: number; // 0-100
  avgExpenses: number;
  monthlyPayout: number;
  growthFactorPct?: number; // e.g. 2 = +2%/mo
}): Array<{ month: number; revenue: number; grossProfit: number; expenses: number; netProfit: number; payout: number; coverage: number; retained: number }> {
  const g = (input.growthFactorPct ?? 0) / 100;
  const out = [];
  for (let m = 1; m <= 6; m++) {
    const revenue = Math.round(input.avgRevenue * Math.pow(1 + g, m - 1));
    const grossProfit = Math.round((revenue * input.avgGrossMarginPct) / 100);
    const expenses = Math.round(input.avgExpenses);
    const netProfit = grossProfit - expenses;
    const payout = Math.round(input.monthlyPayout);
    const coverage = payout > 0 ? netProfit / payout : Number.POSITIVE_INFINITY;
    out.push({ month: m, revenue, grossProfit, expenses, netProfit, payout, coverage, retained: netProfit - payout });
  }
  return out;
}
