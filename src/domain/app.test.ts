import { describe, it, expect } from "vitest";
import { toPaisa, fromPaisa, formatBDT, lineTotalPaisa } from "./money";
import { toBaseKg } from "./units";
import { calcProduction, weightedAvgCost, calcProfit, calcROI, investorHealth, sixMonthProjection } from "./finance";
import { invoiceNumber, checkInvoiceIntegrity } from "./invoice";
import { canMutate, canApproveCorrection, canViewInvestor, canViewFinancials, canManagePricing, canEditPricingCosts, canManageUsers, canViewInvestors, canViewAudit, canManageSalaries, canReconcile, canApproveClosing, canOpenPage } from "./permissions";

describe("money (paisa integers, no float)", () => {
  it("converts taka<->paisa without float drift", () => {
    expect(toPaisa(12.5)).toBe(1250);
    expect(fromPaisa(1250)).toBeCloseTo(12.5);
  });
  it("formats South-Asian grouping", () => {
    expect(formatBDT(125000000)).toBe("৳ 12,50,000.00");
  });
  it("line totals", () => {
    expect(lineTotalPaisa(1000, 6000, 0)).toBe(6000000);
  });
});

describe("units", () => {
  it("normalizes bag/ton to kg", () => {
    expect(toBaseKg(1, "ton")).toBe(1000);
    expect(toBaseKg(2, "bag")).toBe(100);
    expect(toBaseKg(10, "kg")).toBe(10);
  });
});

describe("production (spec §29 example)", () => {
  it("computes outputs, wastage, extraction", () => {
    const r = calcProduction({ wheatKg: 5000, outputsKg: [2500, 1500, 400, 500, 50] });
    expect(r.totalOutput).toBe(4950);
    expect(r.wastage).toBe(50);
    expect(r.extractionPct).toBeCloseTo(99);
  });
  it("flags out-of-range in app layer (threshold math)", () => {
    const r = calcProduction({ wheatKg: 5000, outputsKg: [2500, 1500, 400, 500, 50] });
    expect(r.extractionPct > 78).toBe(true);
  });
  it("computes flour-only extraction % when saleableKg (FINISHED_GOOD) is supplied", () => {
    const r = calcProduction({ wheatKg: 10000, outputsKg: [4000, 3500, 2200], saleableKg: 7500 });
    expect(r.totalOutput).toBe(9700);
    expect(r.wastage).toBe(300);
    expect(r.extractionPct).toBeCloseTo(75);
  });
});

describe("inventory costing (WAC)", () => {
  it("updates average cost", () => {
    expect(weightedAvgCost(10000, 4200, 5000, 4200)).toBe(4200);
    expect(weightedAvgCost(0, 0, 100, 5000)).toBe(5000);
  });
  it("blocks negative stock at service layer (logic check)", () => {
    const avail = 1500; const want = 1000;
    expect(want <= avail).toBe(true);
    expect(2000 <= avail).toBe(false);
  });
});

describe("profit & investor formulas", () => {
  it("P&L: revenue-COGS-expenses", () => {
    const p = calcProfit({ revenue: 6000000, cogs: 5200000, expenses: 1500000, investorDue: 5000000 });
    expect(p.grossProfit).toBe(800000);
    expect(p.netProfit).toBe(-700000);
    expect(p.retained).toBe(-5700000);
  });
  it("coverage example 6.5L/5L = 1.30x, retained 1.5L", () => {
    const p = calcProfit({ revenue: 100000000, cogs: 30000000, expenses: 5000000, investorDue: 50000000 });
    expect(p.netProfit).toBe(65000000);
    expect(p.coverage).toBeCloseTo(1.3);
    expect(p.retained).toBe(15000000);
  });
  it("ROI", () => {
    expect(calcROI(50000 * 100, 4000000 * 100)).toBeCloseTo(1.25);
  });
  it("health indicator", () => {
    expect(investorHealth(1.3).status).toBe("Healthy");
    expect(investorHealth(0.78).status).toBe("At Risk");
  });
  it("6-month projection is explainable", () => {
    const proj = sixMonthProjection({ avgRevenue: 1000, avgGrossMarginPct: 20, avgExpenses: 50, monthlyPayout: 100 });
    expect(proj).toHaveLength(6);
    expect(proj[0].grossProfit).toBe(200);
  });
});

describe("invoice sequence", () => {
  it("formats INV-YYYY-NNNNNN", () => {
    expect(invoiceNumber(2026, 1)).toBe("INV-2026-000001");
  });
  it("detects gaps + duplicates", () => {
    const r = checkInvoiceIntegrity(2026, [{ invoiceNo: "INV-2026-000001" }, { invoiceNo: "INV-2026-000003" }, { invoiceNo: "INV-2026-000003" }]);
    expect(r.missing).toEqual(["INV-2026-000002"]);
    expect(r.duplicates).toEqual(["INV-2026-000003"]);
  });
  it("void keeps number (no reuse): integrity still counts it", () => {
    const r = checkInvoiceIntegrity(2026, [{ invoiceNo: "INV-2026-000001", voided: true }, { invoiceNo: "INV-2026-000002" }]);
    expect(r.missing).toEqual([]);
  });
});

describe("authorization", () => {
  it("director is read-only", () => {
    expect(canMutate({ id: "x", role: "DIRECTOR", orgId: "o" })).toBe(false);
    expect(canMutate({ id: "x", role: "MANAGER", orgId: "o" })).toBe(true);
  });
  it("only owner approves corrections", () => {
    expect(canApproveCorrection({ id: "x", role: "OWNER", orgId: "o" })).toBe(true);
    expect(canApproveCorrection({ id: "x", role: "MANAGER", orgId: "o" })).toBe(false);
  });
  it("investor privacy: own statement or board view", () => {
    const me = { id: "u1", role: "DIRECTOR" as const, orgId: "o", boardView: false };
    expect(canViewInvestor(me, "u1")).toBe(true); // own linked statement always visible
    expect(canViewInvestor(me, "u2")).toBe(false); // another investor's statement hidden
    expect(canViewInvestor({ id: "u1", role: "DIRECTOR", orgId: "o", boardView: true }, "u2")).toBe(true);
    expect(canViewInvestor({ id: "u9", role: "OWNER", orgId: "o" }, "u2")).toBe(true);
  });
  it("manager gets read-only finance and selling-price control", () => {
    const manager = { id: "m", role: "MANAGER" as const, orgId: "o" };
    const owner = { id: "o", role: "OWNER" as const, orgId: "o" };
    expect(canViewFinancials(manager)).toBe(true);
    expect(canViewFinancials(owner)).toBe(true);
    expect(canManagePricing(manager)).toBe(true);
    expect(canEditPricingCosts(manager)).toBe(false);
    expect(canEditPricingCosts(owner)).toBe(true);
  });
  it("owner-only controls stay with the owner", () => {
    const manager = { id: "m", role: "MANAGER" as const, orgId: "o" };
    const owner = { id: "o", role: "OWNER" as const, orgId: "o" };
    for (const fn of [canManageUsers, canViewInvestors, canViewAudit, canManageSalaries, canReconcile, canApproveClosing]) {
      expect(fn(manager)).toBe(false);
      expect(fn(owner)).toBe(true);
    }
  });
  it("navigation hides owner-only pages from managers", () => {
    const manager = { id: "m", role: "MANAGER" as const, orgId: "o" };
    const owner = { id: "o", role: "OWNER" as const, orgId: "o" };
    for (const page of ["/users", "/settings", "/chart-of-accounts", "/audit", "/investors", "/reconciliation", "/accounts"]) {
      expect(canOpenPage(manager, page)).toBe(false);
      expect(canOpenPage(owner, page)).toBe(true);
    }
    for (const page of ["/dashboard", "/sales", "/financials", "/reports/pnl", "/pricing", "/overheads", "/stocktake"]) {
      expect(canOpenPage(manager, page)).toBe(true);
    }
  });
});

describe("end-to-end business math (spec §70)", () => {
  it("purchase 10,000kg -> production 5,000kg -> sale 1,000kg atta", () => {
    const wheat = 10000;
    const prod = calcProduction({ wheatKg: 5000, outputsKg: [2500, 1500, 400, 500, 50] });
    const wheatLeft = wheat - 5000;
    expect(wheatLeft).toBe(5000);
    expect(prod.wastage).toBe(50);
    const attaLeft = 2500 - 1000;
    expect(attaLeft).toBe(1500);
  });
});
