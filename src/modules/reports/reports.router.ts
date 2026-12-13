import { Router } from "express";
import ExcelJS from "exceljs";
import { query } from "../../lib/db";
import { checkInvoiceIntegrity } from "../../domain/invoice";
import { canSyncSheets, canViewFinancials, hasAnyPermission, PERMISSION_KEYS } from "../../domain/permissions";
import { forbidden } from "../../lib/errors";
import type { PeriodPreset } from "../../domain/pnl";
import { env } from "../../config/env";
import { audit } from "../../lib/audit";
import { asyncHandler } from "../../lib/errors";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermission } from "../../middleware/auth";
import { getPricingOverview } from "../products/products.router";
import { buildDashboardData } from "./dashboard.service";
import { buildMonthlyBreakdown, buildPnlReport } from "./pnl.service";

export const reportsRouter = Router();

reportsRouter.get(
  "/dashboard",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as { month?: string; fromDate?: string; toDate?: string };
    return res.json(await buildDashboardData(req.authUser.orgId, { id: req.authUser.id, role: req.authUser.role }, q));
  })
);

reportsRouter.get(
  "/reports/pnl",
  requirePermission(canViewFinancials),
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const rawMonth = q.month !== undefined ? Number(q.month) : undefined;
    const zeroBasedMonth = rawMonth !== undefined && Number.isFinite(rawMonth) ? (rawMonth >= 1 && rawMonth <= 12 ? rawMonth - 1 : rawMonth) : undefined;
    const report = await buildPnlReport(
      req.authUser.orgId,
      {
        preset: (q.preset as PeriodPreset) ?? "this_month",
        opts: { date: q.date, month: zeroBasedMonth, year: q.year ? Number(q.year) : undefined, from: q.from, to: q.to },
      },
      q.compare !== "false"
    );
    return res.json(report);
  })
);

reportsRouter.get(
  "/reports/pnl/monthly",
  requirePermission(canViewFinancials),
  asyncHandler(async (req, res) => {
    const year = Number(req.query.year) || new Date().getFullYear();
    const breakdown = await buildMonthlyBreakdown(req.authUser.orgId, new Date(year, 0, 1, 0, 0, 0, 0), new Date(year, 11, 31, 23, 59, 59, 999));
    return res.json({
      year,
      months: breakdown.map((m) => ({
        label: m.label,
        netSales: m.statement.revenue.netSales,
        cogs: m.statement.cogs.cogs,
        grossProfit: m.statement.grossProfit,
        opex: m.statement.operatingExpenses.total,
        netProfit: m.statement.netProfit,
        grossMarginPct: m.statement.grossMarginPct,
        netMarginPct: m.statement.netMarginPct,
        statement: m.statement,
      })),
    });
  })
);

reportsRouter.get(
  "/reports/integrity",
  requireAuth,
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const year = Number(req.query.year) || new Date().getFullYear();
    const [openSales, openPurchases, yearSales, negStock, pendingTakes, unapprovedClosings, openAlerts] = await Promise.all([
      query<{ id: string; invoiceNo: string; invoiceDate: string; duePaisa: number; customerId: string; customerName: string }>(
        `SELECT s."id", s."invoiceNo", s."invoiceDate", s."duePaisa", c."id" AS "customerId", c."name" AS "customerName"
         FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId"
         WHERE s."organizationId" = $1 AND s."status" = 'FINAL' AND s."duePaisa" > 0
         ORDER BY s."invoiceDate" ASC`,
        [orgId]
      ),
      query<{ id: string; refNumber: string | null; purchaseDate: string; duePaisa: number; supplierId: string; supplierName: string }>(
        `SELECT p."id", p."refNumber", p."purchaseDate", p."duePaisa", s."id" AS "supplierId", s."name" AS "supplierName"
         FROM "Purchase" p JOIN "Party" s ON s."id" = p."supplierId"
         WHERE p."organizationId" = $1 AND p."status" = 'FINAL' AND p."duePaisa" > 0
         ORDER BY p."purchaseDate" ASC`,
        [orgId]
      ),
      query<{ invoiceNo: string; status: string }>(
        `SELECT "invoiceNo","status" FROM "Sale" WHERE "organizationId" = $1 AND "invoiceDate" >= $2::date AND "invoiceDate" <= $3::date`,
        [orgId, `${year}-01-01`, `${year}-12-31`]
      ),
      query<{ productId: string; nameEn: string; qtyBaseKg: number }>(
        `SELECT ib."productId", p."nameEn", ib."qtyBaseKg"
         FROM "InventoryBalance" ib JOIN "Product" p ON p."id" = ib."productId"
         WHERE ib."organizationId" = $1 AND (ib."qtyBaseKg" < 0 OR ib."valuePaisa" < 0)`,
        [orgId]
      ),
      query<{ id: string }>(`SELECT "id" FROM "StockTake" WHERE "organizationId" = $1 AND "status" = 'PENDING'`, [orgId]),
      query<{ id: string }>(`SELECT "id" FROM "DailyClosing" WHERE "organizationId" = $1 AND "status" = 'SUBMITTED'`, [orgId]),
      query<{ id: string }>(`SELECT "id" FROM "Alert" WHERE "organizationId" = $1 AND "status" = 'OPEN' AND "severity" = 'CRITICAL'`, [orgId]),
    ]);
    const now = Date.now();
    const buildBuckets = () =>
      new Map<string, { label: string; amountPaisa: number; count: number }>([
        ["0-30", { label: "0–30 Days", amountPaisa: 0, count: 0 }],
        ["31-60", { label: "31–60 Days", amountPaisa: 0, count: 0 }],
        ["60+", { label: "60+ Days Overdue", amountPaisa: 0, count: 0 }],
      ]);

    const recMap = buildBuckets();
    const items = openSales.map((s) => {
      const days = Math.max(0, Math.floor((now - new Date(s.invoiceDate).getTime()) / 86400000));
      const bucket = days <= 30 ? "0-30" : days <= 60 ? "31-60" : "60+";
      const b = recMap.get(bucket)!;
      b.amountPaisa += Number(s.duePaisa);
      b.count += 1;
      return { saleId: s.id, invoiceNo: s.invoiceNo, customerId: s.customerId, customer: s.customerName, duePaisa: Number(s.duePaisa), days, bucket };
    });

    const payMap = buildBuckets();
    const payableItems = openPurchases.map((p) => {
      const days = Math.max(0, Math.floor((now - new Date(p.purchaseDate).getTime()) / 86400000));
      const bucket = days <= 30 ? "0-30" : days <= 60 ? "31-60" : "60+";
      const b = payMap.get(bucket)!;
      b.amountPaisa += Number(p.duePaisa);
      b.count += 1;
      return { purchaseId: p.id, refNumber: p.refNumber || `PUR-${p.id.slice(0, 8).toUpperCase()}`, supplierId: p.supplierId, supplier: p.supplierName, duePaisa: Number(p.duePaisa), days, bucket };
    });

    const integrity = checkInvoiceIntegrity(year, yearSales.map((s) => ({ invoiceNo: s.invoiceNo, voided: s.status === "VOID" })));

    return res.json({
      year,
      ageing: {
        buckets: [...recMap.values()],
        totalReceivablePaisa: items.reduce((a, x) => a + x.duePaisa, 0),
        items,
      },
      payablesAgeing: {
        buckets: [...payMap.values()],
        totalPayablePaisa: payableItems.reduce((a, x) => a + x.duePaisa, 0),
        items: payableItems,
      },
      controls: {
        negativeStockCount: negStock.length,
        negativeStockProducts: negStock.map((n) => n.nameEn),
        pendingStockTakes: pendingTakes.length,
        pendingClosings: unapprovedClosings.length,
        criticalAlerts: openAlerts.length,
      },
      invoiceIntegrity: integrity,
      sequenceGaps: integrity.missing.length > 0 ? [{ year, missing: integrity.missing }] : [],
    });
  })
);

reportsRouter.get(
  "/search",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = String(req.query.q ?? "").trim();
    if (q.length < 2) return res.json({ results: [] });
    const orgId = req.authUser.orgId;
    const like = `%${q}%`;
    const u = req.authUser;
    const canCustomers = hasAnyPermission(u, [PERMISSION_KEYS.CUSTOMER_VIEW, PERMISSION_KEYS.CUSTOMER_CREATE, PERMISSION_KEYS.SUPPLIER_VIEW]);
    const canSales = hasAnyPermission(u, [PERMISSION_KEYS.SALE_VIEW, PERMISSION_KEYS.SALE_CREATE]);
    const canProducts = hasAnyPermission(u, [PERMISSION_KEYS.PRODUCT_VIEW, PERMISSION_KEYS.STOCK_VIEW]);
    const canProd = hasAnyPermission(u, [PERMISSION_KEYS.PRODUCTION_VIEW, PERMISSION_KEYS.PRODUCTION_CREATE]);

    const [parties, sales, products, batches] = await Promise.all([
      canCustomers
        ? query<any>(`SELECT "id","code","slug","name","type","phone","shopName" FROM "Party" WHERE "organizationId" = $1 AND ("name" ILIKE $2 OR "phone" ILIKE $2 OR "code" ILIKE $2) LIMIT 6`, [orgId, like])
        : Promise.resolve([]),
      canSales
        ? query<any>(`SELECT s."id", s."invoiceNo", c."name" AS "customerName" FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId" WHERE s."organizationId" = $1 AND (s."invoiceNo" ILIKE $2 OR c."name" ILIKE $2) LIMIT 6`, [orgId, like])
        : Promise.resolve([]),
      canProducts
        ? query<any>(`SELECT "id","code","nameEn" FROM "Product" WHERE "organizationId" = $1 AND ("nameEn" ILIKE $2 OR "code" ILIKE $2) LIMIT 6`, [orgId, like])
        : Promise.resolve([]),
      canProd
        ? query<any>(`SELECT "id","batchNo","extractionPct" FROM "ProductionBatch" WHERE "organizationId" = $1 AND "batchNo" ILIKE $2 LIMIT 4`, [orgId, like])
        : Promise.resolve([]),
    ]);
    return res.json({
      results: [
        ...parties.map((p) => ({
          type: p.type === "SUPPLIER" ? "SUPPLIER" : "CUSTOMER",
          id: p.id,
          title: p.name,
          subtitle: `${p.code} · ${p.shopName || p.phone || p.type}`,
          href: p.type === "SUPPLIER" ? `/suppliers/${p.slug || p.id}` : `/customers/${p.slug || p.id}`,
        })),
        ...sales.map((s) => ({ type: "SALE", id: s.id, title: s.invoiceNo, subtitle: s.customerName, href: `/sales/${String(s.invoiceNo || s.id).toLowerCase()}` })),
        ...products.map((p) => ({ type: "PRODUCT", id: p.id, title: p.nameEn, subtitle: p.code, href: `/products` })),
        ...batches.map((b) => ({ type: "PRODUCTION", id: b.id, title: b.batchNo, subtitle: `${Number(b.extractionPct)}% yield`, href: `/production/${encodeURIComponent(b.batchNo || b.id)}` })),
      ],
    });
  })
);

reportsRouter.get(
  "/exports",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const kind = q.kind ?? "sales";
    const orgId = req.authUser.orgId;
    if (kind === "pnl" && !canViewFinancials(req.authUser)) {
      throw forbidden("Financial reports permission required to export Profit & Loss");
    }
    if (kind === "sales" && !hasAnyPermission(req.authUser, [PERMISSION_KEYS.SALE_VIEW, PERMISSION_KEYS.REPORT_VIEW])) {
      throw forbidden("Sales view permission required to export Sales");
    }
    if (kind !== "pnl" && kind !== "sales" && !hasAnyPermission(req.authUser, [PERMISSION_KEYS.PURCHASE_VIEW, PERMISSION_KEYS.REPORT_VIEW])) {
      throw forbidden("Purchase view permission required to export Purchases");
    }
    const wb = new ExcelJS.Workbook();
    wb.creator = "MillBooks";
    const ws = wb.addWorksheet(kind === "pnl" ? "Profit and Loss" : kind);

    if (kind === "pnl") {
      const rawMonth = q.month !== undefined ? Number(q.month) : undefined;
      const zeroBasedMonth = rawMonth !== undefined && Number.isFinite(rawMonth) ? (rawMonth >= 1 && rawMonth <= 12 ? rawMonth - 1 : rawMonth) : undefined;
      const { statement, period, appropriation } = await buildPnlReport(
        orgId,
        { preset: (q.preset as PeriodPreset) ?? "this_month", opts: { date: q.date, month: zeroBasedMonth, year: q.year ? Number(q.year) : undefined, from: q.from, to: q.to } },
        false
      );
      ws.columns = [{ header: "MillBooks — Manufacturing Profit & Loss", key: "k", width: 44 }, { header: "BDT", key: "v", width: 18 }];
      ws.addRow({ k: "Period", v: period.label });
      const push = (label: string, paisa: number, bold = false) => {
        const r = ws.addRow({ k: label, v: Math.round(paisa) / 100 });
        if (bold) r.font = { bold: true };
      };
      push("Flour & Finished Goods Sales", statement.revenue.flourSales);
      push("By-Products (Bran / Dust) Sales", statement.revenue.byProductSales);
      if (statement.revenue.otherProductSales) push("Other Product Sales", statement.revenue.otherProductSales);
      push("Less: Sales Returns", -statement.revenue.salesReturns);
      push("Less: Sales Discounts", -statement.revenue.salesDiscounts);
      push("NET SALES REVENUE", statement.revenue.netSales, true);
      push("  Opening Raw Material (Wheat)", statement.cogs.openingRawMaterial);
      push("  Add: Net Wheat Purchases", statement.cogs.netPurchases);
      push("  Add: Inward Freight & Direct Purchase Costs", statement.cogs.inwardFreight + statement.cogs.directPurchaseCosts);
      push("  Less: Closing Raw Material", -statement.cogs.closingRawMaterial);
      push("  Raw Material Consumed", statement.cogs.rawMaterialConsumed);
      push("  Add: Direct Production Costs", statement.cogs.directProductionCosts);
      push("  Opening Finished Goods", statement.cogs.openingFinishedGoods);
      push("  Less: Closing Finished Goods", -statement.cogs.closingFinishedGoods);
      push("COST OF GOODS SOLD (COGS)", -statement.cogs.cogs, true);
      push("GROSS PROFIT", statement.grossProfit, true);
      push("  Factory Overhead", -statement.operatingExpenses.factoryOverhead);
      push("  Administrative Expenses (incl. Staff Salaries)", -statement.operatingExpenses.admin);
      push("  Selling & Distribution", -statement.operatingExpenses.selling);
      push("  Depreciation", -statement.operatingExpenses.depreciation);
      push("TOTAL OPERATING EXPENSES", -statement.operatingExpenses.total, true);
      push("OPERATING PROFIT (EBIT)", statement.operatingProfit, true);
      if (statement.other.totalIncome) push("Add: Other / Non-Operating Income", statement.other.totalIncome);
      if (statement.other.financeCosts) push("Less: Finance & Bank Costs", -statement.other.financeCosts);
      if (statement.other.nonOperatingExpense) push("Less: Non-Operating Expenses", -statement.other.nonOperatingExpense);
      push("PROFIT BEFORE TAX (PBT)", statement.profitBeforeTax, true);
      push("Less: Tax", -statement.tax);
      push("NET PROFIT (AFTER TAX)", statement.netProfit, true);
      if (appropriation.investorDistributionsPaisa > 0) {
        push("Less: Investor Profit Distributions", -appropriation.investorDistributionsPaisa);
        push("RETAINED PROFIT (OWNER SHARE)", appropriation.retainedProfitPaisa, true);
      }

      if (statement.productProfitability.length > 0) {
        const pws = wb.addWorksheet("Product Profitability");
        pws.columns = [
          { header: "Product", key: "name", width: 26 },
          { header: "Type", key: "type", width: 16 },
          { header: "Sold (kg)", key: "kg", width: 14 },
          { header: "Revenue (BDT)", key: "rev", width: 16 },
          { header: "COGS (BDT)", key: "cogs", width: 16 },
          { header: "Gross Profit (BDT)", key: "gp", width: 18 },
          { header: "Margin %", key: "margin", width: 12 },
        ];
        for (const p of statement.productProfitability) {
          pws.addRow({
            name: p.name,
            type: p.type,
            kg: Number(p.qtyKg.toFixed(2)),
            rev: Math.round(p.revenue) / 100,
            cogs: Math.round(p.cogs) / 100,
            gp: Math.round(p.grossProfit) / 100,
            margin: p.marginPct,
          });
        }
      }
    } else if (kind === "sales") {
      ws.columns = [
        { header: "Invoice", key: "inv", width: 20 },
        { header: "Date", key: "date", width: 12 },
        { header: "Customer", key: "cust", width: 24 },
        { header: "Total (BDT)", key: "total", width: 16 },
        { header: "Paid (BDT)", key: "paid", width: 16 },
        { header: "Due (BDT)", key: "due", width: 16 },
      ];
      const rows = await query<any>(
        `SELECT s."invoiceNo", s."invoiceDate", s."totalPaisa", s."paidPaisa", s."duePaisa", c."name" AS "customerName"
         FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId"
         WHERE s."organizationId" = $1 AND s."status" = 'FINAL' ORDER BY s."invoiceDate" DESC`,
        [orgId]
      );
      for (const r of rows) ws.addRow({ inv: r.invoiceNo, date: String(r.invoiceDate).slice(0, 10), cust: r.customerName, total: Number(r.totalPaisa) / 100, paid: Number(r.paidPaisa) / 100, due: Number(r.duePaisa) / 100 });
    } else {
      ws.columns = [{ header: "Date", key: "date", width: 12 }, { header: "Supplier", key: "sup", width: 24 }, { header: "Total (BDT)", key: "total", width: 16 }, { header: "Due (BDT)", key: "due", width: 16 }];
      const rows = await query<any>(
        `SELECT p."purchaseDate", p."totalPaisa", p."duePaisa", s."name" AS "supplierName"
         FROM "Purchase" p JOIN "Party" s ON s."id" = p."supplierId"
         WHERE p."organizationId" = $1 AND p."status" = 'FINAL' ORDER BY p."purchaseDate" DESC`,
        [orgId]
      );
      for (const r of rows) ws.addRow({ date: String(r.purchaseDate).slice(0, 10), sup: r.supplierName, total: Number(r.totalPaisa) / 100, due: Number(r.duePaisa) / 100 });
    }

    await audit({ orgId, actorId: req.authUser.id, action: "EXPORT_GENERATE", entityType: "EXPORT", entityId: kind });
    const buf = await wb.xlsx.writeBuffer();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename=millbooks-${kind}.xlsx`);
    return res.send(Buffer.from(buf));
  })
);

reportsRouter.get(
  "/sheets/sync",
  requirePermission(canSyncSheets, "Owner only"),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const pricing = await getPricingOverview(orgId);
    return res.json(serialize({ sheetUrl: env.GOOGLE_SHEET_URL ?? "", pricingProducts: pricing.products.length }));
  })
);
