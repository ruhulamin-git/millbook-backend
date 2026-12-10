export interface PaginationMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface ParsedPagination {
  page: number;
  limit: number;
  offset: number;
  hasPage: boolean;
}

export function parsePagination(
  q: Record<string, string | undefined>,
  defaultLimit = 200,
  maxLimit = 500
): ParsedPagination {
  const hasPage = q.page !== undefined && q.page !== "";
  const page = Math.max(1, parseInt(String(q.page || "1"), 10) || 1);
  const fallback = hasPage ? 10 : defaultLimit;
  const rawLimit = parseInt(String(q.limit || String(fallback)), 10);
  const limit = Math.max(1, Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : fallback, maxLimit));
  const offset = (page - 1) * limit;
  return { page, limit, offset, hasPage };
}

export function buildPagination(total: number, page: number, limit: number): PaginationMeta {
  const safeTotal = Math.max(0, Number(total) || 0);
  return {
    page,
    limit,
    total: safeTotal,
    totalPages: Math.max(1, Math.ceil(safeTotal / limit)),
  };
}

