import { describe, it, expect } from "vitest";
import {
  computeStockDays, stockBand, computeInvestorCoverage, computeVerdict, generateActions, computeMoneyFlow, toBnDigits,
} from "./insights";

describe("stock days", () => {
  it("computes days and bands", () => {
    expect(computeStockDays(5000, 1250)).toBe(4);
    expect(stockBand(20)).toBe("healthy");
    expect(stockBand(10)).toBe("watch");
    expect(stockBand(3)).toBe("risk");
  });
  it("handles zero usage safely", () => {
    expect(computeStockDays(100, 0)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("investor coverage", () => {
  it("Healthy above 1.2x", () => {
    const r = computeInvestorCoverage(65000000, 50000000);
    expect(r.status).toBe("Healthy");
    expect(r.ratio).toBeCloseTo(1.3);
    expect(r.sentenceEn).toContain("1.30");
  });
  it("Watch between 1.0 and 1.2", () => {
    expect(computeInvestorCoverage(1100000, 1000000).status).toBe("Watch");
  });
  it("At Risk below 1.0 and safe when no payout", () => {
    expect(computeInvestorCoverage(780000, 1000000).status).toBe("At Risk");
    expect(computeInvestorCoverage(780000, 0).status).toBe("Healthy");
  });
});

describe("verdict", () => {
  const cov = computeInvestorCoverage(12500000, 10000000); // 1.25x
  it("Healthy when profitable, covered, no overdue", () => {
    const v = computeVerdict({ netPaisa: 12500000, prevNetPaisa: 10000000, coverage: cov, overdueCustomerCount: 0, criticalAlerts: 0 });
    expect(v.status).toBe("Healthy");
    expect(v.trendPct).toBeCloseTo(25);
    expect(v.sentenceEn).toMatch(/covers investor payouts 1.25/);
    expect(v.sentenceBn.length).toBeGreaterThan(5);
  });
  it("At Risk on loss", () => {
    const v = computeVerdict({ netPaisa: -500000, coverage: computeInvestorCoverage(-500000, 1000000), overdueCustomerCount: 0, criticalAlerts: 0 });
    expect(v.status).toBe("At Risk");
  });
  it("Watch when customers late", () => {
    const v = computeVerdict({ netPaisa: 13000000, coverage: cov, overdueCustomerCount: 3, criticalAlerts: 0 });
    expect(v.status).toBe("Watch");
    expect(v.sentenceEn).toContain("3 customers are late");
  });
});

describe("actions", () => {
  it("prioritizes critical alerts and overdue collections, max 5, bilingual", () => {
    const actions = generateActions({
      overdueCustomers: [{ name: "Rahim Traders", amountPaisa: 21000000, days: 22 }],
      stock: [{ product: "Wheat", kg: 5000, dailyUsageKg: 1250 }],
      lastExtractionPct: 71,
      extractionMin: 68,
      extractionMax: 78,
      closingSubmittedToday: false,
      upcomingPayout: { investor: "Investor 1", amountPaisa: 5000000, dueInDays: 3 },
      criticalAlerts: 1,
    });
    expect(actions.length).toBeLessThanOrEqual(5);
    expect(actions[0].severity).toBe("critical");
    expect(actions.some((a) => a.id === "collect-Rahim Traders")).toBe(true);
    expect(actions.every((a) => a.titleEn && a.titleBn)).toBe(true);
  });
  it("extraction only fires out of range", () => {
    const actions = generateActions({
      overdueCustomers: [], stock: [], lastExtractionPct: 75, extractionMin: 68, extractionMax: 78,
      closingSubmittedToday: true, criticalAlerts: 0,
    });
    expect(actions.find((a) => a.id === "extraction")).toBeUndefined();
  });
});

describe("money flow", () => {
  it("balances flows and highlights profit + payouts", () => {
    const mf = computeMoneyFlow({ revenue: 100000000, wheatCost: 42000000, wagesElectricity: 8000000, transportOther: 3000000, investorPayouts: 5000000 });
    expect(mf.profitPaisa).toBe(100000000 - 42000000 - 8000000 - 3000000 - 5000000);
    expect(mf.links.find((l) => l.target === "profit")!.colorKey).toBe("accent");
    expect(mf.links.find((l) => l.target === "payouts")!.colorKey).toBe("gold");
    expect(mf.sentenceEn).toContain("profit");
    expect(mf.sentenceBn.length).toBeGreaterThan(5);
  });
});

describe("bangla digits", () => {
  it("converts digits", () => {
    expect(toBnDigits("1,25,000")).toBe("১,২৫,০০০");
  });
});
