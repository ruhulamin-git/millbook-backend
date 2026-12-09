import { describe, it, expect } from "vitest";
import { computePnl, comparePnl, resolvePeriod, fyStart, fyLabel, assessPnlReadiness, type PnlInput } from "./pnl";

const T = 100; // taka -> paisa

/** Spec §27 worked example. */
function specCase(): PnlInput {
  return {
    period: { start: new Date("2026-10-01"), end: new Date("2026-10-31"), label: "October 2026" },
    sales: [{
      id: "s1", invoiceNo: "INV-1", date: new Date("2026-10-05"), customer: "Dealer",
      subtotal: 2_000_000 * T, discount: 10_000 * T, total: 1_970_000 * T, cogs: 1_500_000 * T,
      items: [{ productId: "p1", productName: "Atta", productType: "FINISHED_GOOD", qtyKg: 100_000, revenue: 2_000_000 * T, cogs: 1_500_000 * T }],
    }],
    salesReturns: [{ id: "r1", date: new Date("2026-10-10"), amount: 20_000 * T }],
    purchases: [{
      id: "pu1", date: new Date("2026-10-02"), supplier: "Agro",
      subtotal: 1_000_000 * T, discount: 0, returnAmount: 0, transport: 0, otherCost: 0,
    }],
    expenses: [
      { id: "e1", date: new Date("2026-10-03"), category: "Direct labor", group: "DIRECT_PRODUCTION", direction: "EXPENSE", amount: 100_000 * T, description: "labor" },
      { id: "e2", date: new Date("2026-10-03"), category: "Production electricity", group: "DIRECT_PRODUCTION", direction: "EXPENSE", amount: 80_000 * T, description: "power" },
      { id: "e3", date: new Date("2026-10-03"), category: "Production fuel", group: "DIRECT_PRODUCTION", direction: "EXPENSE", amount: 40_000 * T, description: "fuel" },
      { id: "e4", date: new Date("2026-10-03"), category: "Packaging materials", group: "DIRECT_PRODUCTION", direction: "EXPENSE", amount: 30_000 * T, description: "pack" },
      { id: "e5", date: new Date("2026-10-04"), category: "Administrative salaries", group: "ADMIN", direction: "EXPENSE", amount: 50_000 * T, description: "admin" },
      { id: "e6", date: new Date("2026-10-04"), category: "Delivery & distribution", group: "SELLING", direction: "EXPENSE", amount: 25_000 * T, description: "delivery" },
      { id: "e7", date: new Date("2026-10-04"), category: "Factory maintenance", group: "FACTORY_OVERHEAD", direction: "EXPENSE", amount: 15_000 * T, description: "maint" },
      { id: "e8", date: new Date("2026-10-04"), category: "Depreciation", group: "DEPRECIATION", direction: "EXPENSE", amount: 20_000 * T, description: "dep" },
      { id: "e9", date: new Date("2026-10-04"), category: "Bank charges", group: "FINANCE", direction: "EXPENSE", amount: 5_000 * T, description: "bank" },
      { id: "e10", date: new Date("2026-10-04"), category: "Interest income", group: "NON_OPERATING_INCOME", direction: "INCOME", amount: 3_000 * T, description: "interest" },
      { id: "e11", date: new Date("2026-10-04"), category: "Income tax", group: "TAX", direction: "EXPENSE", amount: 30_000 * T, description: "tax" },
    ],
    production: [{
      id: "b1", batchNo: "B1", date: new Date("2026-10-06"), wheatKg: 150_000, wheatCost: 1_200_000 * T, directCost: 0, wastageKg: 5_000,
      outputs: [{ productId: "p1", productType: "FINISHED_GOOD", qtyKg: 100_000, cost: 1_450_000 * T }],
    }],
    inventory: [
      { productId: "w", name: "Wheat", type: "RAW_MATERIAL", openingValue: 500_000 * T, closingValue: 300_000 * T },
      { productId: "p1", name: "Atta", type: "FINISHED_GOOD", openingValue: 200_000 * T, closingValue: 150_000 * T },
    ],
    transactionCogs: 1_500_000 * T,
  };
}

describe("P&L engine — spec §27 test case", () => {
  const p = computePnl(specCase());
  it("raw material consumed = opening + net purchases + direct costs - closing", () => {
    expect(p.cogs.rawMaterialConsumed).toBe(1_200_000 * T);
  });
  it("cost of production = RM consumed + direct production costs", () => {
    expect(p.cogs.directProductionCosts).toBe(250_000 * T);
    expect(p.cogs.costOfProduction).toBe(1_450_000 * T);
  });
  it("COGS = opening FG + cost of production - closing FG", () => {
    expect(p.cogs.cogs).toBe(1_500_000 * T);
  });
  it("net sales and gross profit", () => {
    expect(p.revenue.grossSales).toBe(2_000_000 * T);
    expect(p.revenue.salesReturns).toBe(20_000 * T);
    expect(p.revenue.salesDiscounts).toBe(10_000 * T);
    expect(p.revenue.netSales).toBe(1_970_000 * T);
    expect(p.grossProfit).toBe(470_000 * T);
  });
  it("operating profit excludes direct production & finance costs", () => {
    expect(p.operatingExpenses.total).toBe(110_000 * T); // 50k+25k+15k+20k
    expect(p.operatingProfit).toBe(360_000 * T);
  });
  it("PBT and net profit flow correctly", () => {
    expect(p.other.financeCosts).toBe(5_000 * T);
    expect(p.other.nonOperatingIncome).toBe(3_000 * T);
    expect(p.profitBeforeTax).toBe(358_000 * T); // 360k + 3k - 5k
    expect(p.tax).toBe(30_000 * T);
    expect(p.netProfit).toBe(328_000 * T);
  });
  it("no double-count or variance warnings for a clean case", () => {
    expect(p.warnings.find((w) => w.code === "DIRECT_COST_DOUBLE")).toBeUndefined();
    expect(p.warnings.find((w) => w.code === "COGS_VARIANCE")).toBeUndefined();
  });
});

describe("P&L engine — guards & accrual discipline", () => {
  it("does NOT treat an unpaid purchase as an expense (only COGS moves)", () => {
    const base = specCase();
    // 1,000,000 purchase still in inventory (closing RM higher) => RM consumed drops
    base.inventory[0].closingValue = 1_300_000 * T; // bought 1m, sold none -> closing 500k+1m
    const p = computePnl(base);
    expect(p.cogs.rawMaterialConsumed).toBe(200_000 * T); // 500k + 1m - 1.3m
  });
  it("flags COGS greater than net sales", () => {
    const base = specCase();
    base.sales[0].subtotal = 100 * T;
    base.sales[0].total = 90 * T;
    base.salesReturns = [];
    base.sales[0].discount = 0;
    const p = computePnl(base);
    expect(p.warnings.some((w) => w.code === "COGS_GT_SALES")).toBe(true);
  });
  it("warns on direct-cost double counting", () => {
    const base = specCase();
    base.production[0].directCost = 100_000 * T;
    const p = computePnl(base);
    expect(p.warnings.some((w) => w.code === "DIRECT_COST_DOUBLE")).toBe(true);
  });
  it("uses explicit tax, else rate on profit before tax", () => {
    const base = specCase();
    base.expenses = base.expenses.filter((e) => e.group !== "TAX");
    base.taxRatePct = 25;
    const p = computePnl(base);
    expect(p.tax).toBe(Math.round((358_000 * T * 25) / 100));
  });
});

describe("automation readiness (heads-up)", () => {
  it("reports all feeds present for the spec case", () => {
    const r = assessPnlReadiness(specCase(), 15);
    expect(r.filter((x) => x.status === "missing")).toHaveLength(0);
    expect(r.find((x) => x.key === "tax")!.message).toMatch(/15%/);
  });
  it("flags missing sales, purchases and expenses", () => {
    const empty: PnlInput = { period: { start: new Date(), end: new Date(), label: "x" }, sales: [], salesReturns: [], purchases: [], expenses: [], production: [], inventory: [], transactionCogs: 0 };
    const r = assessPnlReadiness(empty, 0);
    const missing = r.filter((x) => x.status === "missing").map((x) => x.key);
    expect(missing).toContain("sales");
    expect(missing).toContain("purchases");
    expect(missing).toContain("expenses");
    expect(missing).toContain("tax");
    expect(r.every((x) => !!x.href)).toBe(true);
  });
});

describe("periods & comparison", () => {
  it("resolves month / year / FY (July–June)", () => {
    const m = resolvePeriod("month", { month: 9, year: 2026 });
    expect(m.start.getMonth()).toBe(9);
    expect(m.start.getDate()).toBe(1);
    expect(m.end.getMonth()).toBe(9);
    const fy = fyStart(new Date("2026-10-01"));
    expect(fy.getFullYear()).toBe(2026);
    expect(fy.getMonth()).toBe(6);
    expect(fyLabel(new Date("2026-02-01"))).toBe("FY 2025-26");
  });
  it("compares current vs previous", () => {
    const a = computePnl(specCase());
    const b = computePnl({ ...specCase(), sales: [{ ...specCase().sales[0], subtotal: 1_000_000 * T }] });
    const d = comparePnl(a, b);
    expect(d.find((x) => x.key === "netSales")!.changePct).toBeGreaterThan(100);
  });
});
