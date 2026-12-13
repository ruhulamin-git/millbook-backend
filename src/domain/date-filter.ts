const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseValidDate(str: string, endOfDay: boolean): Date | undefined {
  if (!ISO_DATE_RE.test(str)) return undefined;
  const d = new Date(`${str}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== str) return undefined;
  return d;
}

export function getDateFilter(searchParams: {
  month?: string;
  fromDate?: string;
  toDate?: string;
  from?: string;
  to?: string;
}) {
  const month = searchParams.month?.trim() ?? "";
  const fromDate = (searchParams.fromDate ?? searchParams.from ?? "").trim();
  const toDate = (searchParams.toDate ?? searchParams.to ?? "").trim();

  if (fromDate || toDate) {
    const gte = fromDate ? parseValidDate(fromDate, false) : undefined;
    const lte = toDate ? parseValidDate(toDate, true) : undefined;
    if (!gte && !lte) return undefined;
    return { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) };
  } else if (month) {
    const [yStr, mStr] = month.split("-");
    const y = parseInt(yStr, 10);
    const m = parseInt(mStr, 10);
    if (!isNaN(y) && !isNaN(m) && m >= 1 && m <= 12) {
      const gte = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0));
      const lte = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
      return { gte, lte };
    }
  }
  return undefined;
}
