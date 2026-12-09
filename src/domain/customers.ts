/* ============================================================
   /lib/customers — pure customer analytics.

   Growth, monthly series, and transparent transaction-based
   segmentation. No arbitrary labels: every segment carries the
   underlying numbers used to compute it.
   ============================================================ */

export interface Growth { current: number; previous: number; pct: number; direction: "up" | "down" | "flat" }
export function computeGrowth(current: number, previous: number): Growth {
  if (previous === 0) {
    const pct = current > 0 ? 100 : 0;
    return { current, previous, pct, direction: current > 0 ? "up" : "flat" };
  }
  const pct = Math.round(((current - previous) / Math.abs(previous)) * 10000) / 100;
  return { current, previous, pct, direction: pct > 0.01 ? "up" : pct < -0.01 ? "down" : "flat" };
}

export interface TxRow { date: Date; valuePaisa: number; qtyKg: number }
export interface MonthBucket { key: string; label: string; valuePaisa: number; qtyKg: number; orders: number }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function monthKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Last `count` months ending at `now` (inclusive), always returning every month even if empty. */
export function monthlySeries(rows: TxRow[], count: number, now = new Date()): MonthBucket[] {
  const buckets: MonthBucket[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    buckets.push({ key: monthKey(d), label: `${MONTHS[d.getMonth()]} ${d.getFullYear()}`, valuePaisa: 0, qtyKg: 0, orders: 0 });
  }
  const idx = new Map(buckets.map((b) => [b.key, b]));
  for (const r of rows) {
    const b = idx.get(monthKey(r.date));
    if (!b) continue;
    b.valuePaisa += r.valuePaisa;
    b.qtyKg += r.qtyKg;
    b.orders += 1;
  }
  return buckets;
}

/** Sum of rows whose date falls in [from, to). */
export function sumInRange(rows: TxRow[], from: Date, to: Date): number {
  return rows.filter((r) => r.date >= from && r.date < to).reduce((a, r) => a + r.valuePaisa, 0);
}

export type Segment = "New" | "Active" | "Growing" | "Declining" | "Inactive" | "High-Value" | "Occasional";

export interface SegmentInput {
  orders: number;
  totalValuePaisa: number;
  firstDate: Date;
  lastDate: Date;
  now?: Date;
  last3Value: number;
  prev3Value: number;
  inactiveDays?: number;
  highValuePaisa?: number;
  occasionalMaxOrders?: number;
  newWithinDays?: number;
}
export interface SegmentResult { segment: Segment; reason: string; numbers: Record<string, string | number> }

export function segmentCustomer(input: SegmentInput): SegmentResult {
  const now = input.now ?? new Date();
  const inactiveDays = input.inactiveDays ?? 90;
  const occasionalMaxOrders = input.occasionalMaxOrders ?? 2;
  const newWithinDays = input.newWithinDays ?? 30;
  const daysSinceLast = Math.floor((now.getTime() - input.lastDate.getTime()) / 86400000);
  const growth = computeGrowth(input.last3Value, input.prev3Value);
  const numbers = {
    orders: input.orders,
    totalValue: input.totalValuePaisa,
    last3: input.last3Value,
    prev3: input.prev3Value,
    growthPct: growth.pct,
    daysSinceLast,
  };

  if (input.orders === 0) return { segment: "Inactive", reason: "No purchases yet.", numbers };
  if (daysSinceLast > inactiveDays) return { segment: "Inactive", reason: `No purchase in the last ${daysSinceLast} days (threshold ${inactiveDays}).`, numbers };
  if (input.orders <= 1 || (now.getTime() - input.firstDate.getTime()) / 86400000 <= newWithinDays) {
    return { segment: "New", reason: `First purchase ${Math.floor((now.getTime() - input.firstDate.getTime()) / 86400000)} days ago.`, numbers };
  }
  if (growth.direction === "up" && input.prev3Value > 0 && growth.pct >= 10) {
    return { segment: "Growing", reason: `Last 3 months ৳${(input.last3Value / 100).toLocaleString("en-IN")} vs previous ৳${(input.prev3Value / 100).toLocaleString("en-IN")} (+${growth.pct}%).`, numbers };
  }
  if (growth.direction === "down" && input.prev3Value > 0 && growth.pct <= -10) {
    return { segment: "Declining", reason: `Last 3 months ৳${(input.last3Value / 100).toLocaleString("en-IN")} vs previous ৳${(input.prev3Value / 100).toLocaleString("en-IN")} (${growth.pct}%).`, numbers };
  }
  if (input.highValuePaisa && input.totalValuePaisa >= input.highValuePaisa) {
    return { segment: "High-Value", reason: `Lifetime purchases ৳${(input.totalValuePaisa / 100).toLocaleString("en-IN")} (≥ threshold ৳${(input.highValuePaisa / 100).toLocaleString("en-IN")}).`, numbers };
  }
  if (input.orders <= occasionalMaxOrders) return { segment: "Occasional", reason: `Only ${input.orders} order(s) to date.`, numbers };
  return { segment: "Active", reason: `${input.orders} orders; steady purchases.`, numbers };
}

export interface CustomerSummary {
  totalValuePaisa: number;
  totalQtyKg: number;
  orders: number;
  firstDate: Date | null;
  lastDate: Date | null;
  avgOrderPaisa: number;
}
export function summarize(rows: TxRow[]): CustomerSummary {
  if (rows.length === 0) return { totalValuePaisa: 0, totalQtyKg: 0, orders: 0, firstDate: null, lastDate: null, avgOrderPaisa: 0 };
  const sorted = [...rows].sort((a, b) => a.date.getTime() - b.date.getTime());
  const totalValuePaisa = sorted.reduce((a, r) => a + r.valuePaisa, 0);
  const totalQtyKg = sorted.reduce((a, r) => a + r.qtyKg, 0);
  return {
    totalValuePaisa,
    totalQtyKg,
    orders: sorted.length,
    firstDate: sorted[0].date,
    lastDate: sorted[sorted.length - 1].date,
    avgOrderPaisa: Math.round(totalValuePaisa / sorted.length),
  };
}

/** Trailing N months vs the N months before that, for growth. */
export function trailingComparison(rows: TxRow[], months: number, now = new Date()) {
  const recentStart = new Date(now.getFullYear(), now.getMonth() - (months - 1), 1);
  const prevStart = new Date(now.getFullYear(), now.getMonth() - (2 * months - 1), 1);
  const recent = rows.filter((r) => r.date >= recentStart).reduce((a, r) => a + r.valuePaisa, 0);
  const previous = rows.filter((r) => r.date >= prevStart && r.date < recentStart).reduce((a, r) => a + r.valuePaisa, 0);
  return { recent, previous, growth: computeGrowth(recent, previous) };
}
