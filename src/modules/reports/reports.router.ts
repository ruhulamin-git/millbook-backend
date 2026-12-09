import { Router } from "express";
import ExcelJS from "exceljs";
import { query } from "../../lib/db";
import { checkInvoiceIntegrity } from "../../domain/invoice";
import { canSyncSheets, canViewFinancials } from "../../domain/permissions";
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
    const report = await buildPnlReport(
      req.authUser.orgId,
      {
        preset: (q.preset as PeriodPreset) ?? "this_month",
        opts: { date: q.date, month: q.month ? Number(q.month) : undefined, year: q.year ? Number(q.year) : undefined, from: q.from, to: q.to },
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
    const breakdown = await buildMonthlyBreakdown(req.authUser.orgId, new Date(Date.UTC(year, 0, 1)), new Date(Date.UTC(year, 11, 31, 23, 59, 59)));
    return res.json({
      year,
      months: breakdown.map((m) => ({
        label: m.label,
        netSales: m.statement.revenue.netSales,
        cogs: m.statement.cogs.cogs,
        opex: m.statement.operatingExpenses.total,
        netProfit: m.statement.netProfit,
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
    const [openSales, yearSales] = await Promise.all([
      query<{ id: string; invoiceNo: string; invoiceDate: string; duePaisa: number; customerId: string; customerName: string }>(
        `SELECT s."id", s."invoiceNo", s."invoiceDate", s."duePaisa", c."id" AS "customerId", c."name" AS "customerName"
         FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId"
         WHERE s."organizationId" = $1 AND s."status" = 'FINAL' AND s."duePaisa" > 0
         ORDER BY s."invoiceDate" ASC`,
        [orgId]
      ),
      query<{ invoiceNo: string; status: string }>(
        `SELECT "invoiceNo","status" FROM "Sale" WHERE "organizationId" = $1 AND "invoiceDate" >= $2::date AND "invoiceDate" <= $3::date`,
        [orgId, `${year}-01-01`, `${year}-12-31`]
      ),
    ]);
    const now = Date.now();
    const bucketMap = new Map<string, { label: string; amountPaisa: number; count: number }>([
      ["0-30", { label: "0–30 Days", amountPaisa: 0, count: 0 }],
      ["31-60", { label: "31–60 Days", amountPaisa: 0, count: 0 }],
      ["60+", { label: "60+ Days Overdue", amountPaisa: 0, count: 0 }],
    ]);

    const items = openSales.map((s) => {
      const days = Math.floor((now - new Date(s.invoiceDate).getTime()) / 86400000);
      const bucket = days <= 30 ? "0-30" : days <= 60 ? "31-60" : "60+";
      const b = bucketMap.get(bucket)!;
      b.amountPaisa += Number(s.duePaisa);
      b.count += 1;
      return { saleId: s.id, invoiceNo: s.invoiceNo, customerId: s.customerId, customer: s.customerName, duePaisa: Number(s.duePaisa), days, bucket };
    });

    const integrity = checkInvoiceIntegrity(year, yearSales.map((s) => ({ invoiceNo: s.invoiceNo, voided: s.status === "VOID" })));

    return res.json({
      year,
      ageing: {
        buckets: [...bucketMap.values()],
        totalReceivablePaisa: items.reduce((a, x) => a + x.duePaisa, 0),
        items,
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
    const [parties, sales, products, batches] = await Promise.all([
      query<any>(`SELECT "id","code","slug","name","type","phone","shopName" FROM "Party" WHERE "organizationId" = $1 AND ("name" ILIKE $2 OR "phone" ILIKE $2 OR "code" ILIKE $2) LIMIT 6`, [orgId, like]),
      query<any>(`SELECT s."id", s."invoiceNo", c."name" AS "customerName" FROM "Sale" s JOIN "Party" c ON c."id" = s."customerId" WHERE s."organizationId" = $1 AND (s."invoiceNo" ILIKE $2 OR c."name" ILIKE $2) LIMIT 6`, [orgId, like]),
      query<any>(`SELECT "id","code","nameEn" FROM "Product" WHERE "organizationId" = $1 AND ("nameEn" ILIKE $2 OR "code" ILIKE $2) LIMIT 6`, [orgId, like]),
      query<any>(`SELECT "id","batchNo","extractionPct" FROM "ProductionBatch" WHERE "organizationId" = $1 AND "batchNo" ILIKE $2 LIMIT 4`, [orgId, like]),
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
        ...batches.map((b) => ({ type: "PRODUCTION", id: b.id, title: b.batchNo, subtitle: `${Number(b.extractionPct)}% yield`, href: `/production` })),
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
    const wb = new ExcelJS.Workbook();
    wb.creator = "MillBooks";
    const ws = wb.addWorksheet(kind === "pnl" ? "Profit and Loss" : kind);

    if (kind === "pnl") {
      const { statement, period } = await buildPnlReport(orgId, { preset: (q.preset as PeriodPreset) ?? "this_month", opts: { from: q.from, to: q.to } }, false);
      ws.columns = [{ header: "MillBooks — Profit & Loss", key: "k", width: 40 }, { header: "BDT", key: "v", width: 18 }];
      ws.addRow({ k: "Period", v: period.label });
      const push = (label: string, paisa: number, bold = false) => {
        const r = ws.addRow({ k: label, v: Math.round(paisa) / 100 });
        if (bold) r.font = { bold: true };
      };
      push("NET SALES", statement.revenue.netSales, true);
      push("TOTAL COGS", statement.cogs.cogs, true);
      push("GROSS PROFIT", statement.grossProfit, true);
      push("OPERATING EXPENSES", statement.operatingExpenses.total, true);
      push("OPERATING PROFIT", statement.operatingProfit, true);
      push("TAX", -statement.tax);
      push("NET PROFIT", statement.netProfit, true);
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
