import { describe, it, expect } from "vitest";
import { toPaisa, fromPaisa, addPaisa, subPaisa, mulPaisaQty, pctOf, lineTotalPaisa, formatBDT } from "./money";
import { weightedAvgCost, calcProfit, calcROI } from "./finance";
import { canApproveClosing, canManageUsers, canMutate, canCreateSale } from "./permissions";
import { computeIssueCost } from "../lib/inventory";

describe("accounting — money edge cases", () => {
  it("rounds half-paisa safely (no float drift)", () => {
    expect(toPaisa(0.005)).toBe(1);
    expect(toPaisa(0.004)).toBe(0);
    expect(toPaisa("12.345")).toBe(1235);
    expect(fromPaisa(1235)).toBeCloseTo(12.35);
  });
  it("line totals handle decimal quantity and discount", () => {
    expect(lineTotalPaisa(3.5, 6000, 500)).toBe(20500);
    expect(lineTotalPaisa(0, 6000)).toBe(0);
  });
  it("large values stay integer (paisa)", () => {
    const big = mulPaisaQty(6_200, 1_250_000); // ৳77.5 crore
    expect(Number.isInteger(big)).toBe(true);
    expect(big).toBe(7_750_000_000);
  });
  it("addition/subtraction/percentage are integer", () => {
    expect(addPaisa(100, 250n, 50)).toBe(400);
    expect(subPaisa(1_000, 250)).toBe(750);
    expect(pctOf(1_000_000, 15)).toBe(150_000);
  });
  it("BDT formatting uses South-Asian grouping", () => {
    expect(formatBDT(125_000_000n)).toBe("৳ 12,50,000.00");
    expect(formatBDT(-2_500)).toBe("৳ -25.00");
  });
});

describe("accounting — weighted average cost", () => {
  it("blends cost across purchases", () => {
    expect(weightedAvgCost(10000, 4200, 5000, 4600)).toBe(4333);
  });
  it("is safe at zero quantity", () => {
    expect(weightedAvgCost(0, 0, 0, 0)).toBe(0);
  });
  it("computeIssueCost leaves exact 0 paisa when stock is fully depleted (zero rounding drift)", () => {
    // 3,000 kg pool valued at 12,234,910 paisa (avg 4078.3033 paisa/kg)
    let qty = 3000;
    let val = 12_234_910;
    let issuedVal = 0;
    // Sell 3 partial lots of 1,000 kg each
    for (let i = 0; i < 3; i++) {
      const res = computeIssueCost(qty, val, 1000);
      qty -= 1000;
      val -= res.totalCostPaisa;
      issuedVal += res.totalCostPaisa;
    }
    expect(qty).toBe(0);
    expect(val).toBe(0); // NEVER negative, NEVER dust paisa
    expect(issuedVal).toBe(12_234_910); // Exact 100% cost conservation
  });
  it("computeIssueCost handles crore-scale pools without float error", () => {
    // 250,000 kg (250 MT) valued at ৳1,01,95,758.33 (1,019,575,833 paisa)
    const totalVal = 1_019_575_833;
    const part1 = computeIssueCost(250_000, totalVal, 100_000);
    const part2 = computeIssueCost(150_000, totalVal - part1.totalCostPaisa, 150_000);
    expect(part1.totalCostPaisa + part2.totalCostPaisa).toBe(totalVal);
  });
});

describe("accounting — P&L and ROI guards", () => {
  it("no investor payout → coverage is effectively infinite, retained = net", () => {
    const p = calcProfit({ revenue: 100_000, cogs: 40_000, expenses: 10_000, investorDue: 0 });
    expect(p.netProfit).toBe(50_000);
    expect(p.retained).toBe(50_000);
    expect(Number.isFinite(p.coverage)).toBe(false);
  });
  it("loss period", () => {
    const p = calcProfit({ revenue: 50_000, cogs: 70_000, expenses: 5_000, investorDue: 0 });
    expect(p.grossProfit).toBe(-20_000);
    expect(p.netProfit).toBe(-25_000);
  });
  it("ROI is 0 when capital is 0 (never divide by zero)", () => {
    expect(calcROI(5000, 0)).toBe(0);
  });
});

describe("authorization — server-side boundaries", () => {
  const owner = { id: "o", role: "OWNER" as const, orgId: "w1" };
  const manager = { id: "m", role: "MANAGER" as const, orgId: "w1" };
  const accountant = { id: "a", role: "ACCOUNTANT" as const, orgId: "w1" };
  const director = { id: "d", role: "DIRECTOR" as const, orgId: "w1" };
  it("only Owner approves closing / manages users", () => {
    expect(canApproveClosing(owner)).toBe(true);
    expect(canApproveClosing(manager)).toBe(false);
    expect(canManageUsers(owner)).toBe(true);
    expect(canManageUsers(accountant)).toBe(false);
  });
  it("Director is read-only (no mutations anywhere)", () => {
    expect(canMutate(director)).toBe(false);
    expect(canMutate(manager)).toBe(true);
    expect(canCreateSale(director)).toBe(false);
  });
  it("Manager and Accountant can create sales; unauthenticated cannot", () => {
    expect(canCreateSale(manager)).toBe(true);
    expect(canCreateSale(accountant)).toBe(true);
    expect(canCreateSale(null)).toBe(false);
  });
});
