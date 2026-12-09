// Units: canonical base = kilogram (kg).
export const BASE_UNIT = "kg";

export const UNIT_FACTORS: Record<string, number> = {
  kg: 1,
  bag: 50, // standard 50kg bag
  bag50: 50,
  ton: 1000,
  mt: 1000,
};

export function toBaseKg(qty: number, unitCode: string, customFactor?: number): number {
  const code = unitCode.toLowerCase();
  const f = customFactor ?? UNIT_FACTORS[code] ?? 1;
  const kg = qty * f;
  return Math.round(kg * 1000) / 1000;
}

export function fromBaseKg(kg: number, unitCode: string, customFactor?: number): number {
  const code = unitCode.toLowerCase();
  const f = customFactor ?? UNIT_FACTORS[code] ?? 1;
  return Math.round((kg / f) * 1000) / 1000;
}
