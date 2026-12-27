// Smoke test for Download Reports read endpoints against the dev DB: bulk money statements and the
// farmer visit export list. Everything runs in one transaction that is rolled back.
// Run: node_modules/.bin/tsx scripts/verify-report-exports.ts
import assert from "node:assert/strict";
import { Pool } from "@neondatabase/serverless";
import dotenv from "dotenv";
import { and, eq, isNotNull, notInArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-serverless";
import * as schema from "../db/schema";
import * as fv from "../modules/farmer-visits/server/farmer-visit-service";
import { exportListInputSchema } from "../modules/farmer-visits/server/schemas";
import * as svc from "../modules/money/server/money-service";

dotenv.config();
const url = process.env.DATABASE_URL || "";
if (url.includes("ep-dark-shape")) throw new Error("Refusing to run on the production database");

const ROLLBACK = new Error("rollback");
const pool = new Pool({ connectionString: url });
const db = drizzle(pool, { schema });

const dhaka = (ymd: string, hh = 12) => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10), hh) - 6 * 3600 * 1000);
const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

async function main() {
    // The org with the most officers owning active farmers, so the all-officers path has several groups.
    const [pick] = await db.select({ orgId: schema.farmer.organizationId, n: sql<number>`count(distinct ${schema.farmer.officerId})::int` })
        .from(schema.farmer).where(and(eq(schema.farmer.status, "active"), isNotNull(schema.farmer.officerId)))
        .groupBy(schema.farmer.organizationId).orderBy(sql`2 desc`).limit(1);
    assert.ok(pick, "need a farmer in dev db");
    const orgId = pick.orgId;
    const officers = await db.selectDistinct({ id: schema.farmer.officerId }).from(schema.farmer)
        .where(and(eq(schema.farmer.organizationId, orgId), eq(schema.farmer.status, "active"))).limit(2);
    const officerId = officers[0].id;
    const other = officers[1]?.id ?? officerId;
    const scope: svc.Scope = { orgId, officerId };
    console.log("org", orgId, "officers in org:", pick.n);

    await db.transaction(async (tx) => {
        const tag = `zz-smoke-${Date.now()}`;
        const mkFarmer = async (name: string, owner = officerId) =>
            (await tx.insert(schema.farmer).values({ name: `${tag} ${name}`, organizationId: orgId, officerId: owner, mainStock: 0 }).returning())[0];
        const F = await mkFarmer("A owes");
        const G = await mkFarmer("B advance");
        const H = await mkFarmer("C nothing");
        const O = await mkFarmer("D other officer", other);

        await tx.insert(schema.moneyAccounts).values({ farmerId: F.id, openingBalance: "1000", cutoffDate: dhaka("2026-01-01"), createdBy: officerId });
        await tx.insert(schema.moneyAccounts).values({ farmerId: O.id, openingBalance: "250", cutoffDate: dhaka("2026-02-01"), createdBy: other });
        const entry = (farmerId: string, purpose: "broiler_sale" | "security_money", date: Date, amount: number | null, extra: Record<string, unknown> = {}, owner = officerId) =>
            tx.insert(schema.moneyEntries).values({
                organizationId: orgId, officerId: owner, farmerId, purpose, entryDate: date, amount: amount == null ? null : String(amount),
                bankCode: "DBBL", createdBy: owner, ...extra,
            }).returning({ id: schema.moneyEntries.id });

        const linked = tx.select({ id: schema.moneyEntrySales.saleEventId }).from(schema.moneyEntrySales).where(eq(schema.moneyEntrySales.active, true));
        const [sale] = await tx.select({ id: schema.saleEvents.id }).from(schema.saleEvents).where(notInArray(schema.saleEvents.id, linked)).limit(1);
        assert.ok(sale, "need an unlinked sale event in dev db");

        await entry(F.id, "security_money", dhaka("2026-10-15"), 300);
        const [b] = await entry(F.id, "broiler_sale", dhaka("2026-11-10"), null, { orderNo: "SO-SMOKE", fromBankCode: "BRAC", bankNote: "NPSB" });
        await tx.insert(schema.moneyEntrySales).values({ entryId: b.id, saleEventId: sale.id, active: true });
        await entry(F.id, "security_money", dhaka("2026-11-30", 23), 500);
        await entry(F.id, "security_money", dhaka("2026-11-15"), 999, { status: "reverted", revertReason: "smoke", revertedAmount: "999" });
        await entry(F.id, "security_money", dhaka("2026-12-01", 0), 200);
        await entry(G.id, "security_money", dhaka("2026-11-20"), 5000);
        await entry(O.id, "security_money", dhaka("2026-11-05"), 100, {}, other);

        // ---- bulk statements: each farmer equals the single-farmer statement ----
        const range = { from: dhaka("2026-11-01", 9), to: dhaka("2026-11-30", 9) };
        const st = await svc.statements(tx, scope, range);
        assert.ok(st.farmers.every((x) => x.officerId === officerId), "officer scope only");
        assert.equal(st.farmers.some((x) => x.farmerId === H.id), false, "farmer with nothing is omitted");
        const sf = st.farmers.find((x) => x.farmerId === F.id)!;
        const sg = st.farmers.find((x) => x.farmerId === G.id)!;
        assert.ok(sf && sg);
        let compared = 0;
        for (const x of st.farmers) {
            const acc = await tx.select().from(schema.moneyAccounts).where(eq(schema.moneyAccounts.farmerId, x.farmerId)).limit(1);
            if (acc.length === 0) { assert.ok(x.rows.length > 0 || x.closing !== 0); continue; }
            const single = await svc.statement(tx, scope, { farmerId: x.farmerId, ...range });
            assert.deepEqual(x.farmer, single.farmer);
            assert.deepEqual([x.opening, x.rows, x.totalKg, x.closing], [single.opening, single.rows, single.totalKg, single.closing]);
            assert.equal(x.officerName, single.preparedBy ?? "Unknown officer");
            compared++;
        }
        assert.equal(sf.opening, 700);
        assert.deepEqual(sf.rows.map((r) => r.type), ["Invoice", "Receipt"]);
        assert.deepEqual([sf.rows[0].orderNo, sf.rows[0].bankCode, sf.rows[0].fromBankCode], ["SO-SMOKE", "DBBL", "BRAC"]);
        assert.equal(sf.status, "Owes");
        assert.deepEqual([sg.opening, sg.closing, sg.status, sg.rows.length], [0, -5000, "Advance", 1]);
        const names = st.farmers.map((x) => x.farmer.name);
        assert.deepEqual(names, [...names].sort(cmp));
        console.log("statements (officer):", st.farmers.length, "farmers,", compared, "matched single statement;", JSON.stringify(sf));

        // Defaults: no from → from the account cutoff (opening = account opening); no to → today.
        const def = (await svc.statements(tx, scope)).farmers.find((x) => x.farmerId === F.id)!;
        assert.equal(def.from.getTime(), dhaka("2026-01-01").getTime());
        assert.ok(Date.now() - def.to.getTime() < 60_000);
        assert.equal(def.opening, 1000);
        assert.equal(def.rows.length, 4);
        const single = await svc.statement(tx, scope, { farmerId: F.id, from: def.from, to: def.to });
        assert.deepEqual([def.opening, def.rows, def.closing], [single.opening, single.rows, single.closing]);
        const gDef = (await svc.statements(tx, scope)).farmers.find((x) => x.farmerId === G.id)!;
        assert.equal(gDef.from.getTime(), dhaka("2026-11-20").getTime(), "no account: from = earliest entry");
        console.log("statement defaults ok");

        // Management: officerId narrows; no officerId → whole org, sorted by officer name then farmer name.
        const one = await svc.statements(tx, svc.narrowScopeToOfficer({ orgId }, officerId), range);
        assert.deepEqual(one, st);
        const all = await svc.statements(tx, { orgId }, range);
        assert.ok(all.farmers.some((x) => x.farmerId === F.id) && all.farmers.some((x) => x.farmerId === O.id));
        assert.deepEqual(all.farmers.filter((x) => x.officerId === officerId), st.farmers);
        for (let i = 1; i < all.farmers.length; i++) {
            const p = all.farmers[i - 1], c = all.farmers[i];
            const o = cmp(p.officerName, c.officerName);
            assert.ok(o < 0 || (o === 0 && (p.officerId !== c.officerId || cmp(p.farmer.name, c.farmer.name) <= 0)), "officer, farmer order");
        }
        const so = all.farmers.find((x) => x.farmerId === O.id)!;
        assert.deepEqual([so.opening, so.closing, so.officerId], [250, 150, other]);
        console.log("statements (management all):", all.farmers.length, "farmers across", new Set(all.farmers.map((x) => x.officerId)).size, "officers");

        // ---- farmer visit export list ----
        const visit = (farmerId: string, visitDate: string, owner = officerId) => tx.insert(schema.farmerVisitReports).values({
            organizationId: orgId, farmerId, createdBy: owner, visitDate, cycleName: "smoke", age: 10, docCount: 1000,
        }).returning({ id: schema.farmerVisitReports.id });
        const [v1] = await visit(F.id, "2026-11-12");
        const [v2] = await visit(F.id, "2026-11-03");
        const [v3] = await visit(G.id, "2026-11-01");
        const [v4] = await visit(F.id, "2026-10-31");     // before range
        const [v5] = await visit(G.id, "2026-12-01");     // after range
        const [v6] = await visit(O.id, "2026-11-20", other);
        const ids = (xs: { id: string }[]) => xs.map((x) => x.id);
        const inp = exportListInputSchema.parse({ dateFrom: "2026-11-01", dateTo: "2026-11-30" });

        const mine = await fv.exportList(tx, { orgId, officerId }, inp);
        const smokeMine = mine.items.filter((x: any) => x.farmerName.startsWith(tag));
        assert.deepEqual(ids(smokeMine), [v2.id, v1.id, v3.id], "farmer name, then visit date asc; range inclusive");
        assert.ok(mine.items.every((x: any) => x.officerId === officerId && x.visitDate >= "2026-11-01" && x.visitDate <= "2026-11-30"));
        const it: any = smokeMine[0];
        for (const k of ["farmerName", "farmerLocation", "officerName", "officerId", "visitDate", "feedLines", "avgFcr"]) assert.ok(k in it, k);
        assert.equal(mine.truncated, false);

        // Same fields as listReports (plus officerId).
        const lr = await fv.listReports(tx, { orgId, officerId }, { search: tag, dateFrom: "2026-11-01", dateTo: "2026-11-30", sort: "date", order: "asc", cursor: 1, pageSize: 50 } as any);
        const lrItem: any = lr.items.find((x: any) => x.id === v2.id);
        const { officerId: _o, ...exportFields } = it;
        assert.deepEqual(exportFields, lrItem);

        const allV = await fv.exportList(tx, { orgId }, inp);
        assert.ok(ids(allV.items).includes(v6.id) && !ids(allV.items).includes(v4.id) && !ids(allV.items).includes(v5.id));
        // Officers contiguous, farmers contiguous within an officer, visit dates ascending within a farmer.
        const seenOfficers = new Set<string>(), seenFarmers = new Set<string>();
        for (let i = 0; i < allV.items.length; i++) {
            const p: any = allV.items[i - 1], c: any = allV.items[i];
            if (!p || p.officerId !== c.officerId) { assert.ok(!seenOfficers.has(c.officerId), "officer contiguous"); seenOfficers.add(c.officerId); }
            if (!p || p.farmerId !== c.farmerId) { assert.ok(!seenFarmers.has(c.farmerId), "farmer contiguous"); seenFarmers.add(c.farmerId); }
            else assert.ok(p.visitDate <= c.visitDate, "visit date asc");
        }
        const officerOrder = [...seenOfficers].map((id) => (allV.items.find((x: any) => x.officerId === id) as any).officerName ?? "");
        assert.deepEqual(officerOrder.map((s) => s.toLowerCase()), [...officerOrder].map((s) => s.toLowerCase()).sort((a, b) => cmp(a, b)));
        const noRange = await fv.exportList(tx, { orgId, officerId }, exportListInputSchema.parse({}));
        assert.ok([v1, v2, v3, v4, v5].every((v) => ids(noRange.items).includes(v.id)));
        console.log("exportList ok:", JSON.stringify({ officer: mine.items.length, managementAll: allV.items.length, noRange: noRange.items.length }));
        throw ROLLBACK;
    }).catch((e) => { if (e !== ROLLBACK) throw e; });
    console.log("verify-report-exports: ok (rolled back)");
}

main().then(() => pool.end()).catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
