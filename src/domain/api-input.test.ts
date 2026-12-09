import { describe, expect, it } from "vitest";
import { paymentInput, readInput, saleInput, transferInput } from "./api-input";

describe("financial API validation", () => {
  it("rejects missing required parties and impossible amounts", () => {
    expect(() => readInput(paymentInput, { payDate: "2026-11-01", direction: "RECEIPT", amount: 100 })).toThrow(/partyId/);
    expect(() => readInput(paymentInput, { partyId: "party", payDate: "2026-11-01", direction: "RECEIPT", amount: -5 })).toThrow(/amount/);
    expect(() => readInput(paymentInput, { partyId: "party", payDate: "2026-11-01", direction: "RECEIPT", amount: Infinity })).toThrow(/amount/);
  });
  it("rejects negative or missing sale line quantities", () => {
    expect(() => readInput(saleInput, { customerId: "party", invoiceDate: "2026-11-01", items: [{ productId: "p", qty: -2, unitCode: "kg", ratePerKg: 30 }] })).toThrow(/qty/);
  });
  it("rejects zero-amount transfers", () => {
    expect(() => readInput(transferInput, { fromAccountId: "a", toAccountId: "b", transferDate: "2026-11-01", amount: 0 })).toThrow(/amount/);
  });
  it("keeps a valid sale payload compatible with the UI", () => {
    const s = readInput(saleInput, { customerId: "party", invoiceDate: "2026-11-01", items: [{ productId: "p", qty: 3, unitCode: "kg", ratePerKg: 52 }], paid: 50 });
    expect(s.items[0].qty).toBe(3);
    expect(s.paid).toBe(50);
  });
});
