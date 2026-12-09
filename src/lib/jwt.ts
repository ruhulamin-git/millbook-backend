import jwt from "jsonwebtoken";
import type { Role } from "../domain/permissions";
import { env } from "../config/env";

export interface AccessTokenPayload {
  sub: string;
  orgId: string;
  role: Role;
  boardView?: boolean;
  name: string;
  email: string;
}

export interface RefreshTokenPayload {
  sub: string;
  orgId: string;
  type: "refresh";
}

export const ACCESS_COOKIE = "mb_access";
export const REFRESH_COOKIE = "mb_refresh";
export const VIEW_AS_COOKIE = "mb_view_as";

export function signAccessToken(payload: AccessTokenPayload): string {
  return jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_TTL as jwt.SignOptions["expiresIn"],
  });
}

export function signRefreshToken(payload: Omit<RefreshTokenPayload, "type">): string {
  return jwt.sign({ ...payload, type: "refresh" }, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_TTL as jwt.SignOptions["expiresIn"],
  });
}

export function verifyAccessToken(token: string): AccessTokenPayload | null {
  try {
    return jwt.verify(token, env.JWT_ACCESS_SECRET) as AccessTokenPayload;
  } catch {
    return null;
  }
}

export function verifyRefreshToken(token: string): RefreshTokenPayload | null {
  try {
    const decoded = jwt.verify(token, env.JWT_REFRESH_SECRET) as RefreshTokenPayload;
    if (decoded.type !== "refresh") return null;
    return decoded;
  } catch {
    return null;
  }
}

