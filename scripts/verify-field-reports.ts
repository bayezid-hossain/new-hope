// Smoke test for field reports against the dev DB. Everything runs in one transaction that is rolled back.
// Run: node_modules/.bin/tsx scripts/verify-field-reports.ts
import assert from "node:assert/strict";
import { Pool } from "@neondatabase/serverless";
import dotenv from "dotenv";
import { and, eq, isNotNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-serverless";
import * as schema from "../db/schema";
import * as svc from "../modules/field-reports/server/field-reports-service";
import { nfvFields, wrSaveInput } from "../modules/field-reports/server/schemas";

dotenv.config();
const url = process.env.DATABASE_URL || "";
if (url.includes("ep-dark-shape")) throw new Error("Refusing to run on the production database");

const ROLLBACK = new Error("rollback");
const pool = new Pool({ connectionString: url });
const db = drizzle(pool, { schema });

async function expectCode(p: Promise<unknown>, code: string) {
    await assert.rejects(p, (e: any) => e?.code === code);
}

async function main() {
    // Any officer with a farmer (so old-farm counts have something to look at).
    const [f] = await db.select({ orgId: schema.farmer.organizationId, officerId: schema.farmer.officerId })
        .from(schema.farmer).where(and(eq(schema.farmer.status, "active"), isNotNull(schema.farmer.officerId))).limit(1);
    assert.ok(f, "need a farmer in dev db");
    const scope: svc.Scope = { orgId: f.orgId, officerId: f.officerId! };
    const mgmt: svc.Scope = { orgId: f.orgId, officerId: null };
    const other: svc.Scope = { orgId: f.orgId, officerId: "no-such-officer" };

    await db.transaction(async (tx) => {
        // ---- new farm visits ----
        const fields = nfvFields.parse({
            visitDate: "2026-12-19", location: "  Churkhai ", farmerName: "Shimul_100%", cap: 1300,
            feed: "Astha", doc: "Kazi", company: "Dealer", note: "Interested. he need time to think..",
        });
        assert.equal(fields.location, "Churkhai");
        assert.throws(() => nfvFields.parse({ ...fields, farmerName: "  " }));
        assert.throws(() => nfvFields.parse({ ...fields, cap: -1 }));
        await expectCode(svc.nfvCreate(tx, scope, { ...fields, visitDate: "2099-01-01" }), "BAD_REQUEST");
        await expectCode(svc.nfvCreate(tx, mgmt, fields), "FORBIDDEN");

        const v = await svc.nfvCreate(tx, scope, fields);
        assert.equal(v.farmerName, "Shimul_100%");
        const second = await svc.nfvCreate(tx, scope, { ...fields, visitDate: "2026-12-21", location: "Rampur", farmerName: "Karim", cap: null, feed: "", note: "" });

        let list = await svc.nfvList(tx, scope, { from: "2026-12-19", to: "2026-12-24" });
        assert.ok(list.some((r: any) => r.id === v.id) && list.some((r: any) => r.id === second.id));
        assert.ok(list.findIndex((r: any) => r.id === second.id) < list.findIndex((r: any) => r.id === v.id), "newest first");
        assert.equal((await svc.nfvList(tx, scope, { search: "100%" })).filter((r: any) => r.id === v.id).length, 1);
        assert.equal((await svc.nfvList(tx, scope, { search: "Shimu_" })).some((r: any) => r.id === v.id), false, "_ is literal");
        assert.equal((await svc.nfvList(tx, scope, { search: "rampur" }))[0]?.id, second.id);
        assert.ok((await svc.nfvList(tx, mgmt, {})).some((r: any) => r.id === v.id && typeof r.officerName === "string"));

        await expectCode(svc.nfvUpdate(tx, other, v.id, fields), "NOT_FOUND");
        await expectCode(svc.nfvDelete(tx, other, v.id), "NOT_FOUND");
        const up = await svc.nfvUpdate(tx, scope, v.id, { ...fields, cap: 1500, company: "Kazi Farms" });
        assert.equal(up.cap, 1500);

        const sug = await svc.nfvSuggestions(tx, scope);
        assert.equal(sug.location[0], "Rampur");
        assert.ok(sug.location.includes("Churkhai") && sug.company.includes("Kazi Farms") && !sug.feed.includes(""));
        console.log("nfv: create/list/search/update/suggestions ok", { suggestions: { location: sug.location.slice(0, 3), company: sug.company.slice(0, 3) } });

        // ---- weekly reports ----
        await expectCode(svc.wrPrefill(tx, scope, { weekStart: "2026-12-20" }), "BAD_REQUEST");
        const pre = await svc.wrPrefill(tx, scope, { weekStart: "2026-12-19" });
        assert.deepEqual(pre.days.map((d) => d.date), ["2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22", "2026-12-23", "2026-12-24"]);
        assert.equal(pre.weekEnd, "2026-12-24");
        assert.ok(pre.days[0].newFarm >= 1 && pre.days[2].newFarm >= 1);
        console.log("prefill:", JSON.stringify({ days: pre.days, totals: pre.totals, existing: !!pre.existing }));

        const saveIn = wrSaveInput.parse({
            weekStart: "2026-12-19", days: pre.days, feedCondition: pre.feedCondition,
            marketCondition: pre.marketCondition, docPlan: pre.docPlan, remarks: pre.remarks,
        });
        await expectCode(svc.wrSave(tx, scope, { ...saveIn, days: [...saveIn.days.slice(1), { date: "2026-12-25", newFarm: 0, oldFarm: 0 }] }), "BAD_REQUEST");
        const s1 = await svc.wrSave(tx, scope, saveIn);
        const edited = saveIn.days.map((d, i) => (i === 0 ? { ...d, newFarm: 7, oldFarm: 3 } : d));
        const s2 = await svc.wrSave(tx, scope, { ...saveIn, days: edited, remarks: "Edited remarks" });
        assert.equal(s2.id, s1.id, "upsert keeps one row");
        assert.equal(s2.days[0].newFarm, 7);
        assert.equal(s2.remarks, "Edited remarks");

        const wl = await svc.wrList(tx, scope);
        assert.equal(wl.filter((r: any) => r.weekStart === "2026-12-19").length, 1);
        console.log("wrList first:", JSON.stringify({ weekStart: wl[0].weekStart, weekEnd: wl[0].weekEnd, totals: wl[0].totals }));
        assert.equal((await svc.wrGet(tx, mgmt, s1.id)).id, s1.id);
        await expectCode(svc.wrGet(tx, other, s1.id), "NOT_FOUND");

        // Next week's prefill takes the text from the last saved report and reports no existing.
        const next = await svc.wrPrefill(tx, scope, { weekStart: "2026-12-26" });
        assert.equal(next.remarks, "Edited remarks");
        assert.equal(next.existing, null);
        assert.equal((await svc.wrPrefill(tx, scope, { weekStart: "2026-12-19" })).existing?.id, s1.id);

        await svc.wrDelete(tx, scope, s1.id);
        await expectCode(svc.wrGet(tx, scope, s1.id), "NOT_FOUND");
        await svc.nfvDelete(tx, scope, v.id);
        await svc.nfvDelete(tx, scope, second.id);
        console.log("wr: prefill/save upsert/list/get/delete ok");
        // Old farm = farmer visit reports on farms of the officer.
        const [vr] = await tx.select({ date: schema.farmerVisitReports.visitDate, orgId: schema.farmer.organizationId, officerId: schema.farmer.officerId })
            .from(schema.farmerVisitReports).innerJoin(schema.farmer, eq(schema.farmer.id, schema.farmerVisitReports.farmerId))
            .where(isNotNull(schema.farmer.officerId)).limit(1);
        if (vr) {
            const dow = new Date(`${vr.date}T00:00:00Z`).getUTCDay();
            const sat = svc.addDays(vr.date, -((dow + 1) % 7));
            const p2 = await svc.wrPrefill(tx, { orgId: vr.orgId, officerId: vr.officerId! }, { weekStart: sat });
            const day = p2.days.find((d) => d.date === vr.date);
            if (dow === 5) assert.equal(day, undefined, "Friday is not in the week");
            else assert.ok(day && day.oldFarm >= 1, "old farm counted");
            console.log("old farm prefill:", JSON.stringify({ weekStart: sat, visitDate: vr.date, oldFarm: day?.oldFarm, totals: p2.totals }));
        } else console.log("old farm prefill: no farmer visit reports in dev db, skipped");
        throw ROLLBACK;
    }).catch((e) => { if (e !== ROLLBACK) throw e; });
    console.log("verify-field-reports: ok (rolled back)");
}

main().then(() => pool.end()).catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
