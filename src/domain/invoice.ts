export function invoiceNumber(year: number, seq: number): string {
  return `INV-${year}-${String(seq).padStart(6, "0")}`;
}

export interface InvoiceRow {
  invoiceNo: string;
  voided?: boolean;
}

/** Detect missing/duplicate/gap anomalies in a year's invoice list. */
export function checkInvoiceIntegrity(year: number, invoices: InvoiceRow[]): { missing: string[]; duplicates: string[]; count: number } {
  const seqs = invoices
    .map((i) => {
      const m = i.invoiceNo.match(/INV-(\d{4})-(\d+)/);
      if (!m || Number(m[1]) !== year) return null;
      return Number(m[2]);
    })
    .filter((n): n is number => n !== null)
    .sort((a, b) => a - b);
  const seen = new Set<number>();
  const duplicates: string[] = [];
  for (const s of seqs) {
    if (seen.has(s)) duplicates.push(invoiceNumber(year, s));
    seen.add(s);
  }
  const missing: string[] = [];
  if (seqs.length > 0) {
    const min = Math.min(...seqs);
    const max = Math.max(...seqs);
    for (let i = min; i <= max; i++) if (!seen.has(i)) missing.push(invoiceNumber(year, i));
  }
  return { missing, duplicates, count: seqs.length };
}
