import type { Server as HttpServer } from "http";
import { Server } from "socket.io";
import {
  REALTIME_ROOMS,
  type AlertEventPayload,
  type ApprovalEventPayload,
  type ClientToServerEvents,
  type ClosingLockPayload,
  type DashboardUpdatedPayload,
  type NotificationEventPayload,
  type RoleUpdatedPayload,
  type ServerToClientEvents,
  type StockUpdatedPayload,
} from "../domain/realtime";
import { env } from "../config/env";
import { ACCESS_COOKIE, verifyAccessToken, type AccessTokenPayload } from "../lib/jwt";

type TypedSocketServer = Server<ClientToServerEvents, ServerToClientEvents>;

function parseCookieHeader(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = decodeURIComponent(part.slice(idx + 1).trim());
    if (k) out[k] = v;
  }
  return out;
}

class RealtimeHub {
  private io: TypedSocketServer | null = null;

  attach(httpServer: HttpServer): TypedSocketServer {
    const io: TypedSocketServer = new Server(httpServer, {
      cors: {
        origin: env.corsOriginsList,
        credentials: true,
      },
      transports: ["websocket", "polling"],
    });

    io.use((socket, next) => {
      const authToken =
        (typeof socket.handshake.auth?.token === "string" && socket.handshake.auth.token) ||
        (typeof socket.handshake.headers.authorization === "string" &&
          socket.handshake.headers.authorization.startsWith("Bearer ") &&
          socket.handshake.headers.authorization.slice(7)) ||
        parseCookieHeader(socket.handshake.headers.cookie)[ACCESS_COOKIE];

      if (!authToken) return next(new Error("Unauthorized"));
      const user = verifyAccessToken(authToken);
      if (!user?.sub || !user?.orgId) return next(new Error("Invalid token"));

      socket.data.user = user;
      return next();
    });

    io.on("connection", (socket) => {
      const user = socket.data.user as AccessTokenPayload;
      socket.join(REALTIME_ROOMS.org(user.orgId));
      socket.join(REALTIME_ROOMS.user(user.sub));
      if (user.role === "OWNER") socket.join(REALTIME_ROOMS.orgOwners(user.orgId));

      socket.on("ping", (cb) => cb?.({ ok: true, serverTime: new Date().toISOString() }));
    });

    this.io = io;
    return io;
  }

  async close(): Promise<void> {
    if (!this.io) return;
    await this.io.close();
    this.io = null;
  }

  emitDashboardUpdated(payload: Omit<DashboardUpdatedPayload, "timestamp">) {
    this.io?.to(REALTIME_ROOMS.org(payload.orgId)).emit("dashboard:updated", { ...payload, timestamp: new Date().toISOString() });
  }
  emitStockUpdated(payload: Omit<StockUpdatedPayload, "timestamp">) {
    this.io?.to(REALTIME_ROOMS.org(payload.orgId)).emit("stock:updated", { ...payload, timestamp: new Date().toISOString() });
  }
  emitApprovalPending(payload: Omit<ApprovalEventPayload, "timestamp">) {
    this.io?.to(REALTIME_ROOMS.orgOwners(payload.orgId)).emit("approval:pending", { ...payload, timestamp: new Date().toISOString() });
  }
  emitApprovalDecided(payload: Omit<ApprovalEventPayload, "timestamp">) {
    this.io?.to(REALTIME_ROOMS.org(payload.orgId)).emit("approval:decided", { ...payload, timestamp: new Date().toISOString() });
  }
  emitAlertCreated(payload: Omit<AlertEventPayload, "timestamp">) {
    this.io?.to(REALTIME_ROOMS.orgOwners(payload.orgId)).emit("alert:created", { ...payload, timestamp: new Date().toISOString() });
  }
  emitAlertAcknowledged(orgId: string, alertId: string) {
    this.io?.to(REALTIME_ROOMS.org(orgId)).emit("alert:acknowledged", { orgId, alertId, timestamp: new Date().toISOString() });
  }
  emitNotification(payload: Omit<NotificationEventPayload, "timestamp">) {
    this.io?.to(REALTIME_ROOMS.user(payload.userId)).emit("notification:new", { ...payload, timestamp: new Date().toISOString() });
  }
  emitClosingUpdated(payload: Omit<ClosingLockPayload, "timestamp">) {
    this.io?.to(REALTIME_ROOMS.org(payload.orgId)).emit("closing:updated", { ...payload, timestamp: new Date().toISOString() });
  }
  emitRoleUpdated(payload: Omit<RoleUpdatedPayload, "timestamp">) {
    this.io?.to(REALTIME_ROOMS.org(payload.orgId)).emit("role:updated", { ...payload, timestamp: new Date().toISOString() });
  }
}

export const realtime = new RealtimeHub();

