import { z } from "zod";
import { nullablePhoneSchema, optionalPhoneSchema } from "./schemas";

const id = z.string().min(1);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const money = z.number().finite().nonnegative();
const positive = z.number().finite().positive();
const optionalText = z.string().max(2000).optional();
const key = z.string().min(6).max(200).optional();
const unitCode = z.enum(["kg", "bag", "ton"]);

export function readInput<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`Invalid ${issue?.path.join(".") || "request"}: ${issue?.message || "invalid value"}`);
  }
  return parsed.data;
}

export const saleInput = z.object({
  customerId: id, invoiceDate: date,
  items: z.array(z.object({ productId: id, qty: positive, unitCode, ratePerKg: money, discountTaka: money.optional() })).min(1).max(200),
  invoiceDiscount: money.optional(), paid: money.optional(), paymentMethod: optionalText,
  accountId: id.optional(), notes: optionalText, idempotencyKey: key,
});
export const purchaseInput = z.object({
  supplierId: id, purchaseDate: date,
  items: z.array(z.object({ productId: id, qty: positive, unitCode, ratePerKg: money })).min(1).max(200),
  transport: money.optional(), otherCost: money.optional(), discount: money.optional(), paid: money.optional(),
  paymentMethod: optionalText, accountId: id.optional(), truckNumber: optionalText, slipNumber: optionalText,
  moisturePct: z.number().finite().min(0).max(100).optional(), notes: optionalText, idempotencyKey: key,
});
export const productionInput = z.object({
  batchDate: date, shift: optionalText, wheatProductId: id, wheatKg: positive,
  outputs: z.array(z.object({ productId: id, qtyKg: positive })).min(1).max(100),
  directCost: money.optional(), notes: optionalText, idempotencyKey: key,
});
export const paymentInput = z.object({
  partyId: id, payDate: date, direction: z.enum(["RECEIPT", "PAYMENT"]), amount: positive,
  method: optionalText, accountId: id.optional(), saleId: id.optional(), purchaseId: id.optional(),
  reference: optionalText, notes: optionalText, idempotencyKey: key,
});
export const expenseInput = z.object({
  expenseDate: date, categoryId: id, description: z.string().trim().min(1).max(2000), amount: positive,
  method: optionalText, accountId: id.optional(), vendor: optionalText, reference: optionalText,
  notes: optionalText, idempotencyKey: key,
});
export const transferInput = z.object({
  fromAccountId: id, toAccountId: id, transferDate: date, amount: positive, notes: optionalText,
});
export const closingInput = z.object({ businessDate: date, actualCash: money, openingCash: money.optional(), notes: optionalText });
export const payoutInput = z.object({
  investorId: id, year: z.number().int().min(2000).max(2100), month: z.number().int().min(1).max(12),
  paid: positive, method: optionalText, accountId: id.optional(), payDate: date.optional(),
  reference: optionalText, notes: optionalText,
});
export const investorCreateInput = z.object({
  name: z.string().trim().min(2).max(100),
  phone: optionalPhoneSchema,
  address: optionalText,
  notes: optionalText,
  type: z.enum(["PARTNER_INVESTOR", "INVESTOR"]).optional(),
  status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
  initialInvestmentTaka: money.optional(),
  monthlyPayoutTaka: money.optional(),
  investmentDate: date.optional(),
});
export const investorUpdateInput = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  phone: nullablePhoneSchema,
  address: z.string().trim().max(300).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
  type: z.enum(["PARTNER_INVESTOR", "INVESTOR"]).optional(),
  status: z.enum(["ACTIVE", "INACTIVE"]).optional(),
});
export const investorDeleteInput = z.object({ investorId: id });
export const returnInput = z.object({
  returnDate: date, customerId: id.optional(), saleId: id.optional(), refundAccountId: id.optional(), reason: optionalText,
  items: z.array(z.object({ productId: id, qtyKg: positive, amountTaka: money })).min(1).max(200),
  idempotencyKey: key,
});
export const stockOpeningInput = z.object({
  kind: z.literal("opening"), date, notes: optionalText,
  items: z.array(z.object({ productId: id, qty: positive, unitCode })).min(1).max(200),
});
export const stockAdjustmentInput = z.object({
  kind: z.literal("adjust"), date, productId: id,
  adjustKind: z.enum(["STOCK_ADJUSTMENT", "DAMAGE", "WASTAGE", "OTHER_IN", "OTHER_OUT"]),
  qty: positive, direction: z.enum(["in", "out"]).optional(), reason: optionalText,
});
export const productCreateInput = z.object({
  kind: z.literal("create_product"),
  code: z.string().trim().min(1).max(30).optional(),
  nameEn: z.string().trim().min(2).max(100),
  nameBn: optionalText,
  type: z.enum(["FINISHED_GOOD", "BY_PRODUCT", "RAW_MATERIAL", "WASTE"]).default("FINISHED_GOOD"),
  categoryId: id.optional(),
  bagKg: z.number().positive().max(5000).default(50),
  defaultRateTaka: money.optional(),
  reorderKg: z.number().nonnegative().optional(),
  openingBags: z.number().nonnegative().optional(),
  sellable: z.boolean().optional(),
  producible: z.boolean().optional(),
  purchasable: z.boolean().optional(),
  tracked: z.boolean().optional(),
});
