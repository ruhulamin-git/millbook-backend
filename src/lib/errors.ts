import type { Request, Response, NextFunction } from "express";
import { safeMessage } from "../domain/errors";

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(message: string, statusCode = 400, code = "BAD_REQUEST") {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export const unauthorized = (message = "Unauthorized") => new AppError(message, 401, "UNAUTHORIZED");
export const forbidden = (message = "Forbidden") => new AppError(message, 403, "FORBIDDEN");
export const notFound = (message = "Not found") => new AppError(message, 404, "NOT_FOUND");
export const conflict = (message = "Conflict") => new AppError(message, 409, "CONFLICT");

export type AsyncRoute = (req: Request, res: Response, next: NextFunction) => Promise<unknown>;

export function asyncHandler(fn: AsyncRoute) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function errorMiddleware(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({ error: err.message, code: err.code });
  }
  const msg = safeMessage(err);
  return res.status(400).json({ error: msg, code: "ERROR" });
}

