export function getDateFilter(searchParams: { month?: string; fromDate?: string; toDate?: string }) {
  const month = searchParams.month?.trim() ?? "";
  const fromDate = searchParams.fromDate?.trim() ?? "";
  const toDate = searchParams.toDate?.trim() ?? "";

  if (fromDate || toDate) {
    const gte = fromDate ? new Date(`${fromDate}T00:00:00.000Z`) : undefined;
    const lte = toDate ? new Date(`${toDate}T23:59:59.999Z`) : fromDate ? new Date(`${fromDate}T23:59:59.999Z`) : undefined;
    return { gte, ...(lte ? { lte } : {}) };
  } else if (month) {
    const [yStr, mStr] = month.split("-");
    const y = parseInt(yStr, 10);
    const m = parseInt(mStr, 10);
    if (!isNaN(y) && !isNaN(m)) {
      const gte = new Date(Date.UTC(y, m - 1, 1));
      const lte = new Date(Date.UTC(y, m, 0, 23, 59, 59));
      return { gte, lte };
    }
  }
  return undefined;
}
