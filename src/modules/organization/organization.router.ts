import { Router } from "express";
import bcrypt from "bcryptjs";
import { randomBytes } from "crypto";
import { newId, query, queryOne, withTransaction } from "../../lib/db";
import { readInput } from "../../domain/api-input";
import { PERMISSION_KEYS } from "../../domain/permissions";
import {
  createExpenseCategorySchema,
  createUserSchema,
  resetPasswordSchema,
  updateExpenseCategorySchema,
  updateOrgSchema,
  updateProfileSchema,
  updateSettingSchema,
  updateUserActiveSchema,
  updateUserRoleSchema,
  updateUserSchema,
} from "../../domain/schemas";
import { audit } from "../../lib/audit";
import { AppError, asyncHandler, conflict, forbidden, notFound } from "../../lib/errors";
import { buildPagination, parsePagination } from "../../lib/pagination";
import { serialize } from "../../lib/serialize";
import { requireAuth, requirePermissionKey } from "../../middleware/auth";
import { realtime } from "../../realtime/socket";
import { ensureDefaultRoles } from "../roles/roles.router";

function generateTempPassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = randomBytes(16);
  let out = "";
  for (let i = 0; i < 16; i++) out += alphabet[bytes[i] % alphabet.length];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}`;
}

export const organizationRouter = Router();

organizationRouter.get(
  "/organization",
  requireAuth,
  asyncHandler(async (req, res) => {
    const org = await queryOne(`SELECT * FROM "Organization" WHERE "id" = $1`, [req.authUser.orgId]);
    if (!org) throw notFound("Organization not found");
    return res.json({ organization: serialize(org) });
  })
);

organizationRouter.patch(
  "/organization",
  requirePermissionKey(PERMISSION_KEYS.SETTINGS_MANAGE),
  asyncHandler(async (req, res) => {
    const body = readInput(updateOrgSchema, req.body);
    const updated = await queryOne<any>(
      `UPDATE "Organization"
       SET "name" = COALESCE($1, "name"),
           "address" = CASE WHEN $2::boolean THEN $3 ELSE "address" END,
           "phone" = CASE WHEN $4::boolean THEN $5 ELSE "phone" END,
           "updatedAt" = CURRENT_TIMESTAMP
       WHERE "id" = $6
       RETURNING *`,
      [body.name ?? null, body.address !== undefined, body.address ?? null, body.phone !== undefined, body.phone ?? null, req.authUser.orgId]
    );
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "ORG_UPDATE", entityType: "ORG", entityId: updated.id, newJson: body });
    return res.json({ ok: true, organization: serialize(updated) });
  })
);

organizationRouter.get(
  "/settings",
  requireAuth,
  asyncHandler(async (req, res) => {
    const settings = await query<{ organizationId: string; key: string; value: string; updatedAt: Date }>(
      `SELECT * FROM "AppSetting" WHERE "organizationId" = $1 ORDER BY "key" ASC`,
      [req.authUser.orgId]
    );
    const map: Record<string, string> = {};
    for (const s of settings) map[s.key] = s.value;
    return res.json({ settings: serialize(settings), map });
  })
);

organizationRouter.put(
  "/settings",
  requirePermissionKey(PERMISSION_KEYS.SETTINGS_MANAGE),
  asyncHandler(async (req, res) => {
    const body = readInput(updateSettingSchema, req.body);
    const row = await queryOne(
      `INSERT INTO "AppSetting" ("organizationId", "key", "value", "updatedAt")
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT ("organizationId", "key") DO UPDATE SET "value" = EXCLUDED."value", "updatedAt" = CURRENT_TIMESTAMP
       RETURNING *`,
      [req.authUser.orgId, body.key, body.value]
    );
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "SETTING_CHANGE", entityType: "SETTING", entityId: body.key, newJson: { value: body.value } });
    realtime.emitDashboardUpdated({ orgId: req.authUser.orgId, entityType: "SETTINGS", action: "updated" });
    return res.json({ ok: true, setting: serialize(row) });
  })
);

organizationRouter.get(
  "/users/me",
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = await queryOne(`SELECT "id","name","email","phone","isActive","createdAt" FROM "User" WHERE "id" = $1`, [req.authUser.id]);
    if (!user) throw notFound("User not found");
    return res.json({ user: { ...serialize(user), ...req.authUser } });
  })
);

organizationRouter.patch(
  "/users/me",
  requireAuth,
  asyncHandler(async (req, res) => {
    const body = readInput(updateProfileSchema, req.body);
    const user = await queryOne<{ id: string; passwordHash: string }>(`SELECT "id","passwordHash" FROM "User" WHERE "id" = $1`, [req.authUser.id]);
    if (!user) throw notFound("User not found");

    let newHash: string | null = null;
    if (body.newPassword) {
      if (!body.currentPassword) throw new AppError("Current password is required to set a new password", 400, "CURRENT_PASSWORD_REQUIRED");
      const valid = await bcrypt.compare(body.currentPassword, user.passwordHash);
      if (!valid) throw new AppError("Current password is incorrect", 400, "INVALID_PASSWORD");
      newHash = await bcrypt.hash(body.newPassword, 12);
    }

    const updated = await queryOne(
      `UPDATE "User"
       SET "name" = COALESCE($1, "name"),
           "phone" = CASE WHEN $2::boolean THEN $3 ELSE "phone" END,
           "passwordHash" = COALESCE($4, "passwordHash"),
           "updatedAt" = CURRENT_TIMESTAMP
       WHERE "id" = $5
       RETURNING "id","name","email","phone"`,
      [body.name ?? null, body.phone !== undefined, body.phone || null, newHash, user.id]
    );
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "PROFILE_UPDATE", entityType: "USER", entityId: user.id });
    return res.json({ ok: true, user: updated });
  })
);

organizationRouter.get(
  "/users",
  requirePermissionKey(PERMISSION_KEYS.USER_MANAGE),
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const orgId = req.authUser.orgId;
    await ensureDefaultRoles(orgId);
    const { page, limit, offset } = parsePagination(q, 200, 500);

    const conds = [`m."organizationId" = $1`];
    const params: unknown[] = [orgId];
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(u."name" ILIKE ${s} OR u."email" ILIKE ${s} OR COALESCE(u."phone",'') ILIKE ${s})`);
    }
    if (q.roleId && q.roleId !== "ALL") {
      params.push(q.roleId);
      conds.push(`m."customRoleId" = $${params.length}`);
    }
    if (q.status === "ACTIVE") conds.push(`u."isActive" = true`);
    else if (q.status === "INACTIVE") conds.push(`u."isActive" = false`);

    const countParams = [...params];
    params.push(limit, offset);

    const [rows, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT u."id", u."name", u."email", u."phone", u."isActive", u."createdAt",
                m."role", m."customRoleId", m."boardView",
                cr."name" AS "customRoleName", cr."permissions" AS "customRolePermissions"
         FROM "Membership" m
         JOIN "User" u ON u."id" = m."userId"
         LEFT JOIN "CustomRole" cr ON cr."id" = m."customRoleId"
         WHERE u."deletedAt" IS NULL AND ${conds.join(" AND ")}
         ORDER BY m."createdAt" ASC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM "Membership" m JOIN "User" u ON u."id" = m."userId" WHERE u."deletedAt" IS NULL AND ${conds.join(" AND ")}`,
        countParams
      ),
      queryOne<{ totalCount: number; activeCount: number; ownerCount: number }>(
        `SELECT COUNT(*)::int AS "totalCount",
                COUNT(*) FILTER (WHERE u."isActive" = true)::int AS "activeCount",
                COUNT(*) FILTER (WHERE m."role" = 'OWNER')::int AS "ownerCount"
         FROM "Membership" m JOIN "User" u ON u."id" = m."userId" WHERE u."deletedAt" IS NULL AND ${conds.join(" AND ")}`,
        countParams
      ),
    ]);

    return res.json({
      users: rows.map((m) => ({
        id: m.id,
        name: m.name,
        email: m.email,
        phone: m.phone,
        isActive: m.isActive,
        role: m.role,
        customRoleId: m.customRoleId ?? null,
        customRoleName: m.customRoleName ?? (m.role === "OWNER" ? "Owner" : "Manager"),
        customRolePermissions: Array.isArray(m.customRolePermissions) ? m.customRolePermissions : [],
        boardView: m.boardView,
        createdAt: new Date(m.createdAt).toISOString(),
      })),
      pagination: buildPagination(Number(countRow?.total ?? rows.length), page, limit),
      summary: {
        totalCount: Number(summaryRow?.totalCount ?? 0),
        activeCount: Number(summaryRow?.activeCount ?? 0),
        ownerCount: Number(summaryRow?.ownerCount ?? 0),
      },
    });
  })
);

organizationRouter.post(
  "/users",
  requirePermissionKey(PERMISSION_KEYS.USER_MANAGE),
  asyncHandler(async (req, res) => {
    const orgId = req.authUser.orgId;
    await ensureDefaultRoles(orgId);
    const body = readInput(createUserSchema, req.body);
    const email = body.email.toLowerCase().trim();
    const exists = await queryOne<{ id: string }>(`SELECT "id" FROM "User" WHERE "email" = $1 LIMIT 1`, [email]);
    if (exists) throw conflict("Email already in use");

    let customRoleId: string | null = body.customRoleId ?? null;
    let derivedRole: "OWNER" | "MANAGER" = body.role;

    if (customRoleId) {
      const cr = await queryOne<{ id: string; name: string }>(`SELECT "id","name" FROM "CustomRole" WHERE "id" = $1 AND "organizationId" = $2`, [customRoleId, orgId]);
      if (!cr) throw notFound("Selected role not found");
      derivedRole = cr.name.trim().toLowerCase() === "owner" ? "OWNER" : "MANAGER";
    } else {
      const targetName = body.role === "OWNER" ? "Owner" : "Manager";
      const cr = await queryOne<{ id: string }>(`SELECT "id" FROM "CustomRole" WHERE "organizationId" = $1 AND "name" = $2`, [orgId, targetName]);
      customRoleId = cr?.id ?? null;
    }

    if (derivedRole === "OWNER" && req.authUser.role !== "OWNER") {
      throw forbidden("Only an Owner can create another Owner account");
    }

    const userId = newId();
    const hash = await bcrypt.hash(body.password, 12);
    await withTransaction(async (tx) => {
      await query(
        `INSERT INTO "User" ("id","email","name","phone","passwordHash","isActive") VALUES ($1,$2,$3,$4,$5,true)`,
        [userId, email, body.name, body.phone || null, hash],
        tx
      );
      await query(
        `INSERT INTO "Membership" ("id","userId","organizationId","role","customRoleId","boardView") VALUES ($1,$2,$3,$4::"Role",$5,false)`,
        [newId(), userId, orgId, derivedRole, customRoleId],
        tx
      );
    });
    await audit({ orgId, actorId: req.authUser.id, action: "USER_CREATE", entityType: "USER", entityId: userId, newJson: { email, role: derivedRole, customRoleId } });
    return res.status(201).json({ ok: true, id: userId });
  })
);

organizationRouter.put(
  "/users/:id",
  requirePermissionKey(PERMISSION_KEYS.USER_MANAGE),
  asyncHandler(async (req, res) => {
    const userId = String(req.params.id);
    const orgId = req.authUser.orgId;
    const body = readInput(updateUserSchema, req.body);
    const member = await queryOne<{ id: string; role: string; customRoleId: string | null }>(
      `SELECT "id","role","customRoleId" FROM "Membership" WHERE "userId" = $1 AND "organizationId" = $2`,
      [userId, orgId]
    );
    if (!member) throw notFound("User does not belong to this organization");

    let nextRole = body.role ?? member.role;
    let nextCustomRoleId = body.customRoleId !== undefined ? body.customRoleId : member.customRoleId;

    if (body.customRoleId) {
      const cr = await queryOne<{ id: string; name: string }>(`SELECT "id","name" FROM "CustomRole" WHERE "id" = $1 AND "organizationId" = $2`, [body.customRoleId, orgId]);
      if (!cr) throw notFound("Selected role not found");
      nextRole = cr.name.trim().toLowerCase() === "owner" ? "OWNER" : "MANAGER";
      nextCustomRoleId = cr.id;
    }

    if ((member.role === "OWNER" || nextRole === "OWNER") && req.authUser.role !== "OWNER") {
      throw forbidden("Only an Owner can modify Owner accounts or assign the Owner role");
    }

    if (member.role === "OWNER" && nextRole !== "OWNER") {
      const cnt = await queryOne<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "Membership" m JOIN "User" u ON u."id" = m."userId"
         WHERE m."organizationId" = $1 AND m."role" = 'OWNER' AND u."isActive" = true AND u."deletedAt" IS NULL`,
        [orgId]
      );
      if ((cnt?.cnt ?? 0) <= 1) throw new AppError("Cannot demote the last active owner", 400, "LAST_OWNER");
    }

    await withTransaction(async (tx) => {
      if (body.name !== undefined || body.phone !== undefined) {
        await query(
          `UPDATE "User" SET "name" = COALESCE($1,"name"), "phone" = CASE WHEN $2::boolean THEN $3 ELSE "phone" END, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $4`,
          [body.name ?? null, body.phone !== undefined, body.phone || null, userId],
          tx
        );
      }
      if (nextRole !== member.role || nextCustomRoleId !== member.customRoleId) {
        await query(
          `UPDATE "Membership" SET "role" = $1::"Role", "customRoleId" = $2 WHERE "id" = $3`,
          [nextRole, nextCustomRoleId, member.id],
          tx
        );
      }
    });

    await audit({ orgId, actorId: req.authUser.id, action: "USER_UPDATE", entityType: "USER", entityId: userId, newJson: body });
    realtime.emitRoleUpdated({ orgId, action: "user_role_changed" });
    return res.json({ ok: true });
  })
);

organizationRouter.patch(
  "/users/:id/role",
  requirePermissionKey(PERMISSION_KEYS.USER_MANAGE),
  asyncHandler(async (req, res) => {
    const userId = String(req.params.id);
    const orgId = req.authUser.orgId;
    const body = readInput(updateUserRoleSchema, req.body);
    const member = await queryOne<{ id: string; role: string; customRoleId: string | null }>(
      `SELECT "id","role","customRoleId" FROM "Membership" WHERE "userId" = $1 AND "organizationId" = $2`,
      [userId, orgId]
    );
    if (!member) throw notFound("User does not belong to this organization");

    let nextRole: "OWNER" | "MANAGER" = body.role ?? (member.role === "OWNER" ? "OWNER" : "MANAGER");
    let nextCustomRoleId: string | null = body.customRoleId !== undefined ? body.customRoleId : member.customRoleId;

    if (body.customRoleId) {
      const cr = await queryOne<{ id: string; name: string }>(`SELECT "id","name" FROM "CustomRole" WHERE "id" = $1 AND "organizationId" = $2`, [body.customRoleId, orgId]);
      if (!cr) throw notFound("Role not found");
      nextRole = cr.name.trim().toLowerCase() === "owner" ? "OWNER" : "MANAGER";
      nextCustomRoleId = cr.id;
    } else if (body.role && body.customRoleId === undefined) {
      const cr = await queryOne<{ id: string }>(`SELECT "id" FROM "CustomRole" WHERE "organizationId" = $1 AND "name" = $2`, [orgId, body.role === "OWNER" ? "Owner" : "Manager"]);
      nextCustomRoleId = cr?.id ?? null;
    }

    if ((member.role === "OWNER" || nextRole === "OWNER") && req.authUser.role !== "OWNER") {
      throw forbidden("Only an Owner can assign or revoke the Owner role");
    }

    if (member.role === "OWNER" && nextRole !== "OWNER") {
      const cnt = await queryOne<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "Membership" m JOIN "User" u ON u."id" = m."userId"
         WHERE m."organizationId" = $1 AND m."role" = 'OWNER' AND u."isActive" = true AND u."deletedAt" IS NULL`,
        [orgId]
      );
      if ((cnt?.cnt ?? 0) <= 1) throw new Error("Cannot demote the last active owner");
    }

    await query(
      `UPDATE "Membership" SET "role" = $1::"Role", "customRoleId" = $2, "boardView" = false WHERE "userId" = $3 AND "organizationId" = $4`,
      [nextRole, nextCustomRoleId, userId, orgId]
    );
    await audit({ orgId, actorId: req.authUser.id, action: "ROLE_CHANGE", entityType: "USER", entityId: userId, newJson: { role: nextRole, customRoleId: nextCustomRoleId } });
    realtime.emitRoleUpdated({ orgId, action: "user_role_changed" });
    return res.json({ ok: true });
  })
);

organizationRouter.patch(
  "/users/:id/active",
  requirePermissionKey(PERMISSION_KEYS.USER_MANAGE),
  asyncHandler(async (req, res) => {
    const userId = String(req.params.id);
    const body = readInput(updateUserActiveSchema, req.body);
    const member = await queryOne<{ role: string }>(`SELECT "role" FROM "Membership" WHERE "userId" = $1 AND "organizationId" = $2`, [userId, req.authUser.orgId]);
    if (!member) throw notFound("User does not belong to this organization");
    const memCount = await queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "Membership" WHERE "userId" = $1`, [userId]);
    if ((memCount?.cnt ?? 0) !== 1) throw new Error("Shared user account: manage activation across organizations");
    if (member.role === "OWNER" && req.authUser.role !== "OWNER") {
      throw forbidden("Only an Owner can activate or deactivate an Owner account");
    }
    if (!body.active && userId === req.authUser.id) throw new Error("You cannot deactivate your own account");
    if (!body.active && member.role === "OWNER") {
      const owners = await queryOne<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM "Membership" m JOIN "User" u ON u."id" = m."userId"
         WHERE m."organizationId" = $1 AND m."role" = 'OWNER' AND u."isActive" = true AND u."deletedAt" IS NULL`,
        [req.authUser.orgId]
      );
      if ((owners?.cnt ?? 0) <= 1) throw new Error("Cannot deactivate the last active owner");
    }
    await query(`UPDATE "User" SET "isActive" = $1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2`, [body.active, userId]);
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: body.active ? "USER_ACTIVATE" : "USER_DEACTIVATE", entityType: "USER", entityId: userId });
    return res.json({ ok: true });
  })
);

organizationRouter.post(
  "/users/:id/reset-password",
  requirePermissionKey(PERMISSION_KEYS.USER_MANAGE),
  asyncHandler(async (req, res) => {
    const userId = String(req.params.id);
    const body = readInput(resetPasswordSchema, req.body ?? {});
    const member = await queryOne<{ id: string; role: string }>(
      `SELECT "id", "role" FROM "Membership" WHERE "userId" = $1 AND "organizationId" = $2`,
      [userId, req.authUser.orgId]
    );
    if (!member) throw notFound("User does not belong to this organization");
    if (member.role === "OWNER" && req.authUser.role !== "OWNER") {
      throw forbidden("Only an Owner can reset an Owner password");
    }
    const memCount = await queryOne<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM "Membership" WHERE "userId" = $1`, [userId]);
    if ((memCount?.cnt ?? 0) !== 1) throw new Error("Shared user account: password reset must be done by the user directly");
    const tempPassword = body.password?.trim() || generateTempPassword();
    await query(`UPDATE "User" SET "passwordHash" = $1, "updatedAt" = CURRENT_TIMESTAMP WHERE "id" = $2`, [await bcrypt.hash(tempPassword, 12), userId]);
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "USER_PASSWORD_RESET", entityType: "USER", entityId: userId });
    return res.json({ ok: true, password: tempPassword });
  })
);

organizationRouter.get(
  "/chart-of-accounts",
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const orgId = req.authUser.orgId;
    const { page, limit, offset } = parsePagination(q, 500, 500);
    const conds = [`c."organizationId" = $1`];
    const params: unknown[] = [orgId];
    if (q.pnlGroup && q.pnlGroup !== "ALL") {
      params.push(q.pnlGroup);
      conds.push(`c."pnlGroup" = $${params.length}::"PnlGroup"`);
    }
    if (q.search?.trim()) {
      params.push(`%${q.search.trim()}%`);
      const s = `$${params.length}`;
      conds.push(`(c."name" ILIKE ${s} OR COALESCE(c."nameBn",'') ILIKE ${s} OR COALESCE(c."code",'') ILIKE ${s})`);
    }
    const countParams = [...params];
    params.push(limit, offset);

    const [categories, countRow, summaryRow] = await Promise.all([
      query<any>(
        `SELECT c.*, COUNT(e."id")::int AS "usageCount"
         FROM "ExpenseCategory" c
         LEFT JOIN "Expense" e ON e."categoryId" = c."id"
         WHERE ${conds.join(" AND ")}
         GROUP BY c."id"
         ORDER BY c."code" ASC NULLS LAST, c."name" ASC
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params
      ),
      queryOne<{ total: number }>(`SELECT COUNT(*)::int AS total FROM "ExpenseCategory" c WHERE ${conds.join(" AND ")}`, countParams),
      queryOne<{ totalCount: number; directFactoryCount: number; incomeCount: number }>(
        `SELECT COUNT(*)::int AS "totalCount",
                COUNT(*) FILTER (WHERE "pnlGroup" IN ('DIRECT_PRODUCTION', 'FACTORY_OVERHEAD'))::int AS "directFactoryCount",
                COUNT(*) FILTER (WHERE "direction" = 'INCOME')::int AS "incomeCount"
         FROM "ExpenseCategory" WHERE "organizationId" = $1`,
        [orgId]
      ),
    ]);
    return res.json({
      categories: serialize(categories),
      pagination: buildPagination(Number(countRow?.total ?? categories.length), page, limit),
      summary: {
        totalCount: Number(summaryRow?.totalCount ?? 0),
        directFactoryCount: Number(summaryRow?.directFactoryCount ?? 0),
        incomeCount: Number(summaryRow?.incomeCount ?? 0),
      },
    });
  })
);

organizationRouter.post(
  "/chart-of-accounts",
  requirePermissionKey(PERMISSION_KEYS.CATEGORY_MANAGE),
  asyncHandler(async (req, res) => {
    const body = readInput(createExpenseCategorySchema, req.body);
    const dup = await queryOne(`SELECT "id" FROM "ExpenseCategory" WHERE "organizationId" = $1 AND LOWER("name") = LOWER($2) LIMIT 1`, [req.authUser.orgId, body.name]);
    if (dup) throw conflict(`Category "${body.name}" already exists`);
    const cat = await queryOne<any>(
      `INSERT INTO "ExpenseCategory" ("id","organizationId","name","nameBn","code","pnlGroup","direction")
       VALUES ($1,$2,$3,$4,$5,$6::"PnlGroup",$7) RETURNING *`,
      [newId(), req.authUser.orgId, body.name, body.nameBn ?? null, body.code ?? null, body.pnlGroup, body.direction]
    );
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "COA_CREATE", entityType: "EXPENSE_CATEGORY", entityId: cat.id });
    realtime.emitDashboardUpdated({ orgId: req.authUser.orgId, entityType: "CATEGORY", entityId: cat.id, action: "created" });
    return res.status(201).json({ ok: true, category: serialize({ ...cat, usageCount: 0 }) });
  })
);

organizationRouter.patch(
  "/chart-of-accounts/:id",
  requirePermissionKey(PERMISSION_KEYS.CATEGORY_MANAGE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const body = readInput(updateExpenseCategorySchema, req.body);
    const existing = await queryOne(`SELECT "id" FROM "ExpenseCategory" WHERE "id" = $1 AND "organizationId" = $2`, [id, req.authUser.orgId]);
    if (!existing) throw notFound("Category not found");
    const updated = await queryOne(
      `UPDATE "ExpenseCategory"
       SET "name" = COALESCE($1, "name"),
           "nameBn" = CASE WHEN $2::boolean THEN $3 ELSE "nameBn" END,
           "code" = CASE WHEN $4::boolean THEN $5 ELSE "code" END,
           "pnlGroup" = COALESCE($6::"PnlGroup", "pnlGroup"),
           "direction" = COALESCE($7, "direction")
       WHERE "id" = $8
       RETURNING *`,
      [body.name ?? null, body.nameBn !== undefined, body.nameBn ?? null, body.code !== undefined, body.code ?? null, body.pnlGroup ?? null, body.direction ?? null, id]
    );
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "COA_UPDATE", entityType: "EXPENSE_CATEGORY", entityId: id, newJson: body });
    realtime.emitDashboardUpdated({ orgId: req.authUser.orgId, entityType: "CATEGORY", entityId: id, action: "updated" });
    return res.json({ ok: true, category: serialize(updated) });
  })
);

organizationRouter.delete(
  "/chart-of-accounts/:id",
  requirePermissionKey(PERMISSION_KEYS.CATEGORY_MANAGE),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id);
    const existing = await queryOne<{ id: string; name: string; usageCount: number }>(
      `SELECT c."id", c."name", COUNT(e."id")::int AS "usageCount"
       FROM "ExpenseCategory" c
       LEFT JOIN "Expense" e ON e."categoryId" = c."id"
       WHERE c."id" = $1 AND c."organizationId" = $2
       GROUP BY c."id"`,
      [id, req.authUser.orgId]
    );
    if (!existing) throw notFound("Category not found");
    if (Number(existing.usageCount) > 0) {
      throw new AppError(`Cannot delete "${existing.name}" because ${existing.usageCount} expense record(s) use it`, 409, "CATEGORY_IN_USE");
    }
    await query(`DELETE FROM "ExpenseCategory" WHERE "id" = $1`, [id]);
    await audit({ orgId: req.authUser.orgId, actorId: req.authUser.id, action: "COA_DELETE", entityType: "EXPENSE_CATEGORY", entityId: id });
    realtime.emitDashboardUpdated({ orgId: req.authUser.orgId, entityType: "CATEGORY", entityId: id, action: "deleted" });
    return res.json({ ok: true });
  })
);
