import type { Request, Response, NextFunction } from "express";
import {
  ALL_PERMISSION_KEYS,
  DEFAULT_MANAGER_PERMISSIONS,
  hasAnyPermission,
  resolveDefaultPermissionsForLegacyRole,
  type Role,
  type SessionUser,
} from "../domain/permissions";
import { queryOne } from "../lib/db";
import { ACCESS_COOKIE, VIEW_AS_COOKIE, verifyAccessToken } from "../lib/jwt";
import { forbidden, unauthorized } from "../lib/errors";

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
  }>(
    `SELECT
       m."role", m."boardView", m."customRoleId",
       u."name" AS "userName", u."email" AS "userEmail", u."phone" AS "userPhone",
       u."isActive" AS "userActive", u."deletedAt",
       cr."name" AS "customRoleName", cr."isActive" AS "customRoleActive", cr."permissions" AS "customRolePermissions"
     FROM "Membership" m
     JOIN "User" u ON u."id" = m."userId"
     LEFT JOIN "CustomRole" cr ON cr."id" = m."customRoleId"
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

      let permissions: string[];
      let customRoleName: string | null = row.customRoleName ?? null;

      if (isViewingAs) {
        permissions = [...DEFAULT_MANAGER_PERMISSIONS];
        customRoleName = "Manager (Preview)";
      } else if (effectiveDbRole === "OWNER") {
        permissions = [...ALL_PERMISSION_KEYS];
        customRoleName = row.customRoleName ?? "Owner";
      } else if (row.customRoleId) {
        if (!row.customRoleActive) {
          permissions = [];
        } else {
          permissions = Array.isArray(row.customRolePermissions) ? (row.customRolePermissions as string[]) : [];
        }
      } else {
        permissions = resolveDefaultPermissionsForLegacyRole(effectiveDbRole);
        customRoleName = effectiveDbRole === "MANAGER" ? "Manager" : effectiveDbRole;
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
        customRoleId: row.customRoleId ?? null,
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
