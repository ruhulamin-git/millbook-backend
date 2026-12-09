// Dates: store UTC, display Asia/Dhaka as DD-MM-YYYY.
export const DHAKA_TZ = "Asia/Dhaka";

export function formatDateDDMMYYYY(d: Date | string): string {
  const dt = typeof d === "string" ? new Date(d) : d;
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: DHAKA_TZ,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(dt);
  return parts; // already DD/MM/YYYY
}

export function formatDateTimeBD(d: Date | string): string {
  const dt = typeof d === "string" ? new Date(d) : d;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone: DHAKA_TZ,
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(dt);
}

export function todayDhakaDateOnly(): Date {
  // Returns midnight UTC of Dhaka "today" as Date at 00:00 Dhaka — simplified: use Dhaka date parts
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: DHAKA_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now); // YYYY-MM-DD
  return new Date(parts + "T00:00:00Z");
}
