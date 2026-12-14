import "regenerator-runtime/runtime";
import fs from "fs";
import path from "path";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

const HAS_NON_LATIN = /[^\x00-\xFF]/;

let cachedBengaliFontBytes: Uint8Array | null | undefined;
function getBengaliFontBytes(): Uint8Array | null {
  if (cachedBengaliFontBytes !== undefined) return cachedBengaliFontBytes;
  const candidates = [
    path.resolve(__dirname, "../../assets/fonts/NotoSansBengali-Regular.ttf"),
    path.resolve(process.cwd(), "assets/fonts/NotoSansBengali-Regular.ttf"),
    "/usr/share/fonts/truetype/noto/NotoSansBengali-Regular.ttf",
  ];
  for (const fp of candidates) {
    try {
      if (fs.existsSync(fp)) {
        cachedBengaliFontBytes = fs.readFileSync(fp);
        return cachedBengaliFontBytes;
      }
    } catch {
      // try next path
    }
  }
  cachedBengaliFontBytes = null;
  return null;
}

/**
 * Normalize currency symbols & punctuation. Keeps Bengali Unicode intact when a Unicode font is available;
 * otherwise falls back safely to Latin-1 so pdf-lib never throws WinAnsi encoding errors.
 */
function pdfSafe(input: unknown, allowUnicode = false): string {
  const s = String(input ?? "")
    .replace(/৳/g, "BDT ")
    .replace(/[—–−]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/·/g, "|")
    .replace(/\s+/g, " ")
    .trim();
  return allowUnicode ? s : s.replace(/[^\x20-\x7E\xA0-\xFF]/g, "");
}

function groupSouthAsianNumber(val: number, decimals = 2): string {
  const factor = Math.pow(10, Math.max(0, decimals));
  const scaled = Math.round(Math.abs(val) * factor);
  const sign = val < 0 && scaled > 0 ? "-" : "";
  const intPart = Math.floor(scaled / factor);
  const decPart = scaled % factor;
  const s = intPart.toString();
  let grouped: string;
  if (s.length <= 3) grouped = s;
  else {
    const last3 = s.slice(-3);
    let rest = s.slice(0, -3);
    const parts: string[] = [];
    while (rest.length > 2) {
      parts.unshift(rest.slice(-2));
      rest = rest.slice(0, -2);
    }
    if (rest) parts.unshift(rest);
    grouped = parts.join(",") + "," + last3;
  }
  return decimals > 0 ? `${sign}${grouped}.${decPart.toString().padStart(decimals, "0")}` : `${sign}${grouped}`;
}

function fmtMoney(paisa: number, decimals = 2): string {
  return `BDT ${groupSouthAsianNumber(Number(paisa || 0) / 100, decimals)}`;
}

// Pure monochrome grayscale palette — zero color, ultra-light hairlines
const BLACK = rgb(0, 0, 0);
const DARK = rgb(0.18, 0.18, 0.18);
const MUTED = rgb(0.45, 0.45, 0.45);
const BORDER = rgb(0.82, 0.82, 0.82);

const BENGALI_RUN = /([\u0980-\u09FF]+|[^\u0980-\u09FF]+)/g;
const IS_BENGALI = /[\u0980-\u09FF]/;

function splitScriptRuns(raw: string, font: PDFFont, bnFont?: PDFFont | null): Array<{ text: string; font: PDFFont }> {
  if (!bnFont || !IS_BENGALI.test(raw)) {
    const clean = raw.replace(/[^\x20-\x7E\xA0-\xFF]/g, "");
    return clean ? [{ text: clean, font }] : [];
  }
  const parts = raw.match(BENGALI_RUN) ?? [];
  const runs: Array<{ text: string; font: PDFFont }> = [];
  for (const part of parts) {
    if (IS_BENGALI.test(part)) {
      runs.push({ text: part, font: bnFont });
    } else {
      const latin = part.replace(/[^\x20-\x7E\xA0-\xFF]/g, "");
      if (latin) runs.push({ text: latin, font });
    }
  }
  return runs;
}

function measureRunsWidth(runs: Array<{ text: string; font: PDFFont }>, size: number): number {
  let w = 0;
  for (const r of runs) w += r.font.widthOfTextAtSize(r.text, size);
  return w;
}

function clipRuns(raw: string, maxWidth: number, size: number, font: PDFFont, bnFont?: PDFFont | null): Array<{ text: string; font: PDFFont }> {
  let s = raw;
  let runs = splitScriptRuns(s, font, bnFont);
  while (s.length > 1 && measureRunsWidth(runs, size) > maxWidth) {
    s = s.slice(0, -1);
    runs = splitScriptRuns(s, font, bnFont);
  }
  return runs;
}

function drawRuns(page: PDFPage, runs: Array<{ text: string; font: PDFFont }>, startX: number, y: number, size: number, color = DARK) {
  let x = startX;
  for (const r of runs) {
    page.drawText(r.text, { x, y, size, font: r.font, color });
    x += r.font.widthOfTextAtSize(r.text, size);
  }
}

function drawRight(
  page: PDFPage,
  text: string,
  rightX: number,
  y: number,
  size: number,
  font: PDFFont,
  color = DARK,
  maxWidth?: number,
  bnFont?: PDFFont | null
) {
  const raw = pdfSafe(text, Boolean(bnFont));
  const runs = maxWidth && maxWidth > 0 ? clipRuns(raw, maxWidth, size, font, bnFont) : splitScriptRuns(raw, font, bnFont);
  const w = measureRunsWidth(runs, size);
  drawRuns(page, runs, rightX - w, y, size, color);
}

function drawClipped(
  page: PDFPage,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  size: number,
  font: PDFFont,
  color = DARK,
  bnFont?: PDFFont | null
) {
  const raw = pdfSafe(text, Boolean(bnFont));
  const runs = clipRuns(raw, maxWidth, size, font, bnFont);
  drawRuns(page, runs, x, y, size, color);
}

export interface InvoicePdfInput {
  org: { name: string; address?: string | null; phone?: string | null };
  sale: {
    invoiceNo: string;
    invoiceDate: string;
    status: string;
    subtotalPaisa: number;
    discountPaisa: number;
    totalPaisa: number;
    paidPaisa: number;
    duePaisa: number;
    returnedPaisa?: number;
    paymentMethod?: string | null;
    accountName?: string | null;
    voidReason?: string | null;
    notes?: string | null;
    customerName: string;
    customerPhone?: string | null;
    customerAddress?: string | null;
  };
  items: Array<{
    nameEn: string;
    code?: string | null;
    qty: number;
    unitCode: string;
    baseKg: number;
    ratePerKgPaisa: number;
    lineTotalPaisa: number;
  }>;
}

export async function generateSalesInvoicePdf(input: InvoicePdfInput): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  let page = pdf.addPage([595.28, 841.89]); // A4 portrait
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const bnBytes = getBengaliFontBytes();
  const bnFont = bnBytes ? await pdf.embedFont(bnBytes, { subset: true }).catch(() => null) : null;

  const margin = 42;
  const pageW = 595.28;
  const rightX = pageW - margin;
  const contentW = rightX - margin;

  // Simple Monochrome Header
  let y = 795;
  drawClipped(page, input.org.name || "MillBooks Flour Mill", margin, y, 310, 16, bold, BLACK, bnFont);
  drawRight(page, "SALES INVOICE", rightX, y + 1, 13, bold, BLACK);

  y -= 15;
  if (input.org.address) {
    drawClipped(page, input.org.address, margin, y, 310, 9, font, MUTED, bnFont);
  }
  drawRight(page, `Invoice #: ${input.sale.invoiceNo}`, rightX, y, 10, bold, BLACK);

  y -= 13;
  if (input.org.phone) {
    drawClipped(page, `Phone: ${input.org.phone}`, margin, y, 310, 9, font, MUTED, bnFont);
  }
  drawRight(page, `Date: ${String(input.sale.invoiceDate).slice(0, 10)}`, rightX, y, 9, font, MUTED);

  y -= 13;
  drawRight(page, `Status: ${input.sale.status}`, rightX, y, 9, bold, DARK);

  y -= 12;
  page.drawLine({ start: { x: margin, y }, end: { x: rightX, y }, thickness: 0.4, color: BORDER });

  // VOID Banner if invoice is cancelled
  if (input.sale.status === "VOID") {
    y -= 14;
    const voidBoxH = input.sale.voidReason ? 36 : 24;
    page.drawRectangle({
      x: margin,
      y: y - voidBoxH + 10,
      width: contentW,
      height: voidBoxH,
      borderColor: BLACK,
      borderWidth: 0.6,
    });
    page.drawText("VOIDED / CANCELLED INVOICE - ALL STOCK & PAYMENTS REVERSED", {
      x: margin + 10,
      y: y - 4,
      size: 9,
      font: bold,
      color: BLACK,
    });
    if (input.sale.voidReason) {
      drawClipped(page, `Void Reason: ${input.sale.voidReason}`, margin + 10, y - 18, contentW - 20, 8.5, font, DARK, bnFont);
    }
    y -= voidBoxH;
  }

  // Bill To (simple bordered box, pure white background)
  y -= 16;
  page.drawRectangle({
    x: margin,
    y: y - 44,
    width: contentW,
    height: 52,
    borderColor: BORDER,
    borderWidth: 0.4,
  });
  page.drawText("BILL TO", { x: margin + 10, y: y - 4, size: 8, font: bold, color: MUTED });
  drawClipped(page, input.sale.customerName, margin + 10, y - 19, 340, 11, bold, BLACK, bnFont);
  const custMeta = [
    input.sale.customerPhone ? `Phone: ${input.sale.customerPhone}` : "",
    input.sale.customerAddress || "",
  ]
    .filter(Boolean)
    .join("  |  ");
  if (custMeta) {
    drawClipped(page, custMeta, margin + 10, y - 34, contentW - 20, 9, font, MUTED, bnFont);
  }

  // Items Table (generous widths + clipped cells — zero overlap)
  const colProduct = margin + 8;
  const colQtyRight = margin + 245;
  const colWeightRight = margin + 318;
  const colRateRight = margin + 410;
  const colAmountRight = rightX - 4;

  const drawTableHeader = (p: PDFPage, headerY: number) => {
    p.drawText("#", { x: margin + 4, y: headerY + 2, size: 8.5, font: bold, color: BLACK });
    p.drawText("Product", { x: colProduct + 16, y: headerY + 2, size: 8.5, font: bold, color: BLACK });
    drawRight(p, "Qty", colQtyRight, headerY + 2, 8.5, bold, BLACK, 60);
    drawRight(p, "Weight (kg)", colWeightRight, headerY + 2, 8.5, bold, BLACK, 66);
    drawRight(p, "Rate / kg", colRateRight, headerY + 2, 8.5, bold, BLACK, 84);
    drawRight(p, "Amount", colAmountRight, headerY + 2, 8.5, bold, BLACK, 95);
    p.drawLine({ start: { x: margin, y: headerY - 5 }, end: { x: rightX, y: headerY - 5 }, thickness: 0.45, color: BORDER });
  };

  y -= 66;
  drawTableHeader(page, y);
  y -= 20;

  for (let i = 0; i < input.items.length; i++) {
    if (y < 140) {
      page = pdf.addPage([595.28, 841.89]);
      y = 780;
      drawTableHeader(page, y);
      y -= 20;
    }
    const it = input.items[i];
    page.drawText(String(i + 1), { x: margin + 4, y: y + 1, size: 8.5, font, color: MUTED });
    const label = it.code ? `${it.nameEn} (${it.code})` : it.nameEn;
    drawClipped(page, label, colProduct + 16, y + 1, 155, 8.5, font, BLACK, bnFont);
    drawRight(page, `${Number(it.qty)} ${it.unitCode}`, colQtyRight, y + 1, 8.5, font, DARK, 60);
    drawRight(page, `${Number(it.baseKg).toFixed(2)}`, colWeightRight, y + 1, 8.5, font, MUTED, 66);
    drawRight(page, fmtMoney(it.ratePerKgPaisa, 2), colRateRight, y + 1, 8.5, font, DARK, 84);
    drawRight(page, fmtMoney(it.lineTotalPaisa, 2), colAmountRight, y + 1, 8.5, bold, BLACK, 95);

    if (i < input.items.length - 1) {
      page.drawLine({
        start: { x: margin, y: y - 6 },
        end: { x: rightX, y: y - 6 },
        thickness: 0.35,
        color: BORDER,
      });
    }
    y -= 20;
  }

  if (y < 255) {
    page = pdf.addPage([595.28, 841.89]);
    y = 780;
  }

  // Totals Summary (right aligned, light hairline rules)
  y -= 14;
  const sumW = 225;
  const sumX = rightX - sumW;

  const drawSumRow = (label: string, val: string, opts?: { bold?: boolean; topRule?: boolean }) => {
    if (opts?.topRule) {
      page.drawLine({ start: { x: sumX, y: y + 14 }, end: { x: rightX, y: y + 14 }, thickness: 0.45, color: BORDER });
    }
    page.drawText(pdfSafe(label), {
      x: sumX,
      y: y + 1,
      size: opts?.bold ? 9.5 : 9,
      font: opts?.bold ? bold : font,
      color: opts?.bold ? BLACK : MUTED,
    });
    drawRight(page, val, rightX, y + 1, opts?.bold ? 9.5 : 9, opts?.bold ? bold : font, BLACK, 125);
    y -= 18;
  };

  drawSumRow("Subtotal", fmtMoney(input.sale.subtotalPaisa));
  if (Number(input.sale.discountPaisa) > 0) {
    drawSumRow("Discount", `- ${fmtMoney(input.sale.discountPaisa)}`);
  }
  drawSumRow("Net Total", fmtMoney(input.sale.totalPaisa), { bold: true, topRule: true });
  if (Number(input.sale.returnedPaisa ?? 0) > 0) {
    drawSumRow("Less: Sales Returns", `- ${fmtMoney(Number(input.sale.returnedPaisa))}`);
  }
  drawSumRow("Paid", fmtMoney(input.sale.paidPaisa));
  drawSumRow("Balance Due", fmtMoney(input.sale.duePaisa), { bold: true, topRule: true });

  const payMeta = [
    input.sale.paymentMethod ? `Method: ${input.sale.paymentMethod}` : "",
    input.sale.accountName ? `Account: ${input.sale.accountName}` : "",
  ]
    .filter(Boolean)
    .join("  |  ");
  if (payMeta && input.sale.status !== "VOID") {
    y -= 6;
    drawClipped(page, payMeta, margin, y, contentW, 8.5, font, MUTED);
    y -= 6;
  }

  if (input.sale.notes) {
    y -= 8;
    page.drawText("Notes:", { x: margin, y, size: 9, font: bold, color: BLACK });
    drawClipped(page, input.sale.notes, margin + 36, y, contentW - 36, 9, font, MUTED, bnFont);
  }

  // Signature & Footer
  const sigY = 82;
  page.drawLine({ start: { x: margin, y: sigY }, end: { x: margin + 150, y: sigY }, thickness: 0.5, color: MUTED });
  page.drawText("Customer Signature", { x: margin + 28, y: sigY - 13, size: 8.5, font, color: MUTED });

  page.drawLine({ start: { x: rightX - 150, y: sigY }, end: { x: rightX, y: sigY }, thickness: 0.5, color: MUTED });
  page.drawText("Authorized Signature", { x: rightX - 120, y: sigY - 13, size: 8.5, font, color: MUTED });

  page.drawLine({ start: { x: margin, y: 46 }, end: { x: rightX, y: 46 }, thickness: 0.35, color: BORDER });
  page.drawText(
    pdfSafe(`Generated by MillBooks ERP  |  ${input.org.name || "MillBooks"}`),
    { x: margin, y: 32, size: 8, font, color: MUTED }
  );

  return Buffer.from(await pdf.save());
}

export interface PaymentReceiptPdfInput {
  org: { name: string; address?: string | null; phone?: string | null };
  payment: {
    id: string;
    payDate: string;
    direction: string;
    amountPaisa: number;
    remainingBalancePaisa?: number;
    method: string;
    reference?: string | null;
    notes?: string | null;
    accountName?: string | null;
    partyName: string;
    partyPhone?: string | null;
    partyAddress?: string | null;
    partyCode?: string | null;
    allocations?: Array<{ docNo: string; amountPaisa: number }>;
  };
}

export async function generatePaymentReceiptPdf(input: PaymentReceiptPdfInput): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  let page = pdf.addPage([595.28, 841.89]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const bnBytes = getBengaliFontBytes();
  const bnFont = bnBytes ? await pdf.embedFont(bnBytes, { subset: true }).catch(() => null) : null;

  const margin = 48;
  const pageW = 595.28;
  const rightX = pageW - margin;
  const contentW = rightX - margin;
  const isReceipt = input.payment.direction === "RECEIPT";
  const docTitle = isReceipt ? "MONEY RECEIPT" : "PAYMENT VOUCHER";
  const voucherNo = `VCH-${input.payment.id.slice(0, 8).toUpperCase()}`;

  // Simple Monochrome Header
  let y = 795;
  drawClipped(page, input.org.name || "MillBooks Flour Mill", margin, y, 300, 16, bold, BLACK, bnFont);
  drawRight(page, docTitle, rightX, y + 1, 13, bold, BLACK);

  y -= 15;
  if (input.org.address) {
    drawClipped(page, input.org.address, margin, y, 300, 9, font, MUTED, bnFont);
  }
  drawRight(page, `Voucher #: ${voucherNo}`, rightX, y, 10, bold, BLACK);

  y -= 13;
  if (input.org.phone) {
    drawClipped(page, `Phone: ${input.org.phone}`, margin, y, 300, 9, font, MUTED, bnFont);
  }
  drawRight(page, `Date: ${String(input.payment.payDate).slice(0, 10)}`, rightX, y, 9, font, MUTED);

  y -= 14;
  page.drawLine({ start: { x: margin, y }, end: { x: rightX, y }, thickness: 0.4, color: BORDER });

  // Details Table (pure white background, light hairlines)
  y -= 20;
  const rows: Array<[string, string]> = [
    [isReceipt ? "Received From" : "Paid To", input.payment.partyCode ? `${input.payment.partyName} (${input.payment.partyCode})` : input.payment.partyName],
    ...(input.payment.partyPhone ? [["Party Phone", input.payment.partyPhone] as [string, string]] : []),
    ...(input.payment.partyAddress ? [["Party Address", input.payment.partyAddress] as [string, string]] : []),
    ["Payment Method", input.payment.method || "Cash"],
    ...(input.payment.accountName ? [["Account", input.payment.accountName] as [string, string]] : []),
    ...(input.payment.reference ? [["Reference", input.payment.reference] as [string, string]] : []),
    ...(input.payment.notes ? [["Notes", input.payment.notes] as [string, string]] : []),
  ];

  for (let i = 0; i < rows.length; i++) {
    const [label, val] = rows[i];
    page.drawText(pdfSafe(label), { x: margin + 6, y: y + 1, size: 9, font, color: MUTED });
    drawRight(page, val, rightX - 6, y + 1, 9, bold, BLACK, contentW * 0.6, bnFont);
    if (i < rows.length - 1) {
      page.drawLine({ start: { x: margin, y: y - 7 }, end: { x: rightX, y: y - 7 }, thickness: 0.35, color: BORDER });
    }
    y -= 22;
  }

  // Plain Bordered Amount Box (zero fill, light hairline border)
  y -= 14;
  page.drawRectangle({
    x: margin,
    y: y - 14,
    width: contentW,
    height: 38,
    borderColor: BORDER,
    borderWidth: 0.5,
  });
  page.drawText(isReceipt ? "TOTAL AMOUNT RECEIVED" : "TOTAL AMOUNT PAID", {
    x: margin + 12,
    y: y + 1,
    size: 9.5,
    font: bold,
    color: BLACK,
  });
  drawRight(page, fmtMoney(input.payment.amountPaisa, 2), rightX - 12, y - 1, 13.5, bold, BLACK, 165);

  if (typeof input.payment.remainingBalancePaisa === "number") {
    const rem = Math.max(0, Number(input.payment.remainingBalancePaisa));
    const balLabel = isReceipt ? "Current Remaining Receivable (Due)" : "Current Remaining Payable (Due)";
    const balValue = rem > 0 ? fmtMoney(rem, 2) : "BDT 0.00 (Settled)";
    y -= 32;
    page.drawText(balLabel, { x: margin + 6, y, size: 9, font, color: MUTED });
    drawRight(page, balValue, rightX - 6, y, 9.5, bold, BLACK, 190);
    page.drawLine({ start: { x: margin, y: y - 8 }, end: { x: rightX, y: y - 8 }, thickness: 0.35, color: BORDER });
  }

  if (input.payment.allocations && input.payment.allocations.length > 0) {
    y -= 38;
    page.drawText(isReceipt ? "APPLIED TO INVOICES" : "APPLIED TO PURCHASES", {
      x: margin,
      y,
      size: 8.5,
      font: bold,
      color: BLACK,
    });
    y -= 16;
    for (let i = 0; i < input.payment.allocations.length; i++) {
      if (y < 145) {
        page = pdf.addPage([595.28, 841.89]);
        y = 780;
      }
      const al = input.payment.allocations[i];
      drawClipped(page, al.docNo, margin + 6, y, contentW - 160, 8.5, font, DARK, bnFont);
      drawRight(page, fmtMoney(al.amountPaisa, 2), rightX - 6, y, 8.5, bold, BLACK, 140);
      if (i < input.payment.allocations.length - 1) {
        page.drawLine({ start: { x: margin, y: y - 6 }, end: { x: rightX, y: y - 6 }, thickness: 0.35, color: BORDER });
      }
      y -= 18;
    }
  }

  if (y < 130) {
    page = pdf.addPage([595.28, 841.89]);
    y = 780;
  }

  // Signatures
  const sigY = Math.max(100, y - 96);
  page.drawLine({ start: { x: margin, y: sigY }, end: { x: margin + 150, y: sigY }, thickness: 0.5, color: MUTED });
  page.drawText(isReceipt ? "Payer Signature" : "Receiver Signature", {
    x: margin + 32,
    y: sigY - 13,
    size: 8.5,
    font,
    color: MUTED,
  });

  page.drawLine({ start: { x: rightX - 150, y: sigY }, end: { x: rightX, y: sigY }, thickness: 0.5, color: MUTED });
  page.drawText("Authorized Signature", { x: rightX - 120, y: sigY - 13, size: 8.5, font, color: MUTED });

  page.drawLine({ start: { x: margin, y: 46 }, end: { x: rightX, y: 46 }, thickness: 0.35, color: BORDER });
  page.drawText(
    pdfSafe(`Generated by MillBooks ERP  |  ${input.org.name || "MillBooks"}`),
    { x: margin, y: 32, size: 8, font, color: MUTED }
  );

  return Buffer.from(await pdf.save());
}
