import { describe, it, expect } from "vitest";
import request from "supertest";
import { createApp } from "./app";
import { signAccessToken, verifyAccessToken, signRefreshToken, verifyRefreshToken } from "./lib/jwt";
import { businessDate, nonnegativePaisa, positivePaisa } from "./lib/guards";
import { serialize } from "./lib/serialize";

describe("MillBooks Standalone Express Backend", () => {
  const app = createApp();

  it("responds to GET /health", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.framework).toBe("express");
  });

  it("blocks unauthenticated requests to protected v1 routes", async () => {
    for (const url of ["/api/v1/dashboard", "/api/v1/sales", "/api/v1/investors", "/api/v1/users", "/api/v1/backup/download"]) {
      const res = await request(app).get(url);
      expect(res.status).toBe(401);
    }
    const resetRes = await request(app).post("/api/v1/backup/reset").send({});
    expect(resetRes.status).toBe(401);
  });

  it("enforces Owner-only RBAC for Manager JWT", async () => {
    const managerToken = signAccessToken({
      sub: "u-mgr",
      orgId: "org-1",
      role: "MANAGER",
      name: "Manager",
      email: "mgr@millbooks.local",
    });

    for (const url of ["/api/v1/users", "/api/v1/investors", "/api/v1/audit", "/api/v1/reconciliations", "/api/v1/backup/download"]) {
      const res = await request(app).get(url).set("Authorization", `Bearer ${managerToken}`);
      expect(res.status).toBe(403);
    }

    const resetRes = await request(app)
      .post("/api/v1/backup/reset")
      .set("Authorization", `Bearer ${managerToken}`)
      .send({ password: "x", confirmation: "RESET ALL DATA" });
    expect(resetRes.status).toBe(403);
  });

  it("blocks backup and reset while Owner is previewing as Manager", async () => {
    const ownerToken = signAccessToken({
      sub: "u-owner",
      orgId: "org-1",
      role: "OWNER",
      name: "Owner",
      email: "owner@millbooks.local",
    });

    const dlRes = await request(app)
      .get("/api/v1/backup/download")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("Cookie", ["mb_view_as=MANAGER"]);
    expect(dlRes.status).toBe(403);

    const resetRes = await request(app)
      .post("/api/v1/backup/reset")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("Cookie", ["mb_view_as=MANAGER"])
      .send({ password: "x", confirmation: "RESET ALL DATA" });
    expect(resetRes.status).toBe(403);
  });

  it("enforces DELETE confirmation text and Admin password on DELETE endpoints", async () => {
    const ownerToken = signAccessToken({
      sub: "u-owner",
      orgId: "org-1",
      role: "OWNER",
      name: "Owner",
      email: "owner@millbooks.local",
    });

    const missingConfirm = await request(app)
      .delete("/api/v1/expenses/exp-1")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(missingConfirm.status).toBe(400);

    const missingPw = await request(app)
      .delete("/api/v1/expenses/exp-1")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Confirm-Delete", "DELETE");
    expect(missingPw.status).toBe(400);

    const wrongPw = await request(app)
      .delete("/api/v1/expenses/exp-1")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Confirm-Delete", "DELETE")
      .set("X-Admin-Password", "wrong-password");
    expect(wrongPw.status).toBe(403);
  });

  it("signs and verifies JWT tokens + validates guards & serialization", () => {
    const access = signAccessToken({ sub: "u1", orgId: "o1", role: "OWNER", name: "Owner", email: "o@local" });
    expect(verifyAccessToken(access)?.role).toBe("OWNER");
    const refresh = signRefreshToken({ sub: "u1", orgId: "o1" });
    expect(verifyRefreshToken(refresh)?.type).toBe("refresh");

    expect(positivePaisa(25.5)).toBe(2550);
    expect(() => positivePaisa(0)).toThrow();
    expect(nonnegativePaisa(0)).toBe(0);
    expect(businessDate("2026-12-07").toISOString().slice(0, 10)).toBe("2026-12-07");
    expect(serialize({ due: 1200n })).toEqual({ due: 1200 });
  });
});

