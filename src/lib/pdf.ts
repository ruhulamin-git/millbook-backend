import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from "pdf-lib";

/**
 * Standard Helvetica only supports WinAnsi (Latin-1).
 * Replace common Unicode symbols (like ৳ or em-dash) and strip unsupported glyphs
 * so PDF generation never throws a WinAnsi encoding error.
 */
function pdfSafe(input: unknown): string {
  const s = String(input ?? "")
    .replace(/৳/g, "BDT ")
    .replace(/[—–−]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/·/g, "|")
    .replace(/\s+/g, " ")
    .trim();
  return s.replace(/[^\x20-\x7E\xA0-\xFF]/g, "");
}

function fmtMoney(paisa: number, decimals = 2): string {
  const val = Number(paisa || 0) / 100;
  return `BDT ${val.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

// Pure monochrome grayscale palette — zero color, ultra-light hairlines
const BLACK = rgb(0, 0, 0);
const DARK = rgb(0.18, 0.18, 0.18);
const MUTED = rgb(0.45, 0.45, 0.45);
const BORDER = rgb(0.82, 0.82, 0.82);

function drawRight(
  page: PDFPage,
  text: string,
  rightX: number,
  y: number,
  size: number,
  font: PDFFont,
  color = DARK,
  maxWidth?: number
) {
  let safe = pdfSafe(text);
  if (maxWidth && maxWidth > 0) {
    while (safe.length > 1 && font.widthOfTextAtSize(safe, size) > maxWidth) {
      safe = safe.slice(0, -1);
    }
  }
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
  let page = pdf.addPage([595.28, 841.89]); // A4 portrait
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const margin = 42;
  const pageW = 595.28;
  const rightX = pageW - margin;
  const contentW = rightX - margin;

  // Simple Monochrome Header
  let y = 795;
  page.drawText(pdfSafe(input.org.name || "MillBooks Flour Mill"), {
    x: margin,
    y,
    size: 16,
    font: bold,
    color: BLACK,
  });
  drawRight(page, "SALES INVOICE", rightX, y + 1, 13, bold, BLACK);

  y -= 15;
  if (input.org.address) {
    drawClipped(page, input.org.address, margin, y, 310, 9, font, MUTED);
  }
  drawRight(page, `Invoice #: ${input.sale.invoiceNo}`, rightX, y, 10, bold, BLACK);

  y -= 13;
  if (input.org.phone) {
    drawClipped(page, `Phone: ${input.org.phone}`, margin, y, 310, 9, font, MUTED);
  }
  drawRight(page, `Date: ${String(input.sale.invoiceDate).slice(0, 10)}`, rightX, y, 9, font, MUTED);

  y -= 13;
  drawRight(page, `Status: ${input.sale.status}`, rightX, y, 9, bold, DARK);

  y -= 12;
  page.drawLine({ start: { x: margin, y }, end: { x: rightX, y }, thickness: 0.4, color: BORDER });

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
  drawClipped(page, input.sale.customerName, margin + 10, y - 19, 340, 11, bold, BLACK);
  const custMeta = [
    input.sale.customerPhone ? `Phone: ${input.sale.customerPhone}` : "",
    input.sale.customerAddress || "",
  ]
    .filter(Boolean)
    .join("  |  ");
  if (custMeta) {
    drawClipped(page, custMeta, margin + 10, y - 34, contentW - 20, 9, font, MUTED);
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
    drawClipped(page, label, colProduct + 16, y + 1, 155, 8.5, font, BLACK);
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

  if (y < 210) {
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
  drawSumRow("Paid", fmtMoney(input.sale.paidPaisa));
  drawSumRow("Balance Due", fmtMoney(input.sale.duePaisa), { bold: true, topRule: true });

  if (input.sale.notes) {
    y -= 10;
    page.drawText("Notes:", { x: margin, y, size: 9, font: bold, color: BLACK });
    drawClipped(page, input.sale.notes, margin + 36, y, contentW - 36, 9, font, MUTED);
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

  // Simple Monochrome Header
  let y = 795;
  page.drawText(pdfSafe(input.org.name || "MillBooks Flour Mill"), {
    x: margin,
    y,
    size: 16,
    font: bold,
    color: BLACK,
  });
  drawRight(page, docTitle, rightX, y + 1, 13, bold, BLACK);

  y -= 15;
  if (input.org.address) {
    drawClipped(page, input.org.address, margin, y, 300, 9, font, MUTED);
  }
  drawRight(page, `Voucher #: ${voucherNo}`, rightX, y, 10, bold, BLACK);

  y -= 13;
  if (input.org.phone) {
    drawClipped(page, `Phone: ${input.org.phone}`, margin, y, 300, 9, font, MUTED);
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
    ["Reference", input.payment.reference || "-"],
    ...(input.payment.notes ? [["Notes", input.payment.notes] as [string, string]] : []),
  ];

  for (let i = 0; i < rows.length; i++) {
    const [label, val] = rows[i];
    page.drawText(pdfSafe(label), { x: margin + 6, y: y + 1, size: 9, font, color: MUTED });
    drawRight(page, val, rightX - 6, y + 1, 9, bold, BLACK, contentW * 0.6);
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
