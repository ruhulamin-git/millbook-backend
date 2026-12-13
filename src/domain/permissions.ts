export type Role = "OWNER" | "DIRECTOR" | "MANAGER" | "ACCOUNTANT";

export type PrimaryRole = "OWNER" | "MANAGER";
export const PRIMARY_ROLES: readonly PrimaryRole[] = ["OWNER", "MANAGER"];
export const PRIMARY_ROLE_LABELS: Record<PrimaryRole, string> = {
  OWNER: "Owner",
  MANAGER: "Manager",
};

/**
 * Granular module:action permission keys (mirrors the Real Estate RBAC pattern,
 * tailored to MillBooks Flour Mill ERP).
 */
export const PERMISSION_KEYS = {
  // Dashboard
  DASHBOARD_VIEW: "dashboard:view",

  // Directory & Masters
  CUSTOMER_VIEW: "customer:view",
  CUSTOMER_CREATE: "customer:create",
  CUSTOMER_EDIT: "customer:edit",
  CUSTOMER_DELETE: "customer:delete",

  SUPPLIER_VIEW: "supplier:view",
  SUPPLIER_CREATE: "supplier:create",
  SUPPLIER_EDIT: "supplier:edit",
  SUPPLIER_DELETE: "supplier:delete",

  PRODUCT_VIEW: "product:view",
  PRODUCT_CREATE: "product:create",
  PRODUCT_EDIT: "product:edit",
  PRODUCT_DELETE: "product:delete",

  CATEGORY_VIEW: "category:view",
  CATEGORY_MANAGE: "category:manage",

  PRICING_VIEW: "pricing:view",
  PRICING_EDIT_RATE: "pricing:edit_rate",
  PRICING_EDIT_COSTS: "pricing:edit_costs",

  // Mill Operations
  PURCHASE_VIEW: "purchase:view",
  PURCHASE_CREATE: "purchase:create",
  PURCHASE_VOID: "purchase:void",

  PRODUCTION_VIEW: "production:view",
  PRODUCTION_CREATE: "production:create",
  PRODUCTION_EDIT: "production:edit",
  PRODUCTION_DELETE: "production:delete",

  SALE_VIEW: "sale:view",
  SALE_CREATE: "sale:create",
  SALE_VOID: "sale:void",
  SALE_RETURN: "sale:return",
  SALE_RETURN_DELETE: "sale:return_delete",

  STOCK_VIEW: "stock:view",
  STOCK_ADJUST: "stock:adjust",
  STOCKTAKE_VIEW: "stocktake:view",
  STOCKTAKE_CREATE: "stocktake:create",
  STOCKTAKE_APPROVE: "stocktake:approve",
  STOCKTAKE_DELETE: "stocktake:delete",

  // Accounts & Finance
  PAYMENT_VIEW: "payment:view",
  PAYMENT_CREATE: "payment:create",
  PAYMENT_EDIT: "payment:edit",
  PAYMENT_DELETE: "payment:delete",

  EXPENSE_VIEW: "expense:view",
  EXPENSE_CREATE: "expense:create",
  EXPENSE_EDIT: "expense:edit",
  EXPENSE_DELETE: "expense:delete",
  SALARY_MANAGE: "salary:manage",

  ACCOUNT_VIEW: "account:view",
  ACCOUNT_MANAGE: "account:manage",
  ACCOUNT_TRANSFER: "account:transfer",
  ACCOUNT_RECONCILE: "account:reconcile",

  INVESTOR_VIEW: "investor:view",
  INVESTOR_MANAGE: "investor:manage",

  // Governance & Reports
  CLOSING_VIEW: "closing:view",
  CLOSING_SUBMIT: "closing:submit",
  CLOSING_APPROVE: "closing:approve",
  CLOSING_DELETE: "closing:delete",

  CORRECTION_VIEW: "correction:view",
  CORRECTION_CREATE: "correction:create",
  CORRECTION_APPROVE: "correction:approve",

  ALERT_VIEW: "alert:view",
  ALERT_ACK: "alert:ack",

  REPORT_VIEW: "report:view",
  AUDIT_VIEW: "audit:view",

  // System Administration
  ROLE_MANAGE: "role:manage",
  USER_MANAGE: "user:manage",
  SETTINGS_MANAGE: "settings:manage",
} as const;

export type PermissionKey = (typeof PERMISSION_KEYS)[keyof typeof PERMISSION_KEYS];
export const ALL_PERMISSION_KEYS: PermissionKey[] = Object.values(PERMISSION_KEYS);

const P = PERMISSION_KEYS;

export const DEFAULT_MANAGER_PERMISSIONS: PermissionKey[] = [
  P.DASHBOARD_VIEW,
  P.CUSTOMER_VIEW,
  P.CUSTOMER_CREATE,
  P.CUSTOMER_EDIT,
  P.SUPPLIER_VIEW,
  P.SUPPLIER_CREATE,
  P.SUPPLIER_EDIT,
  P.PRODUCT_VIEW,
  P.CATEGORY_VIEW,
  P.PRICING_VIEW,
  P.PRICING_EDIT_RATE,
  P.PURCHASE_VIEW,
  P.PURCHASE_CREATE,
  P.PRODUCTION_VIEW,
  P.PRODUCTION_CREATE,
  P.PRODUCTION_EDIT,
  P.SALE_VIEW,
  P.SALE_CREATE,
  P.SALE_RETURN,
  P.STOCK_VIEW,
  P.STOCKTAKE_VIEW,
  P.STOCKTAKE_CREATE,
  P.PAYMENT_VIEW,
  P.PAYMENT_CREATE,
  P.EXPENSE_VIEW,
  P.EXPENSE_CREATE,
  P.CLOSING_VIEW,
  P.CLOSING_SUBMIT,
  P.CORRECTION_VIEW,
  P.CORRECTION_CREATE,
  P.ALERT_VIEW,
  P.ALERT_ACK,
  P.REPORT_VIEW,
];

export const DEFAULT_ROLE_DEFINITIONS: ReadonlyArray<{
  name: string;
  description: string;
  isSystemDefault: boolean;
  permissions: PermissionKey[];
}> = [
  {
    name: "Owner",
    description: "Full unrestricted control over all mill operations, finance, approvals, roles, and settings.",
    isSystemDefault: true,
    permissions: [...ALL_PERMISSION_KEYS],
  },
  {
    name: "Manager",
    description: "Day-to-day mill operations: purchases, milling, sales, collections, expenses, and daily closing submission.",
    isSystemDefault: true,
    permissions: [...DEFAULT_MANAGER_PERMISSIONS],
  },
  {
    name: "Accountant",
    description: "Financial oversight: collections, expenses, cash/bank accounts, reconciliations, P&L reports, and closing review.",
    isSystemDefault: false,
    permissions: [
      P.DASHBOARD_VIEW,
      P.CUSTOMER_VIEW,
      P.SUPPLIER_VIEW,
      P.PRODUCT_VIEW,
      P.CATEGORY_VIEW,
      P.PRICING_VIEW,
      P.PURCHASE_VIEW,
      P.SALE_VIEW,
      P.STOCK_VIEW,
      P.PAYMENT_VIEW,
      P.PAYMENT_CREATE,
      P.EXPENSE_VIEW,
      P.EXPENSE_CREATE,
      P.ACCOUNT_VIEW,
      P.ACCOUNT_TRANSFER,
      P.ACCOUNT_RECONCILE,
      P.CLOSING_VIEW,
      P.CLOSING_SUBMIT,
      P.CORRECTION_VIEW,
      P.CORRECTION_CREATE,
      P.ALERT_VIEW,
      P.REPORT_VIEW,
    ],
  },
  {
    name: "Store Keeper",
    description: "Inventory and mill floor tracking: wheat receiving, production batches, live stock, and physical stock takes.",
    isSystemDefault: false,
    permissions: [
      P.DASHBOARD_VIEW,
      P.SUPPLIER_VIEW,
      P.PRODUCT_VIEW,
      P.PURCHASE_VIEW,
      P.PURCHASE_CREATE,
      P.PRODUCTION_VIEW,
      P.PRODUCTION_CREATE,
      P.STOCK_VIEW,
      P.STOCKTAKE_VIEW,
      P.STOCKTAKE_CREATE,
      P.ALERT_VIEW,
    ],
  },
  {
    name: "Viewer",
    description: "Read-only executive visibility across dashboards, ledgers, inventory, and reports.",
    isSystemDefault: false,
    permissions: [
      P.DASHBOARD_VIEW,
      P.CUSTOMER_VIEW,
      P.SUPPLIER_VIEW,
      P.PRODUCT_VIEW,
      P.CATEGORY_VIEW,
      P.PRICING_VIEW,
      P.PURCHASE_VIEW,
      P.PRODUCTION_VIEW,
      P.SALE_VIEW,
      P.STOCK_VIEW,
      P.STOCKTAKE_VIEW,
      P.PAYMENT_VIEW,
      P.EXPENSE_VIEW,
      P.CLOSING_VIEW,
      P.ALERT_VIEW,
      P.REPORT_VIEW,
    ],
  },
];

export interface SessionUser {
  id: string;
  role: Role;
  orgId: string;
  boardView?: boolean;
  name?: string;
  email?: string;
  phone?: string | null;
  /** The user's actual role, before any Owner "view as" preview. */
  realRole?: Role;
  /** True when an Owner is previewing as another role. */
  viewingAs?: boolean;
  /** Assigned custom role metadata (if linked). */
  customRoleId?: string | null;
  customRoleName?: string | null;
  /** Effective resolved granular permission keys. */
  permissions?: string[];
}

export function resolveDefaultPermissionsForLegacyRole(role: Role): PermissionKey[] {
  if (role === "OWNER") return [...ALL_PERMISSION_KEYS];
  if (role === "DIRECTOR") {
    return [
      P.DASHBOARD_VIEW,
      P.CUSTOMER_VIEW,
      P.SUPPLIER_VIEW,
      P.PRODUCT_VIEW,
      P.CATEGORY_VIEW,
      P.PRICING_VIEW,
      P.PURCHASE_VIEW,
      P.PRODUCTION_VIEW,
      P.SALE_VIEW,
      P.STOCK_VIEW,
      P.STOCKTAKE_VIEW,
      P.PAYMENT_VIEW,
      P.EXPENSE_VIEW,
      P.CLOSING_VIEW,
      P.ALERT_VIEW,
      P.REPORT_VIEW,
    ];
  }
  return [...DEFAULT_MANAGER_PERMISSIONS];
}

export function getEffectivePermissions(u: SessionUser | null): string[] {
  if (!u) return [];
  if (u.role === "OWNER" && !u.viewingAs) return [...ALL_PERMISSION_KEYS];
  if (Array.isArray(u.permissions)) return u.permissions;
  return resolveDefaultPermissionsForLegacyRole(u.role);
}

export function hasAnyPermission(u: SessionUser | null, required: string | string[]): boolean {
  if (!u) return false;
  if (u.role === "OWNER" && !u.viewingAs) return true;
  const list = Array.isArray(required) ? required : [required];
  if (list.length === 0) return true;
  const set = new Set(getEffectivePermissions(u));
  return list.some((k) => set.has(k));
}

export function isOwner(u: SessionUser | null): boolean {
  return !!u && u.role === "OWNER" && !u.viewingAs;
}

export function isManager(u: SessionUser | null): boolean {
  return !!u && u.role === "MANAGER";
}

/* ------------------------------------------------------------------ */
/* Operational capabilities (permission-aware + backward compatible)   */
/* ------------------------------------------------------------------ */

export function canCreateSale(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.SALE_CREATE);
}
export function canCreatePurchase(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.PURCHASE_CREATE);
}
export function canCreateProduction(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.PRODUCTION_CREATE);
}
export function canCreatePayment(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.PAYMENT_CREATE);
}
export function canCreateExpense(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.EXPENSE_CREATE);
}
export function canRequestCorrection(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.CORRECTION_CREATE);
}
export function canMutate(u: SessionUser | null): boolean {
  if (!u) return false;
  if (u.role === "OWNER" && !u.viewingAs) return true;
  if (u.role === "DIRECTOR") return false;
  if (Array.isArray(u.permissions)) {
    return u.permissions.some(
      (k) =>
        k.endsWith(":create") ||
        k.endsWith(":edit") ||
        k.endsWith(":manage") ||
        k.endsWith(":submit")
    );
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Read access                                                         */
/* ------------------------------------------------------------------ */

export function canViewFinancials(u: SessionUser | null): boolean {
  return hasAnyPermission(u, [P.REPORT_VIEW, P.ACCOUNT_VIEW, P.EXPENSE_VIEW]);
}
export function canViewReports(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.REPORT_VIEW);
}
export function canViewOverheads(u: SessionUser | null): boolean {
  return hasAnyPermission(u, [P.EXPENSE_VIEW, P.SALARY_MANAGE, P.REPORT_VIEW]);
}

/* ------------------------------------------------------------------ */
/* Privileged capabilities (permission-gated)                          */
/* ------------------------------------------------------------------ */

export function canManageUsers(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.USER_MANAGE);
}
export function canManageRoles(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.ROLE_MANAGE);
}
export function canManageSettings(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.SETTINGS_MANAGE);
}
export function canManageCoa(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.CATEGORY_MANAGE);
}
export function canViewAudit(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.AUDIT_VIEW);
}
export function canApproveCorrection(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.CORRECTION_APPROVE);
}
export function canApproveClosing(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.CLOSING_APPROVE);
}
export function canApproveStockTake(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.STOCKTAKE_APPROVE);
}
export function canVoidDocument(u: SessionUser | null): boolean {
  return hasAnyPermission(u, [P.SALE_VOID, P.PURCHASE_VOID]);
}
export function canManageInvestors(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.INVESTOR_MANAGE);
}
export function canViewInvestors(u: SessionUser | null): boolean {
  return hasAnyPermission(u, [P.INVESTOR_VIEW, P.INVESTOR_MANAGE]);
}
export function canReconcile(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.ACCOUNT_RECONCILE);
}
export function canManageAccounts(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.ACCOUNT_MANAGE);
}
export function canManageSalaries(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.SALARY_MANAGE);
}
export function canAdjustStock(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.STOCK_ADJUST);
}
export function canManageOpeningStock(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.STOCK_ADJUST);
}
export function canSyncSheets(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.SETTINGS_MANAGE);
}

/* ------------------------------------------------------------------ */
/* Pricing                                                             */
/* ------------------------------------------------------------------ */

export function canManagePricing(u: SessionUser | null): boolean {
  return hasAnyPermission(u, [P.PRICING_VIEW, P.PRICING_EDIT_RATE, P.PRICING_EDIT_COSTS]);
}
export function canEditPricingCosts(u: SessionUser | null): boolean {
  return hasAnyPermission(u, P.PRICING_EDIT_COSTS);
}

/* ------------------------------------------------------------------ */
/* Investor self-service                                               */
/* ------------------------------------------------------------------ */

export function canViewInvestor(u: SessionUser | null, investorLinkedUserId?: string | null): boolean {
  if (!u) return false;
  if (hasAnyPermission(u, [P.INVESTOR_VIEW, P.INVESTOR_MANAGE])) return true;
  if (u.role === "DIRECTOR" && u.boardView) return true;
  if (investorLinkedUserId && investorLinkedUserId === u.id) return true;
  if (u.role === "ACCOUNTANT") return true;
  return false;
}

export const OWNER_ONLY_PAGES: readonly string[] = [
  "/users",
  "/roles",
  "/settings",
  "/chart-of-accounts",
  "/audit",
  "/investors",
  "/reconciliation",
  "/accounts",
];

export function canOpenPage(u: SessionUser | null, href: string): boolean {
  if (!u) return false;
  if (u.role === "OWNER" && !u.viewingAs) return true;
  const base = href.split("?")[0];
  return !OWNER_ONLY_PAGES.some((page) => base === page || base.startsWith(`${page}/`));
}
