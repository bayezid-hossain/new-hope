import assert from "node:assert/strict";
import { entryInput } from "../modules/money/server/schemas";

const date = "2027-01-05T06:00:00.000Z";
// Broiler sale: no bank fields needed.
const sale = entryInput.safeParse({ purpose: "broiler_sale", entryDate: date, saleEventIds: ["s1"], orderNo: "", note: "" });
assert.ok(sale.success, JSON.stringify(sale.error?.issues));
assert.equal((sale.data as any).bankCode, undefined);
// Deposit: needs a bank and a positive amount.
assert.equal(entryInput.safeParse({ purpose: "deposit", entryDate: date, amount: 5000 }).success, false);
const dep = entryInput.safeParse({ purpose: "deposit", entryDate: date, amount: 5000, bankCode: "DBBL" });
assert.ok(dep.success, JSON.stringify(dep.error?.issues));
assert.equal(entryInput.safeParse({ purpose: "deposit", entryDate: date, amount: 0, bankCode: "DBBL" }).success, false);
// From bank still needs a bank note for deposit and security money.
assert.equal(entryInput.safeParse({ purpose: "deposit", entryDate: date, amount: 1, bankCode: "DBBL", fromBankCode: "BRAC" }).success, false);
assert.equal(entryInput.safeParse({ purpose: "security_money", entryDate: date, amount: 1, bankCode: "DBBL", fromBankCode: "BRAC", bankNote: "NPSB" }).success, true);
console.log("money entry input checks passed");
