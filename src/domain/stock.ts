/* ============================================================
   /lib/stock — pure stock-management logic.

   Current Stock is ALWAYS derived from the movement ledger:
     Opening + StockIn + ProductionOutput + ReturnsIn + Adjust(+) 
     − ProductionConsumption − Sales − ReturnsOut − Damage/Wastage − Adjust(−)
   The cached InventoryBalance must equal the ledger sum; this
   module provides the arithmetic and status rules.
   ============================================================ */

export type MovementKind =
  | "OPENING"
  | "PURCHASE_IN"
  | "PRODUCTION_CONSUMPTION"
  | "PRODUCTION_OUTPUT"
  | "SALE_OUT"
  | "RETURN_IN"
  | "RETURN_OUT"
  | "STOCK_ADJUSTMENT"
  | "REVERSAL"
  | "DAMAGE"
  | "WASTAGE"
  | "OTHER_IN"
  | "OTHER_OUT";

/** Sign convention by movement kind (STOCK_ADJUSTMENT/REVERSAL carry their own sign). */
const IN_TYPES: MovementKind[] = ["OPENING", "PURCHASE_IN", "PRODUCTION_OUTPUT", "RETURN_IN", "OTHER_IN"];
const OUT_TYPES: MovementKind[] = ["PRODUCTION_CONSUMPTION", "SALE_OUT", "RETURN_OUT", "DAMAGE", "WASTAGE", "OTHER_OUT"];

export const MOVEMENT_LABELS: Record<MovementKind, string> = {
  OPENING: "Opening Stock",
  PURCHASE_IN: "Purchase / Stock In",
  PRODUCTION_CONSUMPTION: "Production Consumption",
  PRODUCTION_OUTPUT: "Production Output",
  SALE_OUT: "Sale",
  RETURN_IN: "Sales Return",
  RETURN_OUT: "Purchase Return",
  STOCK_ADJUSTMENT: "Stock Adjustment",
  REVERSAL: "Reversal",
  DAMAGE: "Damaged Stock",
  WASTAGE: "Wastage",
  OTHER_IN: "Other Stock In",
  OTHER_OUT: "Other Stock Out",
};

export function isStockIn(kind: MovementKind, qtyBaseKg?: number): boolean {
  if (kind === "STOCK_ADJUSTMENT" || kind === "REVERSAL") return (qtyBaseKg ?? 0) >= 0;
  return IN_TYPES.includes(kind);
}
export function isStockOut(kind: MovementKind, qtyBaseKg?: number): boolean {
  if (kind === "STOCK_ADJUSTMENT" || kind === "REVERSAL") return (qtyBaseKg ?? 0) < 0;
  return OUT_TYPES.includes(kind);
}

export type StockStatus = "healthy" | "low" | "critical" | "out";

export function stockStatus(currentKg: number, minKg: number): StockStatus {
  if (currentKg <= 0) return "out";
  if (minKg > 0) {
    if (currentKg < minKg * 0.5) return "critical";
    if (currentKg < minKg) return "low";
  }
  return "healthy";
}

export interface LedgerMovement {
  id: string;
  date: Date;
  kind: MovementKind;
  /** signed base kg */
  qtyBaseKg: number;
  referenceType?: string | null;
  referenceId?: string | null;
  notes?: string | null;
  createdByName?: string | null;
  unitCostPaisa?: number;
}

export interface LedgerRow {
  id: string;
  date: Date;
  kind: MovementKind;
  label: string;
  inKg: number;
  outKg: number;
  balanceKg: number;
  reference: string;
  notes: string;
}

/** Build a running-balance ledger. `openingBalanceKg` = balance before the first listed movement. */
export function buildLedger(movements: LedgerMovement[], openingBalanceKg = 0): LedgerRow[] {
  const sorted = [...movements].sort((a, b) => a.date.getTime() - b.date.getTime());
  let balance = openingBalanceKg;
  return sorted.map((m) => {
    const inKg = m.qtyBaseKg > 0 ? m.qtyBaseKg : 0;
    const outKg = m.qtyBaseKg < 0 ? Math.abs(m.qtyBaseKg) : 0;
    balance += m.qtyBaseKg;
    return {
      id: m.id,
      date: m.date,
      kind: m.kind,
      label: MOVEMENT_LABELS[m.kind] ?? m.kind,
      inKg,
      outKg,
      balanceKg: Math.round(balance * 1000) / 1000,
      reference: m.referenceId ?? m.referenceType ?? "—",
      notes: m.notes ?? "",
    };
  });
}

/** Sum a movement set to a net quantity (the source-of-truth current stock). */
export function sumMovements(movements: { qtyBaseKg: number }[]): number {
  return Math.round(movements.reduce((a, m) => a + m.qtyBaseKg, 0) * 1000) / 1000;
}

export interface Sufficiency { ok: boolean; available: number; requested: number; message: string }
/** Requested is positive kg to remove. */
export function checkSufficient(availableKg: number, requestedKg: number): Sufficiency {
  const available = Math.round(availableKg * 1000) / 1000;
  const requested = Math.round(requestedKg * 1000) / 1000;
  if (requested <= available) return { ok: true, available, requested, message: "" };
  return {
    ok: false,
    available,
    requested,
    message: `Insufficient stock. Available: ${available.toLocaleString()} kg. Requested: ${requested.toLocaleString()} kg.`,
  };
}

export function toBags(kg: number, bagKg?: number | null): number {
  const size = bagKg && bagKg > 0 ? bagKg : 50;
  return Math.round((kg / size) * 1000) / 1000;
}

export interface ConsistencyRow { productId: string; name: string; balanceKg: number; ledgerKg: number; diffKg: number; ok: boolean }
/** Verify cached InventoryBalance equals the ledger sum for every product. */
export function checkConsistency(
  products: { id: string; name: string; balanceKg: number; ledgerKg: number }[]
): { rows: ConsistencyRow[]; ok: boolean } {
  const rows = products.map((p) => {
    const diffKg = Math.round((p.balanceKg - p.ledgerKg) * 1000) / 1000;
    return { productId: p.id, name: p.name, balanceKg: p.balanceKg, ledgerKg: p.ledgerKg, diffKg, ok: Math.abs(diffKg) < 0.001 };
  });
  return { rows, ok: rows.every((r) => r.ok) };
}
