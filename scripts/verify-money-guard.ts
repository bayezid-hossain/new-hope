import assert from "node:assert/strict";
import { blockedSalesMessage } from "../modules/money/lib/guard";

const d = (s: string) => new Date(`${s}T06:00:00.000Z`);
assert.equal(blockedSalesMessage([]), null);
assert.equal(
    blockedSalesMessage([{ entryId: "e1", entryDate: d("2027-01-03") }]),
    "This sale is in Money info (entry of 03 Jan 2027). Edit or revert that entry first.",
);
assert.equal(
    blockedSalesMessage([{ entryId: "e1", entryDate: d("2027-01-03") }, { entryId: "e1", entryDate: d("2027-01-03") }, { entryId: "e2", entryDate: d("2027-01-10") }]),
    "3 sales of this cycle are in Money info (entries of 03 Jan 2027, 10 Jan 2027). Edit or revert those entries first.",
);
console.log("verify-money-guard: ok");
