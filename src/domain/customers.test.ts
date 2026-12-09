import { describe, it, expect } from "vitest";
import { computeGrowth, monthlySeries, trailingComparison, segmentCustomer, summarize, type TxRow } from "./customers";

describe("growth", () => {
  it("computes positive/negative growth", () => {
    expect(computeGrowth(495000, 300000).pct).toBeCloseTo(65);
    expect(computeGrowth(200000, 300000).pct).toBeCloseTo(-33.33, 1);
  });
  it("handles previous = 0", () => {
    expect(computeGrowth(100, 0).direction).toBe("up");
    expect(computeGrowth(0, 0).direction).toBe("flat");
  });
});

describe("monthly series", () => {
  it("returns N buckets and assigns by month", () => {
    const now = new Date("2026-10-15");
    const rows: TxRow[] = [
      { date: new Date("2026-08-05"), valuePaisa: 120000000, qtyKg: 1000 },
      { date: new Date("2026-09-12"), valuePaisa: 165000000, qtyKg: 1200 },
      { date: new Date("2026-10-02"), valuePaisa: 210000000, qtyKg: 1500 },
      { date: new Date("2026-10-20"), valuePaisa: 50000000, qtyKg: 300 },
    ];
    const series = monthlySeries(rows, 3, now);
    expect(series).toHaveLength(3);
    expect(series.map((s) => s.key)).toEqual(["2026-08", "2026-09", "2026-10"]);
    expect(series[2].valuePaisa).toBe(260000000);
    expect(series[2].orders).toBe(2);
  });
});

describe("trailing comparison (3/6/12 month)", () => {
  it("splits recent vs previous window", () => {
    const now = new Date("2026-10-15");
    const rows: TxRow[] = [
      { date: new Date("2026-08-01"), valuePaisa: 100, qtyKg: 1 },
      { date: new Date("2026-09-01"), valuePaisa: 100, qtyKg: 1 },
      { date: new Date("2026-10-01"), valuePaisa: 100, qtyKg: 1 },
      { date: new Date("2026-05-01"), valuePaisa: 300, qtyKg: 1 },
    ];
    const c = trailingComparison(rows, 3, now);
    expect(c.recent).toBe(300);
    expect(c.previous).toBe(300);
  });
});

describe("segmentation", () => {
  const base = { orders: 10, totalValuePaisa: 5_000_000, last3Value: 1_000_000, prev3Value: 800_000 };
  it("Inactive when no purchase in 90 days", () => {
    const r = segmentCustomer({ ...base, firstDate: new Date("2025-01-01"), lastDate: new Date("2026-01-01"), now: new Date("2026-10-01") });
    expect(r.segment).toBe("Inactive");
    expect(r.reason).toMatch(/No purchase in the last/);
  });
  it("New for a first purchase", () => {
    const r = segmentCustomer({ ...base, orders: 1, firstDate: new Date("2026-09-25"), lastDate: new Date("2026-09-25"), now: new Date("2026-10-01") });
    expect(r.segment).toBe("New");
  });
  it("Growing when last 3 > previous 3", () => {
    const r = segmentCustomer({ orders: 6, totalValuePaisa: 5_000_000, last3Value: 1_500_000, prev3Value: 1_000_000, firstDate: new Date("2025-01-01"), lastDate: new Date("2026-10-01"), now: new Date("2026-10-02") });
    expect(r.segment).toBe("Growing");
    expect(r.numbers.growthPct).toBeCloseTo(50);
  });
  it("Declining when last 3 < previous 3", () => {
    const r = segmentCustomer({ orders: 6, totalValuePaisa: 5_000_000, last3Value: 600_000, prev3Value: 1_000_000, firstDate: new Date("2025-01-01"), lastDate: new Date("2026-10-01"), now: new Date("2026-10-02") });
    expect(r.segment).toBe("Declining");
  });
  it("High-Value by lifetime threshold", () => {
    const r = segmentCustomer({ orders: 20, totalValuePaisa: 12_000_000, last3Value: 1_000_000, prev3Value: 1_000_000, firstDate: new Date("2025-01-01"), lastDate: new Date("2026-10-01"), now: new Date("2026-10-02"), highValuePaisa: 10_000_000 });
    expect(r.segment).toBe("High-Value");
  });
});

describe("summarize", () => {
  it("totals and averages", () => {
    const rows: TxRow[] = [
      { date: new Date("2026-01-01"), valuePaisa: 1000, qtyKg: 10 },
      { date: new Date("2026-02-01"), valuePaisa: 3000, qtyKg: 30 },
    ];
    const s = summarize(rows);
    expect(s.totalValuePaisa).toBe(4000);
    expect(s.orders).toBe(2);
    expect(s.avgOrderPaisa).toBe(2000);
    expect(s.firstDate?.getMonth()).toBe(0);
    expect(s.lastDate?.getMonth()).toBe(1);
  });
});
