import { newId, query, queryOne } from "./db";
import { realtime } from "../realtime/socket";

export interface AuditInput {
  orgId?: string;
  actorId?: string;
  actorRole?: string;
  action: string;
  entityType?: string;
  entityId?: string;
  oldJson?: unknown;
  newJson?: unknown;
  reason?: string;
  ip?: string;
  userAgent?: string;
}

const jsonReplacer = (_key: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value);

export async function audit(input: AuditInput): Promise<void> {
  try {
    await query(
      `INSERT INTO "AuditLog"
        ("id", "organizationId", "actorId", "actorRole", "action", "entityType", "entityId", "oldJson", "newJson", "reason", "ip", "userAgent")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        newId(),
        input.orgId ?? null,
        input.actorId ?? null,
        input.actorRole ?? null,
        input.action,
        input.entityType ?? null,
        input.entityId ?? null,
        input.oldJson !== undefined ? JSON.stringify(input.oldJson, jsonReplacer) : null,
        input.newJson !== undefined ? JSON.stringify(input.newJson, jsonReplacer) : null,
        input.reason ?? null,
        input.ip ?? null,
        input.userAgent ?? null,
      ]
    );
  } catch {
    // Audit logging never crashes main transaction
  }
}

export async function notifyOwner(orgId: string, title: string, body?: string): Promise<void> {
  try {
    const owners = await query<{ userId: string }>(
      `SELECT "userId" FROM "Membership" WHERE "organizationId" = $1 AND "role" = 'OWNER'`,
      [orgId]
    );
    for (const o of owners) {
      const notif = await queryOne<{ id: string; title: string; body: string | null }>(
        `INSERT INTO "Notification" ("id", "organizationId", "userId", "title", "body")
         VALUES ($1, $2, $3, $4, $5)
         RETURNING "id", "title", "body"`,
        [newId(), orgId, o.userId, title, body ?? null]
      );
      if (notif) {
        realtime.emitNotification({
          orgId,
          userId: o.userId,
          notificationId: notif.id,
          title: notif.title,
          body: notif.body,
        });
      }
    }
  } catch {
    // Never abort primary operation
  }
}
