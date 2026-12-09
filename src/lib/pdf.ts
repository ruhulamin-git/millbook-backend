import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

/**
 * Standard Helvetica only supports WinAnsi (Latin-1).
 * Replace common Unicode symbols (like ৳ or em-dash) and strip unsupported glyphs
 * so PDF generation never throws a WinAnsi encoding error.
 */
function pdfSafe(input: unknown): string {
  const s = String(input ?? "")
    .replace(/৳/g, "BDT ")
    .replace(/[—–]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/·/g, "|")
    .replace(/\s+/g, " ")
    .trim();
  // Keep printable ASCII + Latin-1 range supported by WinAnsi
  return s.replace(/[^\x20-\x7E\xA0-\xFF]/g, "");
}

function fmtMoney(paisa: number, decimals = 2): string {
  const val = Number(paisa || 0) / 100;
  return `BDT ${val.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

const TEAL = rgb(15 / 255, 149 / 255, 141 / 255); // #0F958D
const DARK = rgb(16 / 255, 24 / 255, 40 / 255); // #101828
const MUTED = rgb(102 / 255, 112 / 255, 133 / 255); // #667085
const BORDER = rgb(223 / 255, 228 / 255, 236 / 255); // #DFE4EC
const LIGHT_BG = rgb(246 / 255, 247 / 255, 249 / 255); // #F6F7F9
const TEAL_TINT = rgb(238 / 255, 251 / 255, 249 / 255); // #EEFBF9
const ROSE = rgb(217 / 255, 45 / 255, 32 / 255); // #D92D20
const WHITE = rgb(1, 1, 1);

function drawRight(
  page: PDFPage,
  text: string,
  rightX: number,
  y: number,
  size: number,
  font: PDFFont,
  color = DARK
) {
  const safe = pdfSafe(text);
  const w = font.widthOfTextAtSize(safe, size);
  page.drawText(safe, { x: rightX - w, y, size, font, color });
}

function drawClipped(
  page: PDFPage,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  size: number,
  font: PDFFont,
  color = DARK
) {
  let safe = pdfSafe(text);
  while (safe.length > 1 && font.widthOfTextAtSize(safe, size) > maxWidth) {
    safe = safe.slice(0, -1);
  }
  page.drawText(safe, { x, y, size, font, color });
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
    paymentMethod?: string | null;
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
  const page = pdf.addPage([595.28, 841.89]); // A4 portrait
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const margin = 42;
  const pageW = 595.28;
  const rightX = pageW - margin;
  const contentW = rightX - margin;

  // Top brand accent strip
  page.drawRectangle({ x: 0, y: 835, width: pageW, height: 7, color: TEAL });

  // Organization Header (left) & Document Badge (right)
  let y = 798;
  page.drawText(pdfSafe(input.org.name || "MillBooks Flour Mill"), {
    x: margin,
    y,
    size: 18,
    font: bold,
    color: DARK,
  });
  drawRight(page, "SALES INVOICE", rightX, y + 2, 14, bold, TEAL);

  y -= 16;
  if (input.org.address) {
    drawClipped(page, input.org.address, margin, y, 310, 9.5, font, MUTED);
  }
  drawRight(page, `Invoice #: ${input.sale.invoiceNo}`, rightX, y, 10.5, bold, DARK);

  y -= 13;
  if (input.org.phone) {
    drawClipped(page, `Phone: ${input.org.phone}`, margin, y, 310, 9.5, font, MUTED);
  }
  drawRight(page, `Date: ${String(input.sale.invoiceDate).slice(0, 10)}`, rightX, y, 9.5, font, MUTED);

  y -= 13;
  drawRight(
    page,
    `Status: ${input.sale.status}`,
    rightX,
    y,
    9.5,
    bold,
    input.sale.status === "VOID" ? ROSE : TEAL
  );

  // Horizontal divider
  y -= 14;
  page.drawLine({ start: { x: margin, y }, end: { x: rightX, y }, thickness: 1, color: BORDER });

  // Bill To Box
  y -= 18;
  page.drawRectangle({ x: margin, y: y - 46, width: contentW, height: 54, color: LIGHT_BG, borderColor: BORDER, borderWidth: 0.75 });
  page.drawText("BILL TO", { x: margin + 12, y: y - 4, size: 8, font: bold, color: TEAL });
  drawClipped(page, input.sale.customerName, margin + 12, y - 19, 320, 11.5, bold, DARK);
  const custMeta = [input.sale.customerPhone ? `Phone: ${input.sale.customerPhone}` : "", input.sale.customerAddress || ""]
    .filter(Boolean)
    .join("  |  ");
  if (custMeta) {
    drawClipped(page, custMeta, margin + 12, y - 34, contentW - 24, 9, font, MUTED);
  }

  // Items Table Header
  y -= 70;
  const colProduct = margin + 8;
  const colQtyRight = margin + 275;
  const colWeightRight = margin + 350;
  const colRateRight = margin + 425;
  const colAmountRight = rightX - 8;

  page.drawRectangle({ x: margin, y: y - 6, width: contentW, height: 22, color: TEAL });
  page.drawText("#", { x: margin + 8, y: y + 1, size: 9, font: bold, color: WHITE });
  page.drawText("Product", { x: colProduct + 18, y: y + 1, size: 9, font: bold, color: WHITE });
  drawRight(page, "Qty", colQtyRight, y + 1, 9, bold, WHITE);
  drawRight(page, "Weight (kg)", colWeightRight, y + 1, 9, bold, WHITE);
  drawRight(page, "Rate / kg", colRateRight, y + 1, 9, bold, WHITE);
  drawRight(page, "Amount", colAmountRight, y + 1, 9, bold, WHITE);

  y -= 24;
  for (let i = 0; i < input.items.length; i++) {
    if (y < 210) break;
    const it = input.items[i];
    if (i % 2 === 1) {
      page.drawRectangle({ x: margin, y: y - 6, width: contentW, height: 21, color: LIGHT_BG });
    }
    page.drawText(String(i + 1), { x: margin + 8, y: y + 1, size: 9.5, font, color: MUTED });
    const label = it.code ? `${it.nameEn} (${it.code})` : it.nameEn;
    drawClipped(page, label, colProduct + 18, y + 1, 185, 9.5, bold, DARK);
    drawRight(page, `${Number(it.qty)} ${it.unitCode}`, colQtyRight, y + 1, 9.5, font, DARK);
    drawRight(page, `${Number(it.baseKg).toFixed(2)}`, colWeightRight, y + 1, 9.5, font, MUTED);
    drawRight(page, fmtMoney(it.ratePerKgPaisa, 2), colRateRight, y + 1, 9.5, font, DARK);
    drawRight(page, fmtMoney(it.lineTotalPaisa, 2), colAmountRight, y + 1, 9.5, bold, DARK);

    page.drawLine({
      start: { x: margin, y: y - 6 },
      end: { x: rightX, y: y - 6 },
      thickness: 0.5,
      color: BORDER,
    });
    y -= 21;
  }

  // Totals Summary Box (right aligned)
  y -= 14;
  const sumW = 225;
  const sumX = rightX - sumW;

  const drawSumRow = (label: string, val: string, opts?: { bold?: boolean; color?: ReturnType<typeof rgb>; bg?: ReturnType<typeof rgb> }) => {
    if (opts?.bg) {
      page.drawRectangle({ x: sumX - 6, y: y - 5, width: sumW + 6, height: 20, color: opts.bg });
    }
    page.drawText(pdfSafe(label), {
      x: sumX,
      y: y + 1,
      size: opts?.bold ? 10.5 : 9.5,
      font: opts?.bold ? bold : font,
      color: opts?.color ?? MUTED,
    });
    drawRight(page, val, rightX - 6, y + 1, opts?.bold ? 10.5 : 9.5, opts?.bold ? bold : font, opts?.color ?? DARK);
    y -= 20;
  };

  drawSumRow("Subtotal", fmtMoney(input.sale.subtotalPaisa));
  if (Number(input.sale.discountPaisa) > 0) {
    drawSumRow("Discount", `- ${fmtMoney(input.sale.discountPaisa)}`);
  }
  drawSumRow("Net Total", fmtMoney(input.sale.totalPaisa), { bold: true, color: DARK, bg: LIGHT_BG });
  drawSumRow("Paid", fmtMoney(input.sale.paidPaisa), { bold: true, color: TEAL });
  drawSumRow("Balance Due", fmtMoney(input.sale.duePaisa), {
    bold: true,
    color: Number(input.sale.duePaisa) > 0 ? ROSE : DARK,
    bg: TEAL_TINT,
  });

  if (input.sale.notes) {
    y -= 10;
    page.drawText("Notes:", { x: margin, y, size: 9, font: bold, color: DARK });
    drawClipped(page, input.sale.notes, margin + 36, y, contentW - 36, 9, font, MUTED);
  }

  // Signature Footer
  const sigY = 82;
  page.drawLine({ start: { x: margin, y: sigY }, end: { x: margin + 150, y: sigY }, thickness: 0.75, color: MUTED });
  page.drawText("Customer Signature", { x: margin + 28, y: sigY - 13, size: 8.5, font, color: MUTED });

  page.drawLine({ start: { x: rightX - 150, y: sigY }, end: { x: rightX, y: sigY }, thickness: 0.75, color: MUTED });
  page.drawText("Authorized Signature", { x: rightX - 120, y: sigY - 13, size: 8.5, font, color: MUTED });

  page.drawLine({ start: { x: margin, y: 46 }, end: { x: rightX, y: 46 }, thickness: 0.5, color: BORDER });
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
    method: string;
    reference?: string | null;
    notes?: string | null;
    accountName?: string | null;
    partyName: string;
    partyPhone?: string | null;
    partyAddress?: string | null;
    partyCode?: string | null;
  };
}

export async function generatePaymentReceiptPdf(input: PaymentReceiptPdfInput): Promise<Buffer> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595.28, 841.89]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const margin = 48;
  const pageW = 595.28;
  const rightX = pageW - margin;
  const contentW = rightX - margin;
  const isReceipt = input.payment.direction === "RECEIPT";
  const docTitle = isReceipt ? "MONEY RECEIPT" : "PAYMENT VOUCHER";
  const voucherNo = `VCH-${input.payment.id.slice(0, 8).toUpperCase()}`;

  // Top brand accent strip
  page.drawRectangle({ x: 0, y: 835, width: pageW, height: 7, color: TEAL });

  let y = 795;
  page.drawText(pdfSafe(input.org.name || "MillBooks Flour Mill"), {
    x: margin,
    y,
    size: 18,
    font: bold,
    color: DARK,
  });
  drawRight(page, docTitle, rightX, y + 2, 14, bold, TEAL);

  y -= 16;
  if (input.org.address) {
    drawClipped(page, input.org.address, margin, y, 300, 9.5, font, MUTED);
  }
  drawRight(page, `Voucher #: ${voucherNo}`, rightX, y, 10, bold, DARK);

  y -= 13;
  if (input.org.phone) {
    drawClipped(page, `Phone: ${input.org.phone}`, margin, y, 300, 9.5, font, MUTED);
  }
  drawRight(page, `Date: ${String(input.payment.payDate).slice(0, 10)}`, rightX, y, 9.5, font, MUTED);

  y -= 16;
  page.drawLine({ start: { x: margin, y }, end: { x: rightX, y }, thickness: 1, color: BORDER });

  // Details Card
  y -= 22;
  const rows: Array<[string, string]> = [
    [isReceipt ? "Received From" : "Paid To", input.payment.partyCode ? `${input.payment.partyName} (${input.payment.partyCode})` : input.payment.partyName],
    ...(input.payment.partyPhone ? [["Party Phone", input.payment.partyPhone] as [string, string]] : []),
    ...(input.payment.partyAddress ? [["Party Address", input.payment.partyAddress] as [string, string]] : []),
    ["Payment Method", input.payment.method || "Cash"],
    ...(input.payment.accountName ? [["Account", input.payment.accountName] as [string, string]] : []),
    ["Reference", input.payment.reference || "-"],
    ...(input.payment.notes ? [["Notes", input.payment.notes] as [string, string]] : []),
  ];

  for (let i = 0; i < rows.length; i++) {
    const [label, val] = rows[i];
    if (i % 2 === 0) {
      page.drawRectangle({ x: margin, y: y - 7, width: contentW, height: 24, color: LIGHT_BG });
    }
    page.drawText(pdfSafe(label), { x: margin + 12, y: y + 1, size: 10, font, color: MUTED });
    drawRight(page, val, rightX - 12, y + 1, 10, bold, DARK);
    page.drawLine({ start: { x: margin, y: y - 7 }, end: { x: rightX, y: y - 7 }, thickness: 0.5, color: BORDER });
    y -= 24;
  }

  // Highlighted Amount Box
  y -= 14;
  page.drawRectangle({
    x: margin,
    y: y - 16,
    width: contentW,
    height: 44,
    color: TEAL_TINT,
    borderColor: TEAL,
    borderWidth: 1,
  });
  page.drawText(isReceipt ? "TOTAL AMOUNT RECEIVED" : "TOTAL AMOUNT PAID", {
    x: margin + 14,
    y: y + 2,
    size: 10.5,
    font: bold,
    color: DARK,
  });
  drawRight(page, fmtMoney(input.payment.amountPaisa, 2), rightX - 14, y, 16, bold, TEAL);

  // Signatures
  const sigY = y - 100;
  page.drawLine({ start: { x: margin, y: sigY }, end: { x: margin + 150, y: sigY }, thickness: 0.75, color: MUTED });
  page.drawText(isReceipt ? "Payer Signature" : "Receiver Signature", {
    x: margin + 32,
    y: sigY - 13,
    size: 8.5,
    font,
    color: MUTED,
  });

  page.drawLine({ start: { x: rightX - 150, y: sigY }, end: { x: rightX, y: sigY }, thickness: 0.75, color: MUTED });
  page.drawText("Authorized Signature", { x: rightX - 120, y: sigY - 13, size: 8.5, font, color: MUTED });

  page.drawLine({ start: { x: margin, y: 46 }, end: { x: rightX, y: 46 }, thickness: 0.5, color: BORDER });
  page.drawText(
    pdfSafe(`Generated by MillBooks ERP  |  ${input.org.name || "MillBooks"}`),
    { x: margin, y: 32, size: 8, font, color: MUTED }
  );

  return Buffer.from(await pdf.save());
}

