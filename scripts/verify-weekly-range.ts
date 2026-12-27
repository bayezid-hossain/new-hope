// Read-only smoke test for weeklyReports list weekFrom/weekTo against the dev DB (demo org).
// Run: node_modules/.bin/tsx scripts/verify-weekly-range.ts
import assert from "node:assert/strict";
import { Pool } from "@neondatabase/serverless";
import dotenv from "dotenv";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-serverless";
import * as schema from "../db/schema";
import * as svc from "../modules/field-reports/server/field-reports-service";

dotenv.config();
const url = process.env.DATABASE_URL || "";
if (url.includes("ep-dark-shape")) throw new Error("Refusing to run on the production database");
const pool = new Pool({ connectionString: url });
const db = drizzle(pool, { schema });

async function main() {
    const [org] = await db.select({ id: schema.organization.id }).from(schema.organization)
        .where(eq(schema.organization.slug, "green-valley-poultry-demo")).limit(1);
    assert.ok(org, "demo org missing");
    const mgmt: svc.Scope = { orgId: org.id, officerId: null };
    const dec = await svc.wrList(db as any, mgmt, { weekFrom: "2026-12-01", weekTo: "2026-12-31" });
    assert.ok(dec.some((r: { weekStart: unknown }) => String(r.weekStart).slice(0, 10) === "2026-12-19"), "Dec range should include 2026-12-19");
    const nov = await svc.wrList(db as any, mgmt, { weekFrom: "2026-11-01", weekTo: "2026-11-30" });
    assert.equal(nov.length, 0);
    const all = await svc.wrList(db as any, mgmt, {});
    assert.ok(all.length >= dec.length);
    console.log("weekly range ok:", { dec: dec.length, nov: nov.length, all: all.length });
}
main().then(() => pool.end()).catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
