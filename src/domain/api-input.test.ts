import { describe, expect, it } from "vitest";
import { investorCreateInput, investorUpdateInput, paymentInput, readInput, saleInput, transferInput } from "./api-input";
import { createPartySchema, updatePartySchema } from "./schemas";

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
  it("enforces exact 11-digit phone validation on customers, suppliers, and investors", () => {
    expect(readInput(createPartySchema, { name: "Rahim Traders", type: "CUSTOMER", phone: "01712345678" }).phone).toBe("01712345678");
    expect(readInput(createPartySchema, { name: "No Phone", type: "SUPPLIER", phone: "" }).phone).toBeUndefined();
    expect(() => readInput(createPartySchema, { name: "Bad Short", type: "CUSTOMER", phone: "0171234567" })).toThrow(/11 digits/);
    expect(() => readInput(createPartySchema, { name: "Bad Long", type: "SUPPLIER", phone: "017123456789" })).toThrow(/11 digits/);
    expect(() => readInput(createPartySchema, { name: "Bad Chars", type: "CUSTOMER", phone: "01712-34567" })).toThrow(/11 digits/);
    expect(readInput(updatePartySchema, { phone: null }).phone).toBeNull();
    expect(readInput(updatePartySchema, { phone: "" }).phone).toBeNull();

    expect(readInput(investorCreateInput, { name: "Karim Partner", phone: "01812345678" }).phone).toBe("01812345678");
    expect(() => readInput(investorCreateInput, { name: "Karim Partner", phone: "018123" })).toThrow(/11 digits/);
    expect(readInput(investorUpdateInput, { name: "Karim Updated", phone: "01912345678", status: "ACTIVE" }).phone).toBe("01912345678");
    expect(readInput(investorUpdateInput, { phone: "" }).phone).toBeNull();
    expect(() => readInput(investorUpdateInput, { phone: "12345" })).toThrow(/11 digits/);
  });
});
