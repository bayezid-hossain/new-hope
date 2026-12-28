import assert from "node:assert/strict";
import {
    saleValue, entryAmount, signedAmount, computeLedger, canAskDoc, buildStatement,
    type LedgerEntry,
} from "../modules/money/lib/ledger";

// saleValue: selected report wins, else the event's own figures.
assert.deepEqual(saleValue({ totalWeight: "1000", totalAmount: "80000" }, { totalWeight: "1250", totalAmount: "100000" }), { kg: 1250, amount: 100000 });
assert.deepEqual(saleValue({ totalWeight: "640", totalAmount: "51200" }, null), { kg: 640, amount: 51200 });

const d = (s: string) => new Date(`${s}T06:00:00.000Z`);
const sale = (id: string, date: string, kg: number, amount: number) => ({ saleEventId: id, saleDate: d(date), kg, amount, saleType: "Broiler sale" });
const base = { orderNo: null, bankCode: "DBBL", fromBankCode: null, bankNote: null, bankCharge: null, branchName: null, note: null, revertReason: null, revertedAmount: null, createdAt: d("2027-01-01") };

const e1: LedgerEntry = { ...base, id: "e1", purpose: "security_money", entryDate: d("2026-12-05"), status: "active", amount: 24500, sales: [] };
const e2: LedgerEntry = { ...base, id: "e2", purpose: "broiler_sale", entryDate: d("2027-01-03"), status: "active", amount: null, orderNo: "SO-1", sales: [sale("s1", "2027-01-01", 1250, 100000), sale("s2", "2026-12-28", 640, 51200)] };
const e3: LedgerEntry = { ...base, id: "e3", purpose: "security_money", entryDate: d("2027-01-03"), status: "active", amount: 100000, fromBankCode: "BRAC", bankNote: "NPSB", sales: [] };
const e4: LedgerEntry = { ...base, id: "e4", purpose: "security_money", entryDate: d("2027-01-04"), status: "reverted", amount: 5000, revertedAmount: 5000, sales: [] };

// entryAmount / signedAmount
assert.equal(entryAmount(e2), 151200);
assert.equal(entryAmount(e3), 100000);
assert.equal(entryAmount(e4), 5000);            // reverted shows its frozen amount
assert.equal(signedAmount(e2), 151200);
assert.equal(signedAmount(e3), -100000);
assert.equal(signedAmount(e4), 0);              // reverted never counts

// computeLedger: opening + broiler − security; balanceAfter in date order; newest first in rows.
const L = computeLedger(24500, [e3, e1, e4, e2]);
assert.equal(L.balance, 24500 - 24500 + 151200 - 100000);  // 51200
assert.deepEqual(L.rows.map((r) => r.entry.id), ["e4", "e3", "e2", "e1"]); // newest first; same-day ties by createdAt then id
assert.equal(L.rows.find((r) => r.entry.id === "e1")!.balanceAfter, 0);
assert.equal(L.rows.find((r) => r.entry.id === "e2")!.balanceAfter, 151200);
assert.equal(L.rows.find((r) => r.entry.id === "e3")!.balanceAfter, 51200);
assert.equal(L.rows.find((r) => r.entry.id === "e4")!.balanceAfter, 51200); // reverted: unchanged

// canAskDoc: only when in advance and a price exists; floor.
assert.equal(canAskDoc(-4495 * 50 - 10, 50), 4495);
assert.equal(canAskDoc(100, 50), null);
assert.equal(canAskDoc(0, 50), null);
assert.equal(canAskDoc(-1000, 0), null);
assert.equal(canAskDoc(-1000, null), null);

// buildStatement: opening roll-up, per-sale invoices, receipts, reverted excluded, running balance.
const S = buildStatement({ openingBalance: 24500, entries: [e1, e2, e3, e4], from: d("2027-01-01"), to: d("2027-01-31") });
assert.equal(S.opening, 0);                    // 24500 − 24500 (e1 before period)
assert.deepEqual(S.rows.map((r) => [r.type, r.amount, r.balance]), [
    ["Invoice", 100000, 100000],
    ["Invoice", 51200, 151200],
    ["Receipt", -100000, 51200],
]);
assert.equal(S.rows[0].kg, 1250);
assert.equal(S.rows[0].orderNo, "SO-1");
assert.equal(S.rows[0].description, "Broiler sale");
assert.equal(S.rows[2].bankCode, "DBBL");
assert.equal(S.rows[2].fromBankCode, "BRAC");
assert.equal(S.totalKg, 1890);
assert.equal(S.closing, 51200);
// `to` is inclusive for the whole day
const S2 = buildStatement({ openingBalance: 0, entries: [e2], from: d("2027-01-01"), to: new Date("2027-01-03T00:00:00.000Z") });
assert.equal(S2.rows.length, 2);

// Periods are Asia/Dhaka calendar days: 2027-01-03T20:00Z is Dhaka 4 Jan 02:00
const late: LedgerEntry = { ...base, id: "e5", purpose: "security_money", entryDate: new Date("2027-01-03T20:00:00.000Z"), status: "active", amount: 1000, sales: [] };
const S3 = buildStatement({ openingBalance: 0, entries: [late], from: d("2027-01-01"), to: d("2027-01-03") });
assert.equal(S3.rows.length, 0);               // not in a period ending 3 Jan
assert.equal(S3.closing, 0);
const S4 = buildStatement({ openingBalance: 0, entries: [late], from: d("2027-01-04"), to: d("2027-01-04") });
assert.equal(S4.rows.length, 1);               // in a period starting 4 Jan
assert.equal(S4.opening, 0);
const S5 = buildStatement({ openingBalance: 0, entries: [late], from: d("2027-01-05"), to: d("2027-01-06") });
assert.equal(S5.opening, -1000);               // rolls into opening of a later period

// Deposit: a receipt like security money (−), plain Receipt in the statement.
const dep: LedgerEntry = { ...base, id: "dep", purpose: "deposit", entryDate: d("2027-01-05"), status: "active", amount: 20000, sales: [] };
assert.equal(entryAmount(dep), 20000);
assert.equal(signedAmount(dep), -20000);
const depSt = buildStatement({ openingBalance: 0, entries: [dep], from: d("2027-01-01"), to: d("2027-01-31") });
assert.equal(depSt.rows.length, 1);
assert.equal(depSt.rows[0].type, "Receipt");
assert.equal(depSt.rows[0].description, null);
assert.equal(depSt.rows[0].amount, -20000);
// Broiler sale without a bank (post-redesign entries).
const noBank: LedgerEntry = { ...base, id: "nb", purpose: "broiler_sale", bankCode: null, entryDate: d("2027-01-06"), status: "active", amount: null, sales: [sale("s9", "2027-01-06", 100, 16000)] };
assert.equal(signedAmount(noBank), 16000);
// DOC eligibility at the default rate of 50.
assert.equal(canAskDoc(-100000, 50), 2000);
assert.equal(canAskDoc(-49, 50), 0);
assert.equal(canAskDoc(100, 50), null);

console.log("verify-money-ledger: ok");
