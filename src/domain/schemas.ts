import { z } from "zod";

const PHONE_11_REGEX = /^\d{11}$/;
const PHONE_11_MSG = "Phone number must be exactly 11 digits (e.g. 01712345678)";

export const optionalPhoneSchema = z.preprocess(
  (v) => (typeof v === "string" ? v.trim() : v),
  z
    .union([z.literal(""), z.string().regex(PHONE_11_REGEX, PHONE_11_MSG)])
    .optional()
    .transform((v) => (v === "" ? undefined : v))
);

export const nullablePhoneSchema = z.preprocess(
  (v) => (typeof v === "string" ? v.trim() : v),
  z
    .union([z.literal(""), z.null(), z.string().regex(PHONE_11_REGEX, PHONE_11_MSG)])
    .optional()
    .transform((v) => (v === "" ? null : v))
);

export const loginSchema = z.object({
  email: z.string().trim().email("Enter a valid email address"),
  password: z.string().min(1, "Password is required"),
});

export const createUserSchema = z.object({
  email: z.string().trim().email("Enter a valid email address"),
  name: z.string().trim().min(2).max(100),
  phone: optionalPhoneSchema,
  password: z.string().min(8, "Password must be at least 8 characters").max(128),
  role: z.enum(["OWNER", "MANAGER"]).default("MANAGER"),
  customRoleId: z.string().min(1).nullable().optional(),
});

export const updateUserSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  phone: nullablePhoneSchema,
  role: z.enum(["OWNER", "MANAGER"]).optional(),
  customRoleId: z.string().min(1).nullable().optional(),
});

export const updateProfileSchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  phone: nullablePhoneSchema,
  currentPassword: z.string().min(1).optional(),
  newPassword: z.string().min(8, "New password must be at least 8 characters").max(128).optional(),
});

export const updateUserRoleSchema = z.object({
  role: z.enum(["OWNER", "MANAGER"]).optional(),
  customRoleId: z.string().min(1).nullable().optional(),
});
export const updateUserActiveSchema = z.object({ active: z.boolean() });
export const resetPasswordSchema = z.object({ password: z.string().min(8).max(128).optional() });

export const updateOrgSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  address: z.string().trim().max(300).nullable().optional(),
  phone: nullablePhoneSchema,
});

export const updateSettingSchema = z.object({
  key: z.string().trim().min(1).max(100),
  value: z.string().max(10000),
});

export const createExpenseCategorySchema = z.object({
  name: z.string().trim().min(1).max(100),
  nameBn: z.string().trim().max(100).optional(),
  code: z.string().trim().max(30).nullable().optional(),
  pnlGroup: z
    .enum([
      "DIRECT_PRODUCTION",
      "ADMIN",
      "SELLING",
      "FACTORY_OVERHEAD",
      "DEPRECIATION",
      "FINANCE",
      "TAX",
      "OTHER_OPERATING_INCOME",
      "NON_OPERATING_INCOME",
      "NON_OPERATING_EXPENSE",
    ])
    .default("ADMIN"),
  direction: z.enum(["EXPENSE", "INCOME"]).default("EXPENSE"),
});

export const updateExpenseCategorySchema = createExpenseCategorySchema.partial();

export const createPartySchema = z.object({
  name: z.string().trim().min(2).max(120),
  type: z.enum(["CUSTOMER", "SUPPLIER", "BOTH"]).default("CUSTOMER"),
  phone: optionalPhoneSchema,
  email: z.string().trim().email().or(z.literal("")).optional(),
  address: z.string().trim().max(300).optional(),
  contactPerson: z.string().trim().max(100).optional(),
  shopName: z.string().trim().max(120).optional(),
  nid: z.string().trim().max(40).optional(),
  area: z.string().trim().max(100).optional(),
  district: z.string().trim().max(100).optional(),
  customerType: z.string().trim().max(60).optional(),
  openingTaka: z.number().finite().min(0).default(0),
  openingIsPayable: z.boolean().optional(),
  creditLimitTaka: z.number().finite().min(0).default(0),
  isActive: z.boolean().optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const updatePartySchema = createPartySchema.partial().extend({
  phone: nullablePhoneSchema,
});

export const createAccountSchema = z.object({
  name: z.string().trim().min(2).max(100),
  type: z.enum(["CASH", "BANK", "BKASH", "NAGAD", "OTHER_MOBILE_WALLET"]).default("CASH"),
  provider: z.string().trim().max(100).optional(),
  numberRef: z.string().trim().max(100).optional(),
  openingTaka: z.number().finite().default(0),
});

export const updateAccountSchema = createAccountSchema.partial();

export const createSalarySchema = z.object({
  name: z.string().trim().min(2).max(100),
  designation: z.string().trim().min(1).max(100),
  phone: optionalPhoneSchema,
  monthlySalaryTaka: z.number().finite().positive(),
});

export const updateSalarySchema = z.object({
  name: z.string().trim().min(2).max(100).optional(),
  designation: z.string().trim().min(1).max(100).optional(),
  phone: nullablePhoneSchema,
  monthlySalaryTaka: z.number().finite().positive().optional(),
});

export const paySalarySchema = z.object({
  periodYear: z.number().int().min(2015).max(2055),
  periodMonth: z.number().int().min(1).max(12),
  payDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
  amountTaka: z.number().finite().positive("Salary amount must be greater than zero"),
  method: z.string().trim().min(1).max(100).default("Cash"),
  accountId: z.string().min(1).optional(),
  categoryId: z.string().min(1).optional(),
  reference: z.string().trim().max(200).optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const updateExpenseSchema = z.object({
  expenseDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional(),
  categoryId: z.string().min(1).optional(),
  description: z.string().trim().min(1).max(2000).optional(),
  amount: z.number().finite().positive().optional(),
  method: z.string().max(100).optional(),
  accountId: z.string().min(1).nullable().optional(),
  vendor: z.string().max(200).nullable().optional(),
  reference: z.string().max(200).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

export const updatePaymentSchema = z.object({
  payDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD").optional(),
  method: z.string().max(100).optional(),
  reference: z.string().max(200).nullable().optional(),
  notes: z.string().max(2000).nullable().optional(),
});

export const correctionRequestSchema = z.object({
  entityType: z.enum(["SALE", "PURCHASE", "EXPENSE", "PAYMENT"]),
  entityId: z.string().min(1),
  reason: z.string().trim().min(3).max(1000),
  proposed: z.record(z.unknown()).default({}),
});

export const correctionDecisionSchema = z.object({
  approve: z.boolean(),
  notes: z.string().trim().max(1000).optional(),
});

export const stockTakeSchema = z.object({
  takeDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
  reason: z.string().trim().max(500).optional(),
  items: z.array(z.object({ productId: z.string().min(1), physicalKg: z.number().finite().nonnegative() })).min(1).max(200),
});

export const reconciliationSchema = z.object({
  accountId: z.string().min(1),
  reconDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
  statementTaka: z.number().finite(),
  notes: z.string().trim().max(1000).optional(),
});

export const voidDocumentSchema = z.object({ reason: z.string().trim().min(3, "Reason is required").max(1000) });
export const reasonOptionalSchema = z.object({ reason: z.string().trim().max(1000).optional() });
export const alertAckSchema = z.object({
  resolution: z.string().trim().max(1000).optional(),
  status: z.enum(["ACKNOWLEDGED", "RESOLVED"]).optional(),
});
export const viewAsSchema = z.object({ role: z.enum(["OWNER", "MANAGER", "CLEAR"]).nullable().optional() });

export const investorCapitalSchema = z.object({
  txnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  type: z.enum(["INITIAL_INVESTMENT", "TOP_UP", "CAPITAL_WITHDRAWAL", "ADJUSTMENT"]),
  amountTaka: z.number().finite().positive(),
  accountId: z.string().min(1).optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const investorAgreementSchema = z.object({
  monthlyTaka: z.number().finite().nonnegative(),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().max(500).optional(),
});

export const updateProductSchema = z.object({
  nameEn: z.string().trim().min(2).max(100).optional(),
  nameBn: z.string().trim().max(100).nullable().optional(),
  categoryId: z.string().min(1).nullable().optional(),
  type: z.enum(["RAW_MATERIAL", "FINISHED_GOOD", "BY_PRODUCT", "WASTE"]).optional(),
  defaultRateTaka: z.number().finite().nonnegative().optional(),
  bagKg: z.number().positive().max(5000).optional(),
  reorderKg: z.number().nonnegative().nullable().optional(),
  isActive: z.boolean().optional(),
  sellable: z.boolean().optional(),
  purchasable: z.boolean().optional(),
  producible: z.boolean().optional(),
});

export const createProductCategorySchema = z.object({
  name: z.string().trim().min(1, "Category name is required").max(100),
  nameBn: z.string().trim().max(100).nullable().optional(),
});

export const updateProductCategorySchema = createProductCategorySchema.partial();

