import { query, queryOne } from "../../lib/db";
import {
  assessPnlReadiness,
  comparePnl,
  computePnl,
  resolvePeriod,
  type PeriodDef,
  type PeriodPreset,
  type PnlDelta,
  type PnlGroup,
  type PnlInput,
  type PnlStatement,
  type PType,
  type ReadinessItem,
} from "../../domain/pnl";

export interface PnlPeriodQuery {
  preset: PeriodPreset;
  opts: { date?: string; month?: number; year?: number; from?: string; to?: string };
}

export function previousPeriod(p: PeriodDef): PeriodDef {
  const lenMs = p.end.getTime() - p.start.getTime() + 1;
  const end = new Date(p.start.getTime() - 1);
  const start = new Date(end.getTime() - lenMs + 1);
  return { start, end, label: "Previous period" };
}

export async function buildPnlInput(orgId: string, period: PeriodDef): Promise<PnlInput> {
  const startStr = period.start.toISOString().slice(0, 10);
  const endStr = period.end.toISOString().slice(0, 10);

  const [sales, saleItems, returns, returnItems, purchases, expenses, batches, batchOutputs, products, invBefore, invThrough, taxSetting] =
    await Promise.all([
      query<any>(
        `SELECT s.*, c."name" AS "customerName" FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId"
         WHERE s."organizationId" = $1 AND s."status" = 'FINAL' AND s."invoiceDate" >= $2::date AND s."invoiceDate" <= $3::date`,
        [orgId, startStr, endStr]
      ),
      query<any>(
        `SELECT si.*, p."nameEn" AS "productName", p."type" AS "productType"
         FROM "SaleItem" si JOIN "Sale" s ON s."id" = si."saleId" JOIN "Product" p ON p."id" = si."productId"
         WHERE s."organizationId" = $1 AND s."status" = 'FINAL' AND s."invoiceDate" >= $2::date AND s."invoiceDate" <= $3::date`,
        [orgId, startStr, endStr]
      ),
      query<any>(
        `SELECT * FROM "SalesReturn" WHERE "organizationId" = $1 AND "returnDate" >= $2::date AND "returnDate" <= $3::date`,
        [orgId, startStr, endStr]
      ),
      query<any>(
        `SELECT sri.* FROM "SalesReturnItem" sri JOIN "SalesReturn" sr ON sr."id" = sri."salesReturnId"
         WHERE sr."organizationId" = $1 AND sr."returnDate" >= $2::date AND sr."returnDate" <= $3::date`,
        [orgId, startStr, endStr]
      ),
      query<any>(
        `SELECT p.*, s."name" AS "supplierName" FROM "Purchase" p JOIN "Party" s ON s."id" = p."supplierId"
         WHERE p."organizationId" = $1 AND p."status" = 'FINAL' AND p."purchaseDate" >= $2::date AND p."purchaseDate" <= $3::date`,
        [orgId, startStr, endStr]
      ),
      query<any>(
        `SELECT e.*, c."name" AS "catName", c."pnlGroup" AS "catGroup", c."direction" AS "catDir"
         FROM "Expense" e JOIN "ExpenseCategory" c ON c."id" = e."categoryId"
         WHERE e."organizationId" = $1 AND e."expenseDate" >= $2::date AND e."expenseDate" <= $3::date`,
        [orgId, startStr, endStr]
      ),
      query<any>(
        `SELECT * FROM "ProductionBatch" WHERE "organizationId" = $1 AND "batchDate" >= $2::date AND "batchDate" <= $3::date`,
        [orgId, startStr, endStr]
      ),
      query<any>(
        `SELECT po.*, p."type" AS "productType"
         FROM "ProductionOutput" po JOIN "ProductionBatch" b ON b."id" = po."batchId" JOIN "Product" p ON p."id" = po."productId"
         WHERE b."organizationId" = $1 AND b."batchDate" >= $2::date AND b."batchDate" <= $3::date`,
        [orgId, startStr, endStr]
      ),
      query<any>(`SELECT * FROM "Product" WHERE "organizationId" = $1`, [orgId]),
      query<{ productId: string; sumCost: number }>(
        `SELECT "productId", COALESCE(SUM("totalCostPaisa"),0) AS "sumCost" FROM "InventoryMovement"
         WHERE "organizationId" = $1 AND "moveDate" < $2::timestamp GROUP BY "productId"`,
        [orgId, period.start.toISOString()]
      ),
      query<{ productId: string; sumCost: number }>(
        `SELECT "productId", COALESCE(SUM("totalCostPaisa"),0) AS "sumCost" FROM "InventoryMovement"
         WHERE "organizationId" = $1 AND "moveDate" <= $2::timestamp GROUP BY "productId"`,
        [orgId, period.end.toISOString()]
      ),
      queryOne<{ value: string }>(`SELECT "value" FROM "AppSetting" WHERE "organizationId" = $1 AND "key" = 'TAX_RATE_PCT'`, [orgId]),
    ]);

  const parsedTax = parseFloat(taxSetting?.value ?? "15");
  const taxRatePct = Number.isFinite(parsedTax) && parsedTax >= 0 ? parsedTax : 15;
  const beforeMap = new Map(invBefore.map((r) => [r.productId, Number(r.sumCost ?? 0)]));
  const throughMap = new Map(invThrough.map((r) => [r.productId, Number(r.sumCost ?? 0)]));

  const saleItemsBySale = new Map<string, any[]>();
  for (const it of saleItems) {
    const l = saleItemsBySale.get(it.saleId) ?? [];
    l.push(it);
    saleItemsBySale.set(it.saleId, l);
  }
  const retItemsByRet = new Map<string, any[]>();
  for (const it of returnItems) {
    const l = retItemsByRet.get(it.salesReturnId) ?? [];
    l.push(it);
    retItemsByRet.set(it.salesReturnId, l);
  }
  const outputsByBatch = new Map<string, any[]>();
  for (const o of batchOutputs) {
    const l = outputsByBatch.get(o.batchId) ?? [];
    l.push(o);
    outputsByBatch.set(o.batchId, l);
  }

  return {
    period,
    transactionCogs: sales.reduce((a, s) => a + Number(s.cogsPaisa), 0),
    taxRatePct,
    sales: sales.map((s) => ({
      id: s.id,
      invoiceNo: s.invoiceNo,
      date: new Date(s.invoiceDate),
      customer: s.customerName,
      subtotal: Number(s.subtotalPaisa),
      discount: Number(s.discountPaisa),
      total: Number(s.totalPaisa),
      cogs: Number(s.cogsPaisa),
      items: (saleItemsBySale.get(s.id) ?? []).map((it) => ({
        productId: it.productId,
        productName: it.productName,
        productType: it.productType as PType,
        qtyKg: Number(it.baseKg),
        revenue: Number(it.lineTotalPaisa),
        cogs: Math.round(Number(it.baseKg) * Number(it.unitCostPaisa)),
      })),
    })),
    salesReturns: returns.flatMap((r) => {
      const rItems = retItemsByRet.get(r.id) ?? [];
      return rItems.length
        ? rItems.map((it) => ({ id: r.id, date: new Date(r.returnDate), amount: Math.round(Number(it.valuePaisa)), productId: it.productId, qtyKg: Number(it.baseKg) }))
        : [{ id: r.id, date: new Date(r.returnDate), amount: Number(r.amountPaisa) }];
    }),
    purchases: purchases.map((p) => ({
      id: p.id,
      date: new Date(p.purchaseDate),
      supplier: p.supplierName,
      subtotal: Number(p.subtotalPaisa),
      discount: Number(p.discountPaisa),
      returnAmount: Number(p.returnPaisa),
      transport: Number(p.transportPaisa),
      otherCost: Number(p.otherCostPaisa),
    })),
    expenses: expenses.map((e) => ({
      id: e.id,
      date: new Date(e.expenseDate),
      category: e.catName,
      group: e.catGroup as PnlGroup,
      direction: (e.catDir === "INCOME" ? "INCOME" : "EXPENSE") as "INCOME" | "EXPENSE",
      amount: Number(e.amountPaisa),
      description: e.description,
    })),
    production: batches.map((b) => ({
      id: b.id,
      batchNo: b.batchNo,
      date: new Date(b.batchDate),
      wheatKg: Number(b.wheatKg),
      wheatCost: Number(b.wheatCostPaisa),
      directCost: Number(b.directCostPaisa),
      wastageKg: Number(b.wastageKg),
      outputs: (outputsByBatch.get(b.id) ?? []).map((o) => ({
        productId: o.productId,
        productType: o.productType as PType,
        qtyKg: Number(o.qtyKg),
        cost: Number(o.totalCostPaisa),
      })),
    })),
    inventory: products.map((p) => ({
      productId: p.id,
      name: p.nameEn,
      type: p.type as PType,
      openingValue: beforeMap.get(p.id) ?? 0,
      closingValue: throughMap.get(p.id) ?? 0,
    })),
  };
}

export async function buildPnlReport(
  orgId: string,
  period: PnlPeriodQuery,
  withComparison = true
): Promise<{ statement: PnlStatement; comparison: PnlDelta[]; previous: PnlStatement | null; period: PeriodDef; readiness: ReadinessItem[]; taxRatePct: number }> {
  const def = resolvePeriod(period.preset, period.opts);
  const input = await buildPnlInput(orgId, def);
  const statement = computePnl(input);
  const taxRatePct = input.taxRatePct ?? 15;
  const readiness = assessPnlReadiness(input, taxRatePct);

  let previous: PnlStatement | null = null;
  let comparison: PnlDelta[] = [];
  if (withComparison) {
    const prevInput = await buildPnlInput(orgId, previousPeriod(def));
    previous = computePnl(prevInput);
    comparison = comparePnl(statement, previous);
  }
  return { statement, comparison, previous, period: def, readiness, taxRatePct };
}

export async function buildMonthlyBreakdown(orgId: string, start: Date, end: Date) {
  const months: { label: string; statement: PnlStatement }[] = [];
  let cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  while (cursor <= end) {
    const mStart = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), 1));
    const mEnd = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1) - 1);
    const label = `${mStart.getUTCFullYear()}-${String(mStart.getUTCMonth() + 1).padStart(2, "0")}`;
    const input = await buildPnlInput(orgId, { start: mStart < start ? start : mStart, end: mEnd > end ? end : mEnd, label });
    months.push({ label, statement: computePnl(input) });
    cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
  }
  return months;
}
