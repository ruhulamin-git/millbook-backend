import { newId, query, queryOne, type DbClient } from "./db";

export type MovementType =
  | "PURCHASE_IN"
  | "PRODUCTION_CONSUMPTION"
  | "PRODUCTION_OUTPUT"
  | "SALE_OUT"
  | "RETURN_IN"
  | "RETURN_OUT"
  | "STOCK_ADJUSTMENT"
  | "REVERSAL"
  | "OPENING"
  | "DAMAGE"
  | "WASTAGE"
  | "OTHER_IN"
  | "OTHER_OUT";

export async function writeMovement(
  tx: DbClient,
  input: {
    orgId: string;
    productId: string;
    qtyBaseKg: number;
    unitCostPaisa: number;
    type: MovementType;
    referenceType?: string;
    referenceId?: string;
    createdById?: string;
    moveDate?: Date;
    allowNegative?: boolean;
  }
) {
  const totalCost = Math.round(Math.abs(input.qtyBaseKg) * input.unitCostPaisa) * (input.qtyBaseKg < 0 ? -1 : 1);
  const unitCost = Math.round(input.unitCostPaisa);

  await query(
    `INSERT INTO "InventoryMovement"
      ("id", "organizationId", "productId", "type", "qtyBaseKg", "unitCostPaisa", "totalCostPaisa", "referenceType", "referenceId", "createdById", "moveDate")
     VALUES ($1, $2, $3, $4::"MovementType", $5, $6, $7, $8, $9, $10, $11)`,
    [
      newId(),
      input.orgId,
      input.productId,
      input.type,
      input.qtyBaseKg,
      unitCost,
      totalCost,
      input.referenceType ?? null,
      input.referenceId ?? null,
      input.createdById ?? null,
      input.moveDate ?? new Date(),
    ],
    tx
  );

  let balance: { qtyBaseKg: number; valuePaisa: number } | null = null;
  if (input.qtyBaseKg < 0 && !input.allowNegative) {
    balance = await queryOne<{ qtyBaseKg: number; valuePaisa: number }>(
      `UPDATE "InventoryBalance"
       SET "qtyBaseKg" = "qtyBaseKg" + $3,
           "valuePaisa" = "valuePaisa" + $4,
           "updatedAt" = CURRENT_TIMESTAMP
       WHERE "organizationId" = $1 AND "productId" = $2 AND "qtyBaseKg" >= $5
       RETURNING "qtyBaseKg", "valuePaisa"`,
      [input.orgId, input.productId, input.qtyBaseKg, totalCost, Math.abs(input.qtyBaseKg)],
      tx
    );
    if (!balance) throw new Error("Insufficient stock or concurrent inventory change. Please retry.");
  } else {
    balance = await queryOne<{ qtyBaseKg: number; valuePaisa: number }>(
      `INSERT INTO "InventoryBalance" ("organizationId", "productId", "qtyBaseKg", "valuePaisa", "updatedAt")
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
       ON CONFLICT ("organizationId", "productId") DO UPDATE
         SET "qtyBaseKg" = "InventoryBalance"."qtyBaseKg" + EXCLUDED."qtyBaseKg",
             "valuePaisa" = "InventoryBalance"."valuePaisa" + EXCLUDED."valuePaisa",
             "updatedAt" = CURRENT_TIMESTAMP
       RETURNING "qtyBaseKg", "valuePaisa"`,
      [input.orgId, input.productId, input.qtyBaseKg, totalCost],
      tx
    );
  }
  return { nextQty: Number(balance?.qtyBaseKg ?? 0), nextVal: Number(balance?.valuePaisa ?? 0) };
}

export async function getBalanceQty(orgId: string, productId: string): Promise<number> {
  const b = await queryOne<{ qtyBaseKg: number }>(
    `SELECT "qtyBaseKg" FROM "InventoryBalance" WHERE "organizationId" = $1 AND "productId" = $2 LIMIT 1`,
    [orgId, productId]
  );
  return b ? Number(b.qtyBaseKg) : 0;
}
