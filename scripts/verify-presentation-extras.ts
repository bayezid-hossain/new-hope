/**
 * Checks lib/reports/presentation-extras: pure helpers, then a READ-ONLY run against the dev database.
 * Run: npx tsx scripts/verify-presentation-extras.ts [officerId] [year] [month]
 * Refuses to touch the production host. Only SELECT statements are sent.
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import { PgDialect } from "drizzle-orm/pg-core";
import {
    bagsToTons, dhakaMonthStart, getPresentationExtras, originalFarmerName, presentationExtrasSchema, topProblems,
} from "../lib/reports/presentation-extras";

(async () => {
    // ---------- pure helpers ----------
    assert.equal(dhakaMonthStart(2026, 1).toISOString(), "2025-12-31T18:00:00.000Z");
    assert.equal(dhakaMonthStart(2026, 13).toISOString(), "2026-12-31T18:00:00.000Z");
    assert.equal(bagsToTons(20), 1);
    assert.equal(bagsToTons(33), 1.65);
    assert.equal(originalFarmerName("KARIM_AB12", "ab12cd-xyz"), "KARIM");
    assert.equal(originalFarmerName("KARIM_ZZZZ", "ab12cd-xyz"), "KARIM_ZZZZ");
    assert.deepEqual(
        topProblems(["Coccidiosis, CRD", "crd; Heat stress", "None", "CRD ,  Gumboro.", "Coccidiosis", "E. coli, Heat stress", "নেই", "Ascites"]),
        ["CRD", "Coccidiosis", "Heat stress", "Gumboro"],
    );
    assert.deepEqual(topProblems([]), []);
    assert.deepEqual(topProblems(["রানীক্ষেত, গামবোরো", "গামবোরো"]), ["গামবোরো", "রানীক্ষেত"]);

    // ---------- dev DB, read-only ----------
    const url = process.env.DATABASE_URL ?? "";
    if (!url) { console.log("helpers passed; DATABASE_URL not set, DB checks skipped"); return; }
    if (url.includes("ep-dark-shape")) throw new Error("refusing to run against the production database");
    const pool = new Pool({ connectionString: url });
    const q = async (s: string, p: unknown[] = []) => (await pool.query(s, p)).rows;
    // Every statement this script sends is a SELECT: a guard around the drizzle executor as well.
    const db = drizzle(pool);
    const dialect = new PgDialect();
    const ro = { execute: (x: any) => {
        const text = dialect.sqlToQuery(x).sql.trim().toLowerCase();
        assert.ok(text.startsWith("with") || text.startsWith("select"), "read-only");
        return db.execute(x);
    } };

    try {
        const officerId = process.argv[2] ?? (await q(`
            select f.officer_id from stock_logs l join farmer f on f.id = l.farmer_id
            where l.type in ('RESTOCK','STOCK_ADDED') group by 1 order by count(*) desc limit 1`))[0]?.officer_id;
        assert.ok(officerId, "no officer with deliveries on dev");
        const year = Number(process.argv[3] ?? new Date().getUTCFullYear());
        const month = Number(process.argv[4] ?? new Date().getUTCMonth() + 1);
        const t0 = Date.now();
        const x = await getPresentationExtras(ro, officerId, { year, month });
        const ms = Date.now() - t0;
        presentationExtrasSchema.parse(x);

        for (const k of ["feedSalesByMonth", "visitsByMonth", "problemsByMonth", "additions", "cancellations"] as const) {
            assert.deepEqual(x[k].map((r) => r.month), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], k);
        }
        for (const r of x.feedSalesByMonth) assert.equal(r.tons, bagsToTons(r.bags));
        for (const r of x.visitsByMonth) {
            assert.ok(r.visitDays <= r.visits);
            assert.equal(r.avgPerDay, r.visitDays ? Math.round((r.visits / r.visitDays) * 10) / 10 : 0);
        }

        // capacity >= every DOC (active cycles and non-deleted history) of that farmer
        const docs = await q(`
            select farmer_id, max(doc)::int d from (
                select farmer_id, doc from cycles where status <> 'deleted'
                union all select farmer_id, doc from cycle_history where status <> 'deleted') z
            where farmer_id in (select id from farmer where officer_id = $1 and status = 'active') group by 1`, [officerId]);
        const cap = new Map(x.farmCapacity.map((c) => [c.farmerId, c.capacity]));
        for (const d of docs) assert.ok((cap.get(d.farmer_id) ?? -1) >= d.d, `capacity of ${d.farmer_id}`);
        const activeCount = (await q(`select count(*)::int n from farmer where officer_id = $1 and status = 'active'`, [officerId]))[0].n;
        assert.equal(x.farmCapacity.length, activeCount);

        // empty farmers: active, no active cycle
        const withCycle = new Set((await q(`
            select distinct c.farmer_id from cycles c join farmer f on f.id = c.farmer_id
            where f.officer_id = $1 and c.status = 'active'`, [officerId])).map((r) => r.farmer_id));
        for (const e of x.emptyFarmers) assert.ok(!withCycle.has(e.farmerId) && cap.has(e.farmerId), `empty ${e.name}`);
        assert.equal(x.emptyFarmers.length, Math.min(300, activeCount - [...withCycle].filter((id) => cap.has(id)).length));

        // customers sorted by birds, <= 20, perDay = birds / saleDays
        assert.ok(x.customers.length <= 20);
        for (let i = 1; i < x.customers.length; i++) assert.ok(x.customers[i - 1].birds >= x.customers[i].birds);
        for (const c of x.customers) assert.equal(c.perDay, Math.round(c.birds / c.saleDays));

        // independent cross-check: feed bags of the busiest month, plain SQL with UTC+6 arithmetic instead of AT TIME ZONE
        const busiest = [...x.feedSalesByMonth].sort((a, b) => b.bags - a.bags)[0];
        const [indep] = await q(`
            select coalesce(sum(l.amount::numeric + coalesce((select sum(a.amount::numeric) from stock_logs a
                                                              where a.type = 'ADJUSTMENT' and a.reference_id = l.id), 0)), 0)::float8 bags
            from stock_logs l
            where l.farmer_id in (select id from farmer where officer_id = $1)
              and l.type in ('RESTOCK','STOCK_ADDED') and coalesce(l.note,'') <> 'Initial Stock Assignment'
              and date_part('year', l.created_at + interval '6 hours') = $2
              and date_part('month', l.created_at + interval '6 hours') = $3`, [officerId, year, busiest.month]);
        assert.ok(Math.abs(indep.bags - busiest.bags) < 0.01, `feed cross-check ${indep.bags} vs ${busiest.bags}`);

        // independent cross-check: visits of the year
        const [v] = await q(`select count(*)::int n from farmer_visit_reports where created_by = $1 and extract(year from visit_date) = $2`, [officerId, year]);
        assert.equal(x.visitsByMonth.reduce((s, r) => s + r.visits, 0), v.n);

        const nonEmpty = (a: { month: number; farmers: unknown[] }[]) => a.filter((r) => r.farmers.length).map((r) => `${r.month}:${r.farmers.length}`).join(" ");
        console.log(JSON.stringify({
            officer: officerId.slice(0, 6) + "…", year, month, ms,
            feedSalesByMonth: x.feedSalesByMonth.filter((r) => r.bags).map((r) => `${r.month}:${r.bags}b/${r.tons}t`).join(" "),
            feedCrossCheck: { month: busiest.month, bags: busiest.bags, independentSql: indep.bags },
            farmCapacity: { farmers: x.farmCapacity.length, withCapacity: x.farmCapacity.filter((c) => c.capacity > 0).length, max: Math.max(0, ...x.farmCapacity.map((c) => c.capacity)) },
            emptyFarmers: { count: x.emptyFarmers.length, sample: x.emptyFarmers.slice(0, 2).map((e) => ({ ...e, farmerId: undefined, name: e.name.slice(0, 3) + "…" })) },
            visitsByMonth: x.visitsByMonth.filter((r) => r.visits).map((r) => `${r.month}:${r.visits}/${r.visitDays}d/${r.avgPerDay}`).join(" "),
            problemsByMonth: x.problemsByMonth.filter((r) => r.items.length),
            additions: nonEmpty(x.additions),
            cancellations: nonEmpty(x.cancellations),
            customers: { count: x.customers.length, top: x.customers.slice(0, 3).map((c) => ({ birds: c.birds, saleDays: c.saleDays, perDay: c.perDay })) },
        }, null, 1));
        console.log("presentation extras: all assertions passed");
    } finally {
        await pool.end();
    }
})().catch((e) => { console.error(e); process.exit(1); });
