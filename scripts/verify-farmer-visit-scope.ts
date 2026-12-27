import assert from "node:assert/strict";
import { narrowScopeToOfficer, type Scope } from "../modules/farmer-visits/lib/scope";

// Management scope (whole org): an officerId narrows it to that officer.
const mgmt: Scope = { orgId: "org-1" };
assert.deepEqual(narrowScopeToOfficer(mgmt, "officer-a"), { orgId: "org-1", officerId: "officer-a" });
// No filter, empty filter or null: whole org, as before.
assert.deepEqual(narrowScopeToOfficer(mgmt, undefined), { orgId: "org-1" });
assert.deepEqual(narrowScopeToOfficer(mgmt, ""), { orgId: "org-1" });
assert.deepEqual(narrowScopeToOfficer(mgmt, null), { orgId: "org-1" });

// Officer scope (pinned to the caller): another officer's id can't widen or switch it.
const officer: Scope = { orgId: "org-1", officerId: "officer-a" };
assert.deepEqual(narrowScopeToOfficer(officer, "officer-b"), officer);
assert.deepEqual(narrowScopeToOfficer(officer, undefined), officer);

// The org never changes.
assert.equal(narrowScopeToOfficer(mgmt, "officer-a").orgId, "org-1");

console.log("verify-farmer-visit-scope: ok");
