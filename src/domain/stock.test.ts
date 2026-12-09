import { describe, it, expect } from "vitest";
import { stockStatus, buildLedger, sumMovements, checkSufficient, toBags, checkConsistency, isStockIn, isStockOut, type LedgerMovement } from "./stock";

describe("stock status", () => {
  it("classifies against minimum level", () => {
    expect(stockStatus(40, 20)).toBe("healthy");
    expect(stockStatus(15, 20)).toBe("low");
    expect(stockStatus(8, 20)).toBe("critical");
    expect(stockStatus(0, 20)).toBe("out");
  });
});

describe("movement direction", () => {
  it("signs adjustments and reversals by qty", () => {
    expect(isStockIn("STOCK_ADJUSTMENT", 5)).toBe(true);
    expect(isStockOut("STOCK_ADJUSTMENT", -5)).toBe(true);
    expect(isStockIn("OPENING")).toBe(true);
    expect(isStockOut("SALE_OUT")).toBe(true);
    expect(isStockOut("DAMAGE")).toBe(true);
  });
});

describe("ledger running balance", () => {
  const moves: LedgerMovement[] = [
    { id: "1", date: new Date("2026-10-01"), kind: "OPENING", qtyBaseKg: 1500 },
    { id: "2", date: new Date("2026-10-05"), kind: "PRODUCTION_OUTPUT", qtyBaseKg: 350 },
    { id: "3", date: new Date("2026-10-06"), kind: "SALE_OUT", qtyBaseKg: -250 },
  ];
  it("computes in/out and balance", () => {
    const rows = buildLedger(moves);
    expect(rows.map((r) => r.balanceKg)).toEqual([1500, 1850, 1600]);
    expect(rows[1].inKg).toBe(350);
    expect(rows[2].outKg).toBe(250);
  });
  it("respects an opening balance before the window", () => {
    const rows = buildLedger(moves.slice(1), 1500);
    expect(rows.map((r) => r.balanceKg)).toEqual([1850, 1600]);
  });
});

describe("sufficiency", () => {
  it("blocks with a clear message", () => {
    const r = checkSufficient(32, 40);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Available: 32/);
    expect(r.message).toMatch(/Requested: 40/);
  });
  it("allows when enough", () => {
    expect(checkSufficient(32, 5).ok).toBe(true);
  });
});

describe("bags", () => {
  it("converts kg to bags", () => {
    expect(toBags(2500, 50)).toBe(50);
    expect(toBags(1600, 50)).toBe(32);
  });
});

describe("consistency", () => {
  it("detects a mismatch", () => {
    const r = checkConsistency([
      { id: "a", name: "Wheat", balanceKg: 2000, ledgerKg: 2000 },
      { id: "b", name: "Maida", balanceKg: 1600, ledgerKg: 1590 },
    ]);
    expect(r.ok).toBe(false);
    expect(r.rows.find((x) => x.productId === "b")!.diffKg).toBeCloseTo(10);
  });
});

describe("MODULE 1 test scenario (§TEST SCENARIO)", () => {
  const BAG = 50;
  const wheat: LedgerMovement[] = [
    { id: "w1", date: new Date("2026-10-01"), kind: "OPENING", qtyBaseKg: 50 * BAG },
    { id: "w2", date: new Date("2026-10-05"), kind: "PRODUCTION_CONSUMPTION", qtyBaseKg: -10 * BAG },
  ];
  const maida: LedgerMovement[] = [
    { id: "m1", date: new Date("2026-10-01"), kind: "OPENING", qtyBaseKg: 30 * BAG },
    { id: "m2", date: new Date("2026-10-05"), kind: "PRODUCTION_OUTPUT", qtyBaseKg: 7 * BAG },
    { id: "m3", date: new Date("2026-10-06"), kind: "SALE_OUT", qtyBaseKg: -5 * BAG },
  ];
  it("wheat = 40 bags, maida = 32 bags", () => {
    expect(toBags(sumMovements(wheat), BAG)).toBe(40);
    expect(toBags(sumMovements(maida), BAG)).toBe(32);
  });
  it("current stock = Σ movements (source of truth)", () => {
    const wheatBags = toBags(sumMovements(wheat.map((m) => ({ qtyBaseKg: m.qtyBaseKg }))), BAG);
    expect(wheatBags).toBe(50 - 10);
    const maidaBags = toBags(sumMovements(maida.map((m) => ({ qtyBaseKg: m.qtyBaseKg }))), BAG);
    expect(maidaBags).toBe(30 + 7 - 5);
  });
});
