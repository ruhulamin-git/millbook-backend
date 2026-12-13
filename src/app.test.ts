import { describe, it, expect } from "vitest";
import request from "supertest";
import { createApp } from "./app";
import { signAccessToken, verifyAccessToken, signRefreshToken, verifyRefreshToken } from "./lib/jwt";
import { businessDate, nonnegativePaisa, positivePaisa } from "./lib/guards";
import { serialize } from "./lib/serialize";
import { generatePaymentReceiptPdf, generateSalesInvoicePdf } from "./lib/pdf";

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

    // Case-insensitive path guard prevents /api/v1/Expenses/... bypass
    const mixedCaseBypass = await request(app)
      .delete("/api/v1/Expenses/exp-1")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(mixedCaseBypass.status).toBe(400);
    expect(mixedCaseBypass.body.code).toBe("CONFIRM_DELETE_REQUIRED");

    // Audit log delete is strictly Owner-only + DELETE/password gated
    const managerToken = signAccessToken({
      sub: "u-mgr",
      orgId: "org-1",
      role: "MANAGER",
      name: "Manager",
      email: "mgr@millbooks.local",
    });
    const mgrAuditDel = await request(app)
      .delete("/api/v1/audit?olderThanDays=90")
      .set("Authorization", `Bearer ${managerToken}`);
    expect(mgrAuditDel.status).toBe(403);

    const previewAuditDel = await request(app)
      .delete("/api/v1/audit/log-1")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("Cookie", ["mb_view_as=MANAGER"]);
    expect(previewAuditDel.status).toBe(403);

    const ownerAuditNoConfirm = await request(app)
      .delete("/api/v1/audit?olderThanDays=90")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(ownerAuditNoConfirm.status).toBe(400);
    expect(ownerAuditNoConfirm.body.code).toBe("CONFIRM_DELETE_REQUIRED");

    const ownerAuditWrongPw = await request(app)
      .delete("/api/v1/audit/log-1")
      .set("Authorization", `Bearer ${ownerToken}`)
      .set("X-Confirm-Delete", "DELETE")
      .set("X-Admin-Password", "wrong-password");
    expect(ownerAuditWrongPw.status).toBe(403);
  });

  it("generates valid PDF documents with Bengali Unicode text without crashing", async () => {
    const invPdf = await generateSalesInvoicePdf({
      org: { name: "Padma Agro Flour Mills", address: "Dhaka, Bangladesh", phone: "01700000000" },
      sale: {
        invoiceNo: "INV-2026-BN01",
        invoiceDate: "2026-12-13",
        status: "FINAL",
        customerName: "বিসমিল্লাহ বেকারি",
        customerPhone: "01711223344",
        customerAddress: "ঢাকা-১২০৫",
        subtotalPaisa: 3000000,
        discountPaisa: 0,
        totalPaisa: 3000000,
        paidPaisa: 3000000,
        duePaisa: 0,
        notes: "ধন্যবাদ — নগদ পরিশোধিত",
      },
      items: [{ nameEn: "সুপার ময়দা (Super Maida)", code: "MAIDA_SUP", qty: 10, unitCode: "bag", baseKg: 500, ratePerKgPaisa: 6000, lineTotalPaisa: 3000000 }],
    });
    expect(invPdf.subarray(0, 5).toString("utf8")).toBe("%PDF-");
    expect(invPdf.length).toBeGreaterThan(2000);

    const rcptPdf = await generatePaymentReceiptPdf({
      org: { name: "Padma Agro Flour Mills", address: "Dhaka, Bangladesh", phone: "01700000000" },
      payment: {
        id: "pay-bn-1",
        payDate: "2026-12-13",
        direction: "RECEIPT",
        partyName: "হাজী সেলিম ট্রেডার্স",
        partyCode: "CUST-009",
        partyPhone: "01811223344",
        method: "Cash",
        amountPaisa: 12500000,
        reference: "রশিদ-০১",
        notes: "বকেয়া পরিশোধ",
        allocations: [{ docNo: "INV-2026-BN01", amountPaisa: 12500000 }],
      },
    });
    expect(rcptPdf.subarray(0, 5).toString("utf8")).toBe("%PDF-");
    expect(rcptPdf.length).toBeGreaterThan(2000);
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

