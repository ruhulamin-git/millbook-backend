/**
 * Safe error surface: never leak Prisma/SQL/stack details to the client.
 * Short, human business messages pass through; anything technical becomes generic.
 */
export function safeMessage(e: unknown): string {
  const msg = typeof e === "string" ? e : e instanceof Error ? e.message : "";
  if (!msg) return "Something went wrong. No changes were saved.";
  const technical =
    /prisma|invalid `prisma|invocation|constraint|foreign key|unique constraint|\bsql\b|postgres|p20\d\d|econnrefused|etimedout|\bat\s+\w+\s*\(|node_modules|stack/i.test(msg) ||
    msg.length > 160 ||
    msg.includes("\n");
  return technical ? "Something went wrong. No changes were saved." : msg;
}
