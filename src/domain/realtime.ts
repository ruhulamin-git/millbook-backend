export type RealtimeEntityType =
  | "SALE"
  | "PURCHASE"
  | "PRODUCTION"
  | "PAYMENT"
  | "EXPENSE"
  | "STOCK"
  | "STOCKTAKE"
  | "CLOSING"
  | "CORRECTION"
  | "INVESTOR"
  | "PAYOUT"
  | "ALERT"
  | "NOTIFICATION"
  | "PARTY"
  | "PRODUCT"
  | "CATEGORY"
  | "ACCOUNT"
  | "ROLE"
  | "USER"
  | "SETTINGS";

export interface DashboardUpdatedPayload {
  orgId: string;
  entityType: RealtimeEntityType;
  entityId?: string;
  action: "created" | "updated" | "voided" | "approved" | "rejected" | "deleted";
  timestamp: string;
}

export interface StockUpdatedPayload {
  orgId: string;
  productIds: string[];
  reason: string;
  timestamp: string;
}

export interface ApprovalEventPayload {
  orgId: string;
  kind: "CLOSING" | "CORRECTION" | "STOCKTAKE";
  entityId: string;
  status: "PENDING" | "SUBMITTED" | "APPROVED" | "REJECTED" | "REOPENED";
  actorName?: string;
  summary?: string;
  timestamp: string;
}

export interface AlertEventPayload {
  orgId: string;
  alertId: string;
  type: string;
  severity: "INFO" | "WARNING" | "CRITICAL";
  title: string;
  message: string;
  timestamp: string;
}

export interface NotificationEventPayload {
  orgId: string;
  userId: string;
  notificationId: string;
  title: string;
  body?: string | null;
  timestamp: string;
}

export interface ClosingLockPayload {
  orgId: string;
  businessDate: string;
  status: "SUBMITTED" | "APPROVED" | "REJECTED" | "REOPENED";
  timestamp: string;
}

export interface RoleUpdatedPayload {
  orgId: string;
  roleId?: string;
  action: "created" | "updated" | "permissions_updated" | "status_updated" | "deleted" | "user_role_changed";
  timestamp: string;
}

export interface ServerToClientEvents {
  "dashboard:updated": (payload: DashboardUpdatedPayload) => void;
  "stock:updated": (payload: StockUpdatedPayload) => void;
  "approval:pending": (payload: ApprovalEventPayload) => void;
  "approval:decided": (payload: ApprovalEventPayload) => void;
  "alert:created": (payload: AlertEventPayload) => void;
  "alert:acknowledged": (payload: { orgId: string; alertId: string; timestamp: string }) => void;
  "notification:new": (payload: NotificationEventPayload) => void;
  "closing:updated": (payload: ClosingLockPayload) => void;
  "role:updated": (payload: RoleUpdatedPayload) => void;
}

export interface ClientToServerEvents {
  ping: (cb?: (ack: { ok: true; serverTime: string }) => void) => void;
}

export const REALTIME_ROOMS = {
  org: (orgId: string) => `org:${orgId}`,
  orgOwners: (orgId: string) => `org:${orgId}:OWNER`,
  user: (userId: string) => `user:${userId}`,
} as const;
