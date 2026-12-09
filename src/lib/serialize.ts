export function serialize<T>(data: T): T {
  if (data === null || data === undefined) return data;
  if (typeof data === "bigint") {
    const n = Number(data);
    return (Number.isSafeInteger(n) ? n : data.toString()) as unknown as T;
  }
  if (data instanceof Date) return data.toISOString() as unknown as T;
  if (Array.isArray(data)) return data.map((item) => serialize(item)) as unknown as T;
  if (typeof data === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      out[k] = serialize(v);
    }
    return out as T;
  }
  return data;
}
