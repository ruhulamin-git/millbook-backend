import { Router } from "express";
import { z } from "zod";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { readInput } from "../../domain/api-input";
import { ALL_PERMISSION_KEYS, DEFAULT_ROLE_DEFINITIONS, PERMISSION_KEYS } from "../../domain/permissions";
import { audit } from "../../lib/audit";
import { AppError, asyncHandler, conflict, notFound } from "../../lib/errors";
import { requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";

const createRoleSchema = z.object({
  name: z.string().trim().min(2, "Role name must be at least 2 characters").max(80),
  description: z.string().trim().max(300).optional(),
  permissions: z.array(z.string()).default([]),
});
const updateRoleSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  description: z.string().trim().max(300).nullable().optional(),
});
const updateRoleStatusSchema = z.object({ isActive: z.boolean() });
const updateRolePermissionsSchema = z.object({ permissions: z.array(z.string()) });

const VALID_KEYS = new Set<string>(ALL_PERMISSION_KEYS);

function sanitizePermissions(perms: string[]): string[] {
  const seen = new Set<string>();
  for (const p of perms) if (VALID_KEYS.has(p)) seen.add(p);
  return Array.from(seen);
}

function isOwnerRoleName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === "owner" || lower === "super admin";
}

export async function ensureDefaultRoles(orgId: string): Promise<void> {
  const existing = await queryOne<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM "CustomRole" WHERE "organizationId" = $1`,
    [orgId]
  );
  if ((existing?.cnt ?? 0) > 0) return;

  const createdRoles = new Map<string, string>();
  for (const def of DEFAULT_ROLE_DEFINITIONS) {
    const row = await queryOne<{ id: string }>(
      `INSERT INTO "CustomRole" ("id", "organizationId", "name", "description", "isSystemDefault", "isActive", "permissions")
       VALUES ($1, $2, $3, $4, $5, true, $6::jsonb)
       ON CONFLICT ("organizationId", "name") DO UPDATE SET "updatedAt" = CURRENT_TIMESTAMP
       RETURNING "id"`,
      [newId(), orgId, def.name, def.description, def.isSystemDefault, JSON.stringify(def.permissions)]
    );
    if (row) createdRoles.set(def.name, row.id);
  }

  const pairs: Array<[string, string | undefined]> = [
    ["OWNER", createdRoles.get("Owner")],
    ["MANAGER", createdRoles.get("Manager")],
    ["ACCOUNTANT", createdRoles.get("Accountant")],
    ["DIRECTOR", createdRoles.get("Viewer")],
  ];
  for (const [legacyRole, roleId] of pairs) {
    if (roleId) {
      await query(
        `UPDATE "Membership" SET "customRoleId" = $1 WHERE "organizationId" = $2 AND "role" = $3::"Role" AND "customRoleId" IS NULL`,
        [roleId, orgId, legacyRole]
      );
    }
  }
}

export const rolesRouter = Router();

rolesRouter.get(
  "/",
  requirePermissionKey([PERMISSION_KEYS.ROLE_MANAGE, PERMISSION_KEYS.USER_MANAGE]),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    await ensureDefaultRoles(orgId);
    const roles = await query<{
      id: string;
      name: string;
      description: string | null;
      isSystemDefault: boolean;
      isActive: boolean;
      permissions: unknown;
      userCount: number;
      createdAt: Date;
      updatedAt: Date;
    }>(
      `SELECT r."id", r."name", r."description", r."isSystemDefault", r."isActive", r."permissions",
              r."createdAt", r."updatedAt", COUNT(m."id")::int AS "userCount"
       FROM "CustomRole" r
       LEFT JOIN "Membership" m ON m."customRoleId" = r."id"
       WHERE r."organizationId" = $1
       GROUP BY r."id"
       ORDER BY r."isSystemDefault" DESC, r."createdAt" ASC`,
      [orgId]
    );
    return res.json({
      roles: roles.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description,
        isSystemDefault: r.isSystemDefault,
        isActive: r.isActive,
        permissions: isOwnerRoleName(r.name)
          ? [...ALL_PERMISSION_KEYS]
          : Array.isArray(r.permissions)
            ? (r.permissions as string[])
            : [],
        userCount: Number(r.userCount ?? 0),
        createdAt: new Date(r.createdAt).toISOString(),
        updatedAt: new Date(r.updatedAt).toISOString(),
      })),
    });
  })
);

rolesRouter.get(
  "/:id",
  requirePermissionKey(PERMISSION_KEYS.ROLE_MANAGE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const role = await queryOne<any>(
      `SELECT r.*, COUNT(m."id")::int AS "userCount"
       FROM "CustomRole" r
       LEFT JOIN "Membership" m ON m."customRoleId" = r."id"
       WHERE r."id" = $1 AND r."organizationId" = $2
       GROUP BY r."id"`,
      [id, req.authUser.orgId]
    );
    if (!role) throw notFound("Role not found");
    return res.json({
      role: {
        ...role,
        permissions: isOwnerRoleName(role.name)
          ? [...ALL_PERMISSION_KEYS]
          : Array.isArray(role.permissions)
            ? role.permissions
            : [],
        userCount: Number(role.userCount ?? 0),
        createdAt: new Date(role.createdAt).toISOString(),
      },
    });
  })
);

rolesRouter.post(
  "/",
  requirePermissionKey(PERMISSION_KEYS.ROLE_MANAGE),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    const body = readInput(createRoleSchema, req.body);
    if (isOwnerRoleName(body.name)) {
      throw new AppError("Role names 'Owner' and 'Super Admin' are reserved", 400, "PROTECTED_ROLE");
    }
    const dup = await queryOne<{ id: string }>(
      `SELECT "id" FROM "CustomRole" WHERE "organizationId" = $1 AND LOWER("name") = LOWER($2) LIMIT 1`,
      [orgId, body.name]
    );
    if (dup) throw conflict(`Role "${body.name}" already exists`);

    const perms = sanitizePermissions(body.permissions);
    const created = await queryOne<any>(
      `INSERT INTO "CustomRole" ("id", "organizationId", "name", "description", "isSystemDefault", "isActive", "permissions")
       VALUES ($1, $2, $3, $4, false, true, $5::jsonb)
       RETURNING *`,
      [newId(), orgId, body.name, body.description || null, JSON.stringify(perms)]
    );
    await audit({
      orgId,
      actorId: req.authUser.id,
      action: "ROLE_CREATE",
      entityType: "ROLE",
      entityId: created.id,
      newJson: { name: created.name, permissionsCount: perms.length },
    });
    realtime.emitRoleUpdated({ orgId, roleId: created.id, action: "created" });
    return res.status(201).json({
      ok: true,
      role: { ...created, permissions: perms, userCount: 0, createdAt: new Date(created.createdAt).toISOString() },
    });
  })
);

rolesRouter.put(
  "/:id",
  requirePermissionKey(PERMISSION_KEYS.ROLE_MANAGE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const body = readInput(updateRoleSchema, req.body);
    const existing = await queryOne<any>(`SELECT * FROM "CustomRole" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Role not found");
    if (isOwnerRoleName(existing.name) && body.name && body.name !== existing.name) {
      throw new AppError("The Owner role cannot be renamed", 400, "PROTECTED_ROLE");
    }
    if (body.name && !isOwnerRoleName(existing.name) && isOwnerRoleName(body.name)) {
      throw new AppError("Role names 'Owner' and 'Super Admin' are reserved", 400, "PROTECTED_ROLE");
    }
    if (body.name && body.name.toLowerCase() !== existing.name.toLowerCase()) {
      const dup = await queryOne<{ id: string }>(
        `SELECT "id" FROM "CustomRole" WHERE "organizationId" = $1 AND LOWER("name") = LOWER($2) AND "id" <> $3 LIMIT 1`,
        [orgId, body.name, id]
      );
      if (dup) throw conflict(`Role "${body.name}" already exists`);
    }
    const updated = await queryOne<any>(
      `UPDATE "CustomRole"
       SET "name" = COALESCE($1, "name"),
           "description" = CASE WHEN $2::boolean THEN $3 ELSE "description" END,
           "updatedAt" = CURRENT_TIMESTAMP
       WHERE "id" = $4
       RETURNING *`,
      [body.name ?? null, body.description !== undefined, body.description ?? null, id]
    );
    await audit({ orgId, actorId: req.authUser.id, action: "ROLE_UPDATE", entityType: "ROLE", entityId: id, newJson: body });
    realtime.emitRoleUpdated({ orgId, roleId: id, action: "updated" });
    return res.json({ ok: true, role: updated });
  })
);

rolesRouter.patch(
  "/:id/status",
  requirePermissionKey(PERMISSION_KEYS.ROLE_MANAGE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const body = readInput(updateRoleStatusSchema, req.body);
    const existing = await queryOne<any>(`SELECT * FROM "CustomRole" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Role not found");
    if (isOwnerRoleName(existing.name) && !body.isActive) {
      throw new AppError("The Owner role cannot be deactivated", 400, "PROTECTED_ROLE");
    }
    if (req.authUser.customRoleId === id && !body.isActive) {
      throw new AppError("You cannot deactivate your own active role", 400, "SELF_ROLE_LOCK");
    }
    const updated = await queryOne<any>(
      `UPDATE "CustomRole" SET "isActive" = $1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2 RETURNING *`,
      [body.isActive, id]
    );
    await audit({ orgId, actorId: req.authUser.id, action: body.isActive ? "ROLE_ACTIVATE" : "ROLE_DEACTIVATE", entityType: "ROLE", entityId: id });
    realtime.emitRoleUpdated({ orgId, roleId: id, action: "status_updated" });
    return res.json({ ok: true, role: updated });
  })
);

rolesRouter.patch(
  "/:id/permissions",
  requirePermissionKey(PERMISSION_KEYS.ROLE_MANAGE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const body = readInput(updateRolePermissionsSchema, req.body);
    const existing = await queryOne<any>(`SELECT * FROM "CustomRole" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Role not found");
    if (isOwnerRoleName(existing.name)) {
      throw new AppError("Owner role always retains full permissions", 400, "PROTECTED_ROLE");
    }
    const perms = sanitizePermissions(body.permissions);
    const updated = await queryOne<any>(
      `UPDATE "CustomRole" SET "permissions" = $1::jsonb, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2 RETURNING *`,
      [JSON.stringify(perms), id]
    );
    await audit({
      orgId,
      actorId: req.authUser.id,
      action: "ROLE_PERMISSIONS_UPDATE",
      entityType: "ROLE",
      entityId: id,
      oldJson: { permissions: existing.permissions },
      newJson: { permissions: perms },
    });
    realtime.emitRoleUpdated({ orgId, roleId: id, action: "permissions_updated" });
    return res.json({ ok: true, role: { ...updated, permissions: perms } });
  })
);

rolesRouter.delete(
  "/:id",
  requirePermissionKey(PERMISSION_KEYS.ROLE_MANAGE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const orgId = req.authUser.orgId;
    const existing = await queryOne<any>(`SELECT * FROM "CustomRole" WHERE "id" = $1 AND "organizationId" = $2`, [id, orgId]);
    if (!existing) throw notFound("Role not found");
    if (existing.isSystemDefault || isOwnerRoleName(existing.name)) {
      throw new AppError("Default system roles cannot be deleted", 400, "PROTECTED_ROLE");
    }
    const assigned = await queryOne<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM "Membership" m JOIN "User" u ON u."id" = m."userId"
       WHERE m."organizationId" = $1 AND m."customRoleId" = $2 AND u."deletedAt" IS NULL`,
      [orgId, id]
    );
    if ((assigned?.cnt ?? 0) > 0) {
      throw new AppError(
        `Cannot delete role "${existing.name}": ${assigned?.cnt} user(s) are assigned to it. Reassign them first.`,
        409,
        "ROLE_IN_USE"
      );
    }
    await withTransaction(async (tx) => {
      await query(`UPDATE "Membership" SET "customRoleId" = NULL WHERE "organizationId" = $1 AND "customRoleId" = $2`, [orgId, id], tx);
      await query(`DELETE FROM "CustomRole" WHERE "id" = $1`, [id], tx);
    });
    await audit({ orgId, actorId: req.authUser.id, action: "ROLE_DELETE", entityType: "ROLE", entityId: id, oldJson: { name: existing.name } });
    realtime.emitRoleUpdated({ orgId, roleId: id, action: "deleted" });
    return res.json({ ok: true });
  })
);
