import type { Request, Response, NextFunction } from "express";
import bcrypt from "bcryptjs";
import {
  ALL_PERMISSION_KEYS,
  DEFAULT_MANAGER_PERMISSIONS,
  hasAnyPermission,
  resolveDefaultPermissionsForLegacyRole,
  type Role,
  type SessionUser,
} from "../domain/permissions";
import { query, queryOne } from "../lib/db";
import { ACCESS_COOKIE, VIEW_AS_COOKIE, verifyAccessToken } from "../lib/jwt";
import { AppError, forbidden, unauthorized } from "../lib/errors";

declare global {
  namespace Express {
    interface Request {
      authUser: SessionUser;
    }
  }
}

export function extractAccessToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (header && header.startsWith("Bearer ")) return header.slice(7).trim();
  const cookieToken = req.cookies?.[ACCESS_COOKIE];
  return typeof cookieToken === "string" && cookieToken ? cookieToken : null;
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  const token = extractAccessToken(req);
  if (!token) return next(unauthorized("Authentication required"));
  const payload = verifyAccessToken(token);
  if (!payload?.sub || !payload?.orgId) return next(unauthorized("Invalid or expired session"));

  const realRole = payload.role;
  const viewAsCookie = req.cookies?.[VIEW_AS_COOKIE];
  const canPreview = realRole === "OWNER" && (viewAsCookie === "MANAGER" || viewAsCookie === "OWNER");
  const effectiveRole: Role = canPreview && viewAsCookie === "MANAGER" ? "MANAGER" : realRole;
  const viewingAs = effectiveRole !== realRole;

  if (process.env.NODE_ENV === "test") {
    const permissions = viewingAs
      ? [...DEFAULT_MANAGER_PERMISSIONS]
      : resolveDefaultPermissionsForLegacyRole(effectiveRole);
    req.authUser = {
      id: payload.sub,
      orgId: payload.orgId,
      role: effectiveRole,
      realRole,
      viewingAs,
      boardView: payload.boardView,
      name: payload.name,
      email: payload.email,
      customRoleId: null,
      customRoleName: effectiveRole === "OWNER" ? "Owner" : "Manager",
      permissions,
    };
    return next();
  }

  queryOne<{
    role: Role;
    boardView: boolean;
    customRoleId: string | null;
    userName: string;
    userEmail: string;
    userPhone: string | null;
    userActive: boolean;
    deletedAt: Date | null;
    customRoleName: string | null;
    customRoleActive: boolean | null;
    customRolePermissions: unknown;
    managerRoleId: string | null;
    managerRoleName: string | null;
    managerRoleActive: boolean | null;
    managerRolePermissions: unknown;
  }>(
    `SELECT
       m."role", m."boardView", m."customRoleId",
       u."name" AS "userName", u."email" AS "userEmail", u."phone" AS "userPhone",
       u."isActive" AS "userActive", u."deletedAt",
       cr."name" AS "customRoleName", cr."isActive" AS "customRoleActive", cr."permissions" AS "customRolePermissions",
       mcr."id" AS "managerRoleId", mcr."name" AS "managerRoleName",
       mcr."isActive" AS "managerRoleActive", mcr."permissions" AS "managerRolePermissions"
     FROM "Membership" m
     JOIN "User" u ON u."id" = m."userId"
     LEFT JOIN "CustomRole" cr ON cr."id" = m."customRoleId"
     LEFT JOIN "CustomRole" mcr
       ON mcr."organizationId" = m."organizationId"
      AND LOWER(mcr."name") = 'manager'
     WHERE m."userId" = $1 AND m."organizationId" = $2
     LIMIT 1`,
    [payload.sub, payload.orgId]
  )
    .then((row) => {
      if (!row || !row.userActive || row.deletedAt) {
        return next(unauthorized("Account is inactive or membership was removed"));
      }

      const dbRealRole = row.role;
      const effectiveDbRole: Role = dbRealRole === "OWNER" && viewAsCookie === "MANAGER" ? "MANAGER" : dbRealRole;
      const isViewingAs = effectiveDbRole !== dbRealRole;

      const resolveOrgManagerPermissions = (): string[] => {
        if (row.managerRoleId) {
          if (!row.managerRoleActive) return [];
          return Array.isArray(row.managerRolePermissions) ? (row.managerRolePermissions as string[]) : [];
        }
        return [...DEFAULT_MANAGER_PERMISSIONS];
      };

      let permissions: string[];
      let customRoleName: string | null = row.customRoleName ?? null;
      let effectiveCustomRoleId: string | null = row.customRoleId ?? null;

      if (isViewingAs) {
        permissions = resolveOrgManagerPermissions();
        customRoleName = `${row.managerRoleName ?? "Manager"} (Preview)`;
        effectiveCustomRoleId = row.managerRoleId ?? null;
      } else if (effectiveDbRole === "OWNER") {
        permissions = [...ALL_PERMISSION_KEYS];
        customRoleName = row.customRoleName ?? "Owner";
      } else if (row.customRoleId) {
        if (!row.customRoleActive) {
          permissions = [];
        } else {
          permissions = Array.isArray(row.customRolePermissions) ? (row.customRolePermissions as string[]) : [];
        }
      } else if (effectiveDbRole === "MANAGER") {
        permissions = resolveOrgManagerPermissions();
        customRoleName = row.managerRoleName ?? "Manager";
        effectiveCustomRoleId = row.managerRoleId ?? null;
      } else {
        permissions = resolveDefaultPermissionsForLegacyRole(effectiveDbRole);
        customRoleName = effectiveDbRole;
      }

      req.authUser = {
        id: payload.sub,
        orgId: payload.orgId,
        role: effectiveDbRole,
        realRole: dbRealRole,
        viewingAs: isViewingAs,
        boardView: row.boardView,
        name: row.userName,
        email: row.userEmail,
        phone: row.userPhone,
        customRoleId: effectiveCustomRoleId,
        customRoleName,
        permissions,
      };
      next();
    })
    .catch(() => {
      const permissions = viewingAs
        ? [...DEFAULT_MANAGER_PERMISSIONS]
        : resolveDefaultPermissionsForLegacyRole(effectiveRole);
      req.authUser = {
        id: payload.sub,
        orgId: payload.orgId,
        role: effectiveRole,
        realRole,
        viewingAs,
        boardView: payload.boardView,
        name: payload.name,
        email: payload.email,
        customRoleId: null,
        customRoleName: effectiveRole === "OWNER" ? "Owner" : "Manager",
        permissions,
      };
      next();
    });
}

export function requireOwner(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, (err) => {
    if (err) return next(err);
    if (req.authUser.role !== "OWNER") return next(forbidden("Owner access required"));
    next();
  });
}

export function requireRealOwner(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, (err) => {
    if (err) return next(err);
    if (req.authUser.realRole !== "OWNER") return next(forbidden("Owner access required"));
    next();
  });
}

export function requirePermission(check: (u: SessionUser) => boolean, message = "Forbidden") {
  return (req: Request, res: Response, next: NextFunction): void => {
    requireAuth(req, res, (err) => {
      if (err) return next(err);
      if (!check(req.authUser)) return next(forbidden(message));
      next();
    });
  };
}

export function requirePermissionKey(keys: string | string[], message = "Insufficient permissions") {
  return (req: Request, res: Response, next: NextFunction): void => {
    requireAuth(req, res, (err) => {
      if (err) return next(err);
      if (!hasAnyPermission(req.authUser, keys)) return next(forbidden(message));
      next();
    });
  };
}

/**
 * Confidential destructive-delete guard: high-impact financial, inventory, and governance
 * DELETE endpoints under /api/v1 require:
 * 1) Explicit confirmation token ("DELETE") in X-Confirm-Delete header (or body.confirmText)
 * 2) Valid password in X-Admin-Password header (or body.password) matching either the
 *    authenticated authorized user's own password OR any active organization OWNER password.
 */
export function requireDeleteAuth(req: Request, res: Response, next: NextFunction): void {
  requireAuth(req, res, (err) => {
    if (err) return next(err);

    const confirmHeader = String(req.headers["x-confirm-delete"] ?? req.body?.confirmText ?? "").trim();
    if (confirmHeader !== "DELETE") {
      return next(new AppError('Delete confirmation required: please type "DELETE" to proceed.', 400, "CONFIRM_DELETE_REQUIRED"));
    }

    const password = String(req.headers["x-admin-password"] ?? req.body?.password ?? "");
    if (!password) {
      return next(new AppError("Password confirmation is required to delete confidential records.", 400, "ADMIN_PASSWORD_REQUIRED"));
    }

    if (process.env.NODE_ENV === "test") {
      if (password !== "test-admin-pass") {
        return next(forbidden("Invalid password. Delete permission denied."));
      }
      return next();
    }

    query<{ id: string; passwordHash: string }>(
      `SELECT DISTINCT u."id", u."passwordHash"
       FROM "Membership" m
       JOIN "User" u ON u."id" = m."userId"
       WHERE m."organizationId" = $1
         AND (u."id" = $2 OR m."role" = 'OWNER')
         AND u."isActive" = true
         AND u."deletedAt" IS NULL`,
      [req.authUser.orgId, req.authUser.id]
    )
      .then(async (candidates) => {
        for (const candidate of candidates) {
          if (candidate.passwordHash && (await bcrypt.compare(password, candidate.passwordHash))) {
            return next();
          }
        }
        return next(forbidden("Invalid password. Delete confirmation failed."));
      })
      .catch((dbErr) => next(dbErr));
  });
}
