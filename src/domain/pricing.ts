// Pricing engine — pure cost-to-price math (no DB imports, safe for client bundles).
// All money values in this module are Taka per kg unless suffixed otherwise.

export interface PricingInputs {
  /** Raw material product chosen as the main input (e.g. Wheat / Wheat Canada). */
  rawMaterialId: string;
  /** Purchase/weighted-average cost of the raw material, ৳ per kg. */
  rawRatePerKg: number;
  /** Extraction yield: kg of finished output per 100 kg of raw material. */
  yieldPct: number;
  electricityPerKg: number;
  laborPerKg: number;
  fuelPerKg: number;
  packagingPerKg: number;
  transportPerKg: number;
  otherOverheadPerKg: number;
  /** Allowance for spillage / moisture / rejected output, % of direct cost. */
  wastagePct: number;
  vatPct: number;
  /** Desired markup on total production cost, %. */
  markupPct: number;
}

export interface PricingResult {
  rawKgPerOutputKg: number;
  rawCostPerKg: number;
  directCostPerKg: number;
  wastageCostPerKg: number;
  productionCostPerKg: number;
  markupPerKg: number;
  priceBeforeVatPerKg: number;
  vatPerKg: number;
  sellingPricePerKg: number;
  grossMarginPct: number;
  sellingPricePerBag: number;
  productionCostPerBag: number;
}

export const PRICING_DEFAULTS: PricingInputs = {
  rawMaterialId: "",
  rawRatePerKg: 43,
  yieldPct: 80,
  electricityPerKg: 0,
  laborPerKg: 0,
  fuelPerKg: 0,
  packagingPerKg: 0,
  transportPerKg: 0,
  otherOverheadPerKg: 0,
  wastagePct: 2,
  vatPct: 0,
  markupPct: 10,
};

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function normalizePricing(raw: Partial<PricingInputs> | null | undefined): PricingInputs {
  const r = raw ?? {};
  return {
    rawMaterialId: typeof r.rawMaterialId === "string" ? r.rawMaterialId : "",
    rawRatePerKg: Math.max(0, num(r.rawRatePerKg, PRICING_DEFAULTS.rawRatePerKg)),
    yieldPct: clamp(num(r.yieldPct, PRICING_DEFAULTS.yieldPct), 1, 100),
    electricityPerKg: Math.max(0, num(r.electricityPerKg)),
    laborPerKg: Math.max(0, num(r.laborPerKg)),
    fuelPerKg: Math.max(0, num(r.fuelPerKg)),
    packagingPerKg: Math.max(0, num(r.packagingPerKg)),
    transportPerKg: Math.max(0, num(r.transportPerKg)),
    otherOverheadPerKg: Math.max(0, num(r.otherOverheadPerKg)),
    wastagePct: clamp(num(r.wastagePct), 0, 100),
    vatPct: clamp(num(r.vatPct), 0, 100),
    markupPct: clamp(num(r.markupPct), 0, 1000),
  };
}

/** Cost build-up for one kg of finished output. */
export function computePricing(input: Partial<PricingInputs>, bagKg = 50): PricingResult {
  const i = normalizePricing(input);
  const rawKgPerOutputKg = 100 / i.yieldPct;
  const rawCostPerKg = i.rawRatePerKg * rawKgPerOutputKg;
  const directCostPerKg =
    i.electricityPerKg + i.laborPerKg + i.fuelPerKg + i.packagingPerKg + i.transportPerKg + i.otherOverheadPerKg;
  const wastageCostPerKg = (rawCostPerKg + directCostPerKg) * (i.wastagePct / 100);
  const productionCostPerKg = rawCostPerKg + directCostPerKg + wastageCostPerKg;
  const markupPerKg = productionCostPerKg * (i.markupPct / 100);
  const priceBeforeVatPerKg = productionCostPerKg + markupPerKg;
  const vatPerKg = priceBeforeVatPerKg * (i.vatPct / 100);
  const sellingPricePerKg = priceBeforeVatPerKg + vatPerKg;
  const grossMarginPct =
    sellingPricePerKg > 0 ? ((sellingPricePerKg - productionCostPerKg) / sellingPricePerKg) * 100 : 0;
  return {
    rawKgPerOutputKg,
    rawCostPerKg,
    directCostPerKg,
    wastageCostPerKg,
    productionCostPerKg,
    markupPerKg,
    priceBeforeVatPerKg,
    vatPerKg,
    sellingPricePerKg,
    grossMarginPct,
    sellingPricePerBag: sellingPricePerKg * bagKg,
    productionCostPerBag: productionCostPerKg * bagKg,
  };
}

/** Convert a Taka value to integer paisa. */
export function takaToPaisa(taka: number): number {
  return Math.round(Number(taka) * 100);
}

export interface PricingProductRow {
  id: string;
  code: string;
  name: string;
  type: string;
  bagKg: number;
  currentRatePaisa: number;
  sellable: boolean;
  producible: boolean;
  profile: PricingInputs | null;
  result: PricingResult | null;
}

export interface PricingRawRow {
  id: string;
  code: string;
  name: string;
  avgCostPerKg: number;
  defaultRatePerKg: number;
}

export interface PricingBookRates {
  windowDays: number;
  outputKg: number;
  rawRatePerKg: number;
  electricityPerKg: number;
  laborPerKg: number;
  fuelPerKg: number;
  packagingPerKg: number;
  transportPerKg: number;
  otherOverheadPerKg: number;
  hasProduction: boolean;
}
