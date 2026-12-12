import { Router, type Response } from "express";
import bcrypt from "bcryptjs";
import { newId, query, queryOne } from "../../lib/db";
import { readInput } from "../../domain/api-input";
import { loginSchema, viewAsSchema } from "../../domain/schemas";
import { ALL_PERMISSION_KEYS, resolveDefaultPermissionsForLegacyRole, type Role } from "../../domain/permissions";
import { env } from "../../config/env";
import { audit } from "../../lib/audit";
import { AppError, asyncHandler, unauthorized } from "../../lib/errors";
import { ACCESS_COOKIE, REFRESH_COOKIE, VIEW_AS_COOKIE, signAccessToken, signRefreshToken, verifyRefreshToken } from "../../lib/jwt";
import { requireAuth, requireRealOwner } from "../../middleware/auth";
import { ensureDefaultRoles } from "../roles/roles.router";

export async function bootstrapOrganization(orgId: string, userId: string): Promise<void> {
  const kgId = newId();
  await query(`INSERT INTO "Unit" ("id","organizationId","code","name","toBaseFactor","isBase") VALUES ($1,$2,'kg','Kilogram',1,true)`, [kgId, orgId]);
  await query(`INSERT INTO "Unit" ("id","organizationId","code","name","toBaseFactor","isBase") VALUES ($1,$2,'bag','50 kg bag',50,false)`, [newId(), orgId]);
  await query(`INSERT INTO "Unit" ("id","organizationId","code","name","toBaseFactor","isBase") VALUES ($1,$2,'ton','Metric ton',1000,false)`, [newId(), orgId]);

  const rawId = newId();
  const finId = newId();
  const byId = newId();
  await query(`INSERT INTO "ProductCategory" ("id","organizationId","name","nameBn") VALUES ($1,$2,'Raw','কাঁচামাল')`, [rawId, orgId]);
  await query(`INSERT INTO "ProductCategory" ("id","organizationId","name","nameBn") VALUES ($1,$2,'Finished','প্রস্তুত পণ্য')`, [finId, orgId]);
  await query(`INSERT INTO "ProductCategory" ("id","organizationId","name","nameBn") VALUES ($1,$2,'By-product','উপজাত')`, [byId, orgId]);

  const products = [
    ["WHEAT", "Wheat", "গম", rawId, "RAW_MATERIAL", 4300, true, false, false],
    ["ATTA", "Atta", "আটা", finId, "FINISHED_GOOD", 6200, false, true, true],
    ["MAIDA", "Maida", "ময়দা", finId, "FINISHED_GOOD", 6600, false, true, true],
    ["SUJI", "Suji", "সুজি", finId, "FINISHED_GOOD", 7000, false, true, true],
    ["BRAN", "Bran / Chokor", "ভুসি", byId, "BY_PRODUCT", 3000, false, true, true],
    ["DUST", "Flour Dust", "ময়দার গুঁড়া", byId, "WASTE", 1200, false, true, true],
  ] as const;

  for (const [code, nameEn, nameBn, catId, type, rate, purchasable, sellable, producible] of products) {
    const pid = newId();
    await query(
      `INSERT INTO "Product" ("id","organizationId","code","nameEn","nameBn","categoryId","type","baseUnitId","bagKg","defaultRatePaisa","purchasable","sellable","producible")
       VALUES ($1,$2,$3,$4,$5,$6,$7::"ProductType",$8,50,$9,$10,$11,$12)`,
      [pid, orgId, code, nameEn, nameBn, catId, type, kgId, rate, purchasable, sellable, producible]
    );
    await query(`INSERT INTO "InventoryBalance" ("organizationId","productId","qtyBaseKg","valuePaisa") VALUES ($1,$2,0,0)`, [orgId, pid]);
  }

  const cats = [
    ["Administrative salaries", "6110", "ADMIN", "EXPENSE"],
    ["Office rent", "6120", "ADMIN", "EXPENSE"],
    ["Office utilities", "6130", "ADMIN", "EXPENSE"],
    ["Professional & audit fees", "6160", "ADMIN", "EXPENSE"],
    ["Sales commission", "6210", "SELLING", "EXPENSE"],
    ["Advertising & promotion", "6220", "SELLING", "EXPENSE"],
    ["Delivery & distribution", "6230", "SELLING", "EXPENSE"],
    ["Factory maintenance", "6310", "FACTORY_OVERHEAD", "EXPENSE"],
    ["Factory utilities", "6300", "FACTORY_OVERHEAD", "EXPENSE"],
    ["Depreciation", "6400", "DEPRECIATION", "EXPENSE"],
    ["Bank charges", "6510", "FINANCE", "EXPENSE"],
    ["Loan interest", "6520", "FINANCE", "EXPENSE"],
    ["Income tax", "9100", "TAX", "EXPENSE"],
    ["Interest income", "7110", "NON_OPERATING_INCOME", "INCOME"],
    ["Other income", "4300", "OTHER_OPERATING_INCOME", "INCOME"],
    ["Direct labor", "5200", "DIRECT_PRODUCTION", "EXPENSE"],
    ["Production electricity", "5300", "DIRECT_PRODUCTION", "EXPENSE"],
    ["Production fuel", "5400", "DIRECT_PRODUCTION", "EXPENSE"],
    ["Packaging materials", "5500", "DIRECT_PRODUCTION", "EXPENSE"],
  ] as const;

  for (const [name, code, group, dir] of cats) {
    await query(
      `INSERT INTO "ExpenseCategory" ("id","organizationId","name","code","pnlGroup","direction") VALUES ($1,$2,$3,$4,$5::"PnlGroup",$6)`,
      [newId(), orgId, name, code, group, dir]
    );
  }

  await query(`INSERT INTO "FinancialAccount" ("id","organizationId","name","type","openingPaisa") VALUES ($1,$2,'Cash in hand','CASH',0)`, [newId(), orgId]);
  await query(`INSERT INTO "FinancialAccount" ("id","organizationId","name","type","openingPaisa") VALUES ($1,$2,'Bank account','BANK',0)`, [newId(), orgId]);

  for (const [key, value] of [
    ["EXTRACTION_MIN", "68"],
    ["EXTRACTION_MAX", "78"],
    ["TAX_RATE_PCT", "15"],
    ["NEGATIVE_STOCK_POLICY", "BLOCK"],
    ["CREDIT_CHECK", "WARN"],
  ]) {
    await query(`INSERT INTO "AppSetting" ("organizationId","key","value") VALUES ($1,$2,$3)`, [orgId, key, value]);
  }

  await ensureDefaultRoles(orgId);
  await audit({ orgId, actorId: userId, action: "ORG_BOOTSTRAP", entityType: "ORG", entityId: orgId });
}

function getCookieBase() {
  return {
    httpOnly: true,
    sameSite: (env.COOKIE_SECURE ? "none" : "lax") as "none" | "lax",
    secure: env.COOKIE_SECURE,
    path: "/",
  };
}

function setAuthCookies(res: Response, accessToken: string, refreshToken: string) {
  const base = getCookieBase();
  res.cookie(ACCESS_COOKIE, accessToken, { ...base, maxAge: 60 * 60 * 1000 });
  res.cookie(REFRESH_COOKIE, refreshToken, { ...base, maxAge: 30 * 24 * 60 * 60 * 1000 });
}

export const authRouter = Router();

authRouter.post(
  "/login",
  asyncHandler(async (req, res) => {
    const body = readInput(loginSchema, req.body);
    const email = body.email.toLowerCase().trim();
    const user = await queryOne<{
      id: string;
      email: string;
      name: string;
      phone: string | null;
      passwordHash: string;
      isActive: boolean;
      deletedAt: Date | null;
    }>(`SELECT "id","email","name","phone","passwordHash","isActive","deletedAt" FROM "User" WHERE "email" = $1 LIMIT 1`, [email]);

    if (!user || !user.isActive || user.deletedAt) throw unauthorized("Invalid email or password");
    const ok = await bcrypt.compare(body.password, user.passwordHash);
    if (!ok) throw unauthorized("Invalid email or password");

    const m = await queryOne<{
      organizationId: string;
      role: Role;
      boardView: boolean;
      customRoleId: string | null;
      orgName: string;
      customRoleName: string | null;
      customRoleActive: boolean | null;
      customRolePermissions: unknown;
      managerRoleId: string | null;
      managerRoleName: string | null;
      managerRoleActive: boolean | null;
      managerRolePermissions: unknown;
    }>(
      `SELECT m."organizationId", m."role", m."boardView", m."customRoleId",
              o."name" AS "orgName",
              cr."name" AS "customRoleName", cr."isActive" AS "customRoleActive", cr."permissions" AS "customRolePermissions",
              mcr."id" AS "managerRoleId", mcr."name" AS "managerRoleName",
              mcr."isActive" AS "managerRoleActive", mcr."permissions" AS "managerRolePermissions"
       FROM "Membership" m
       JOIN "Organization" o ON o."id" = m."organizationId"
       LEFT JOIN "CustomRole" cr ON cr."id" = m."customRoleId"
       LEFT JOIN "CustomRole" mcr
         ON mcr."organizationId" = m."organizationId"
        AND LOWER(mcr."name") = 'manager'
       WHERE m."userId" = $1
       ORDER BY m."createdAt" ASC
       LIMIT 1`,
      [user.id]
    );
    if (!m) throw new AppError("Account has no organization membership", 403, "NO_ORG");

    const permissions =
      m.role === "OWNER"
        ? [...ALL_PERMISSION_KEYS]
        : m.customRoleId
          ? m.customRoleActive && Array.isArray(m.customRolePermissions)
            ? (m.customRolePermissions as string[])
            : []
          : m.role === "MANAGER" && m.managerRoleId
            ? m.managerRoleActive && Array.isArray(m.managerRolePermissions)
              ? (m.managerRolePermissions as string[])
              : []
            : resolveDefaultPermissionsForLegacyRole(m.role);

    const accessToken = signAccessToken({
      sub: user.id,
      orgId: m.organizationId,
      role: m.role,
      boardView: m.boardView,
      name: user.name,
      email: user.email,
    });
    const refreshToken = signRefreshToken({ sub: user.id, orgId: m.organizationId });

    await audit({
      orgId: m.organizationId,
      actorId: user.id,
      actorRole: m.role,
      action: "LOGIN",
      entityType: "USER",
      entityId: user.id,
      ip: req.ip,
      userAgent: req.headers["user-agent"],
    });

    setAuthCookies(res, accessToken, refreshToken);
    res.clearCookie(VIEW_AS_COOKIE, getCookieBase());
    return res.json({
      ok: true,
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        phone: user.phone,
        role: m.role,
        customRoleId: m.customRoleId ?? null,
        customRoleName: m.customRoleName ?? (m.role === "OWNER" ? "Owner" : "Manager"),
        permissions,
        orgId: m.organizationId,
        orgName: m.orgName,
        boardView: m.boardView,
      },
    });
  })
);

authRouter.post(
  "/refresh",
  asyncHandler(async (req, res) => {
    const bodyToken = typeof req.body?.refreshToken === "string" ? req.body.refreshToken.trim() : "";
    const token = req.cookies?.[REFRESH_COOKIE] || bodyToken;
    if (!token) throw unauthorized("Refresh token missing");
    const decoded = verifyRefreshToken(token);
    if (!decoded) throw unauthorized("Invalid or expired refresh token");

    const row = await queryOne<{
      id: string;
      email: string;
      name: string;
      isActive: boolean;
      deletedAt: Date | null;
      role: Role;
      boardView: boolean;
      organizationId: string;
      orgName: string;
    }>(
      `SELECT u."id", u."email", u."name", u."isActive", u."deletedAt",
              m."role", m."boardView", m."organizationId", o."name" AS "orgName"
       FROM "User" u
       JOIN "Membership" m ON m."userId" = u."id" AND m."organizationId" = $2
       JOIN "Organization" o ON o."id" = m."organizationId"
       WHERE u."id" = $1
       LIMIT 1`,
      [decoded.sub, decoded.orgId]
    );
    if (!row || !row.isActive || row.deletedAt) throw unauthorized("Account disabled or membership removed");

    const accessToken = signAccessToken({
      sub: row.id,
      orgId: row.organizationId,
      role: row.role,
      boardView: row.boardView,
      name: row.name,
      email: row.email,
    });
    const nextRefresh = signRefreshToken({ sub: row.id, orgId: row.organizationId });
    setAuthCookies(res, accessToken, nextRefresh);
    return res.json({
      ok: true,
      accessToken,
      refreshToken: nextRefresh,
      user: {
        id: row.id,
        email: row.email,
        name: row.name,
        role: row.role,
        orgId: row.organizationId,
        orgName: row.orgName,
        boardView: row.boardView,
      },
    });
  })
);

authRouter.post("/logout", (_req, res) => {
  const base = getCookieBase();
  res.clearCookie(ACCESS_COOKIE, base);
  res.clearCookie(REFRESH_COOKIE, base);
  res.clearCookie(VIEW_AS_COOKIE, base);
  return res.json({ ok: true });
});

authRouter.get(
  "/me",
  requireAuth,
  asyncHandler(async (req, res) => {
    const org = await queryOne<{ id: string; name: string; address: string | null; phone: string | null }>(
      `SELECT "id", "name", "address", "phone" FROM "Organization" WHERE "id" = $1 LIMIT 1`,
      [req.authUser.orgId]
    );
    res.setHeader("Cache-Control", "no-store");
    return res.json({
      user: { ...req.authUser, orgName: org?.name ?? "MillBooks" },
      organization: org,
    });
  })
);

authRouter.post(
  "/view-as",
  requireRealOwner,
  asyncHandler(async (req, res) => {
    const body = readInput(viewAsSchema, req.body);
    if (!body.role || body.role === "CLEAR" || body.role === "OWNER") {
      res.clearCookie(VIEW_AS_COOKIE, getCookieBase());
      return res.json({ ok: true, viewingAs: false, role: "OWNER" });
    }
    res.cookie(VIEW_AS_COOKIE, body.role, {
      ...getCookieBase(),
      maxAge: 8 * 60 * 60 * 1000,
    });
    return res.json({ ok: true, viewingAs: true, role: body.role });
  })
);
