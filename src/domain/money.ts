// Money: single consistent strategy — integer paisa (1 BDT = 100 paisa).
// Never use float for money. All DB totals stored as BigInt paisa.

export const PAISA_PER_TAKA = 100;

export function toPaisa(taka: number | string): number {
  const n = typeof taka === "string" ? parseFloat(taka) : taka;
  if (!Number.isFinite(n)) throw new Error("Invalid money value");
  return Math.round(n * PAISA_PER_TAKA);
}

export function fromPaisa(paisa: number | bigint): number {
  return Number(paisa) / PAISA_PER_TAKA;
}

export function addPaisa(...vals: (number | bigint)[]): number {
  return vals.reduce<number>((a, b) => a + Number(b), 0);
}

export function subPaisa(a: number | bigint, b: number | bigint): number {
  return Number(a) - Number(b);
}

export function mulPaisaQty(paisaPerUnit: number | bigint, qty: number): number {
  return Math.round(Number(paisaPerUnit) * qty);
}

export function pctOf(basePaisa: number | bigint, pct: number): number {
  return Math.round((Number(basePaisa) * pct) / 100);
}

/** South-Asian digit grouping: 12,50,000 (not 1,250,000). */
export function groupSouthAsian(taka: number, decimals = 2): string {
  const sign = taka < 0 ? "-" : "";
  const abs = Math.abs(taka);
  const intPart = Math.floor(abs);
  const decPart = decimals > 0 ? Math.round((abs - intPart) * Math.pow(10, decimals)) : 0;
  const s = intPart.toString();
  let grouped: string;
  if (s.length <= 3) grouped = s;
  else {
    const last3 = s.slice(-3);
    let rest = s.slice(0, -3);
    const parts: string[] = [];
    while (rest.length > 2) {
      parts.unshift(rest.slice(-2));
      rest = rest.slice(0, -2);
    }
    if (rest) parts.unshift(rest);
    grouped = parts.join(",") + "," + last3;
  }
  if (decimals <= 0) return `${sign}${grouped}`;
  return `${sign}${grouped}.${decPart.toString().padStart(decimals, "0")}`;
}

/** Grouped number WITHOUT the ৳ symbol — render the symbol separately so it can be smaller/muted. */
export function formatBDTNumber(paisa: number | bigint, decimals = 2): string {
  return groupSouthAsian(Number(paisa) / 100, decimals);
}

/** South-Asian digit grouping: 12,50,000 (not 1,250,000). */
export function formatBDT(paisa: number | bigint, opts?: { withSymbol?: boolean }): string {
  const num = formatBDTNumber(paisa);
  return opts?.withSymbol === false ? num : `৳ ${num}`;
}

/** Compact rupees: 12.5 lakh / 1.20 crore. */
export function formatBDTCompact(paisa: number | bigint, decimals = 1): string {
  return formatLakhCrore(paisa, decimals);
}

export function formatLakhCrore(paisa: number | bigint, decimals = 2): string {
  const taka = Number(paisa) / 100;
  const d = Math.max(0, Math.min(2, decimals));
  if (Math.abs(taka) >= 1e7) return `${(taka / 1e7).toFixed(d)} crore`;
  if (Math.abs(taka) >= 1e5) return `${(taka / 1e5).toFixed(d)} lakh`;
  if (Math.abs(taka) >= 1e3) return `${(taka / 1e3).toFixed(d)} thousand`;
  return `${taka.toFixed(d)}`;
}

/** line total = round(qty * ratePerKg) - discount; all paisa integers */
export function lineTotalPaisa(qtyKg: number, ratePerKgPaisa: number | bigint, discountPaisa = 0): number {
  return Math.round(Number(ratePerKgPaisa) * qtyKg) - Number(discountPaisa);
}
