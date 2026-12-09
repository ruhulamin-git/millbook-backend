import { z } from "zod";

export const purchaseSchema = z.object({
  supplierId: z.string().min(1),
  purchaseDate: z.string().min(1, "Date required"),
  items: z.array(z.object({
    productId: z.string().min(1),
    qty: z.number().positive("Quantity must be positive"),
    unitCode: z.string().default("kg"),
    ratePerKg: z.number().min(0, "Rate must be >= 0"),
  })).min(1),
  transport: z.number().min(0).default(0),
  otherCost: z.number().min(0).default(0),
  paid: z.number().min(0).default(0),
  paymentMethod: z.string().optional(),
  accountId: z.string().optional(),
  truckNumber: z.string().optional(),
  slipNumber: z.string().optional(),
  moisturePct: z.number().min(0).max(100).optional(),
  notes: z.string().optional(),
});

export const saleSchema = z.object({
  customerId: z.string().min(1),
  invoiceDate: z.string().min(1),
  items: z.array(z.object({
    productId: z.string().min(1),
    qty: z.number().positive(),
    unitCode: z.string().default("kg"),
    ratePerKg: z.number().min(0),
    discount: z.number().min(0).default(0),
  })).min(1),
  invoiceDiscount: z.number().min(0).default(0),
  paid: z.number().min(0).default(0),
  paymentMethod: z.string().optional(),
  accountId: z.string().optional(),
  notes: z.string().optional(),
});

export const productionSchema = z.object({
  batchDate: z.string().min(1),
  shift: z.string().optional(),
  wheatKg: z.number().positive(),
  outputs: z.array(z.object({
    productId: z.string().min(1),
    qtyKg: z.number().min(0),
  })).min(1),
  directCost: z.number().min(0).default(0),
  notes: z.string().optional(),
});

export const paymentSchema = z.object({
  partyId: z.string().min(1),
  payDate: z.string().min(1),
  direction: z.enum(["RECEIPT", "PAYMENT"]),
  amount: z.number().positive(),
  method: z.string().default("Cash"),
  accountId: z.string().optional(),
  saleId: z.string().optional(),
  reference: z.string().optional(),
  notes: z.string().optional(),
});

export const expenseSchema = z.object({
  expenseDate: z.string().min(1),
  categoryId: z.string().min(1),
  description: z.string().min(1),
  amount: z.number().positive(),
  method: z.string().default("Cash"),
  accountId: z.string().optional(),
  vendor: z.string().optional(),
  notes: z.string().optional(),
});
