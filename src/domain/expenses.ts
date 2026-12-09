/**
 * Split expense categories into two simple buckets the owner thinks in:
 *  - "fixed"  → salaries & fixed costs (salary, wages, rent, depreciation, insurance…)
 *  - "day"    → day-to-day running expenses (transport, repairs, fuel, misc…)
 */
const FIXED = /salary|salaries|wage|wages|labou?r|rent|lease|insurance|internet|subscription|depreciation|interest|bonus|allowance/i;

export type ExpenseBucket = "day" | "fixed";

export function expenseBucket(categoryName: string): ExpenseBucket {
  return FIXED.test(categoryName) ? "fixed" : "day";
}

export const BUCKET_LABEL: Record<ExpenseBucket, string> = {
  day: "Day-to-day",
  fixed: "Salary & fixed",
};
