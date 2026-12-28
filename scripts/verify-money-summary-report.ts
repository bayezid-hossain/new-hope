// Smoke test for the Money summary report and the weekly report week filter against the dev DB.
// Everything runs in one transaction that is rolled back.
// Run: node_modules/.bin/tsx scripts/verify-money-summary-report.ts
import assert from "node:assert/strict";
import { Pool } from "@neondatabase/serverless";
import dotenv from "dotenv";
import { and, eq, isNotNull, notInArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-serverless";
import * as schema from "../db/schema";
import * as fr from "../modules/field-reports/server/field-reports-service";
import { wrSaveInput } from "../modules/field-reports/server/schemas";
import { saleValue } from "../modules/money/lib/ledger";
import * as svc from "../modules/money/server/money-service";
import { entryInput } from "../modules/money/server/schemas";

dotenv.config();
const url = process.env.DATABASE_URL || "";
if (url.includes("ep-dark-shape")) throw new Error("Refusing to run on the production database");

const ROLLBACK = new Error("rollback");
const pool = new Pool({ connectionString: url });
const db = drizzle(pool, { schema });

const dhaka = (ymd: string, hh = 12) => new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10), hh) - 6 * 3600 * 1000);

async function main() {
    const [f0] = await db.select({ orgId: schema.farmer.organizationId, officerId: schema.farmer.officerId })
        .from(schema.farmer).where(and(eq(schema.farmer.status, "active"), isNotNull(schema.farmer.officerId))).limit(1);
    assert.ok(f0, "need a farmer in dev db");
    const { orgId, officerId } = f0;
    const scope: svc.Scope = { orgId, officerId };

    await db.transaction(async (tx) => {
        const tag = `zz-smoke-${Date.now()}`;
        const mkFarmer = async (name: string) => (await tx.insert(schema.farmer).values({ name: `${tag} ${name}`, organizationId: orgId, officerId, mainStock: 0 }).returning())[0];
        const F = await mkFarmer("A owes");
        const G = await mkFarmer("B advance");
        const H = await mkFarmer("C nothing");

        await tx.insert(schema.moneyAccounts).values({ farmerId: F.id, openingBalance: "1000", cutoffDate: dhaka("2026-01-01"), createdBy: officerId });
        const entry = (farmerId: string, purpose: "broiler_sale" | "security_money", date: Date, amount: number | null, extra: Record<string, unknown> = {}) =>
            tx.insert(schema.moneyEntries).values({
                organizationId: orgId, officerId, farmerId, purpose, entryDate: date, amount: amount == null ? null : String(amount),
                bankCode: "DBBL", createdBy: officerId, ...extra,
            }).returning({ id: schema.moneyEntries.id });

        // Any sale event not actively linked to an entry, for the broiler sale.
        const linked = tx.select({ id: schema.moneyEntrySales.saleEventId }).from(schema.moneyEntrySales).where(eq(schema.moneyEntrySales.active, true));
        const [sale] = await tx.select({ id: schema.saleEvents.id, evW: schema.saleEvents.totalWeight, evA: schema.saleEvents.totalAmount, repW: schema.saleReports.totalWeight, repA: schema.saleReports.totalAmount })
            .from(schema.saleEvents).leftJoin(schema.saleReports, eq(schema.saleReports.id, schema.saleEvents.selectedReportId))
            .where(notInArray(schema.saleEvents.id, linked)).limit(1);
        assert.ok(sale, "need an unlinked sale event in dev db");
        const A = saleValue({ totalWeight: sale.evW, totalAmount: sale.evA }, sale.repA == null ? null : { totalWeight: sale.repW, totalAmount: sale.repA }).amount;

        await entry(F.id, "security_money", dhaka("2026-10-15"), 300);                    // before range → opening 700
        const [b] = await entry(F.id, "broiler_sale", dhaka("2026-11-10"), null, { orderNo: "SO-SMOKE" }); // in range: +A
        await tx.insert(schema.moneyEntrySales).values({ entryId: b.id, saleEventId: sale.id, active: true });
        await entry(F.id, "security_money", dhaka("2026-11-30", 23), 500);                // Dhaka 30 Nov 23:00 → in range
        await entry(F.id, "security_money", dhaka("2026-11-15"), 999, { status: "reverted", revertReason: "smoke", revertedAmount: "999" }); // excluded
        await entry(F.id, "security_money", dhaka("2026-12-01", 0), 200);                 // Dhaka 1 Dec 00:00 → after range
        await entry(G.id, "security_money", dhaka("2026-11-20"), 5000);                   // no account: opening 0, advance

        // The officer's DOC rate (member.can_ask_price) drives Can ask: 5000 / 50 → 100.
        await svc.setCanAskPrice(tx, orgId, officerId, 50);

        const range = { from: dhaka("2026-11-01", 9), to: dhaka("2026-11-30", 9) };
        const r = await svc.summaryReport(tx, scope, range);
        const rf = r.rows.find((x) => x.farmerId === F.id)!;
        const rg = r.rows.find((x) => x.farmerId === G.id)!;
        assert.ok(rf && rg, "both farmers listed");
        assert.equal(r.rows.some((x) => x.farmerId === H.id), false, "farmer with nothing is omitted");
        assert.deepEqual([rf.opening, rf.sales, rf.security, rf.balance, rf.status, rf.canAsk], [700, A, 500, 200 + A, "Owes", null]);
        const price = await svc.docRateFor(tx, orgId, officerId);
        assert.deepEqual([rg.opening, rg.sales, rg.security, rg.balance, rg.status], [0, 0, 5000, -5000, "Advance"]);
        assert.equal(price, 50);
        assert.equal(rg.canAsk, 100);
        console.log("rows:", JSON.stringify({ F: rf, G: rg, docPrice: price }));

        // Sorted by name, case-insensitive; totals are consistent with the rows.
        const names = r.rows.map((x) => x.name);
        assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })));
        const sum = (f: (x: (typeof r.rows)[number]) => number) => Math.round(r.rows.reduce((s, x) => s + f(x), 0) * 100) / 100;
        assert.equal(r.totals.sales, sum((x) => x.sales));
        assert.equal(r.totals.security, sum((x) => x.security));
        assert.equal(r.totals.balance, sum((x) => x.balance));
        assert.equal(r.totals.toCollect, sum((x) => Math.max(x.balance, 0)));
        assert.equal(r.totals.advance, sum((x) => Math.min(x.balance, 0)));
        assert.equal(r.totals.farmersOwing, r.rows.filter((x) => x.balance > 0).length);
        assert.ok(r.totals.advance <= -5000);
        console.log("totals:", JSON.stringify(r.totals), "rows:", r.rows.length);

        // No from: opening is the account opening. No to: today (includes the 1 Dec entry).
        const noFrom = (await svc.summaryReport(tx, scope, { to: range.to })).rows.find((x) => x.farmerId === F.id)!;
        assert.deepEqual([noFrom.opening, noFrom.sales, noFrom.security, noFrom.balance], [1000, A, 800, 200 + A]);
        const open = (await svc.summaryReport(tx, scope)).rows.find((x) => x.farmerId === F.id)!;
        assert.deepEqual([open.opening, open.security, open.balance], [1000, 1000, A]);
        // Range after everything: no entries in range but a balance → still listed, opening = balance.
        const later = (await svc.summaryReport(tx, scope, { from: dhaka("2026-12-10"), to: dhaka("2026-12-20") })).rows.find((x) => x.farmerId === G.id)!;
        assert.deepEqual([later.opening, later.sales, later.security, later.balance], [-5000, 0, 0, -5000]);
        console.log("no-from / no-to / later range ok");

        // Management: one officer → same shape; all → grouped by officer.
        const one = await svc.managementSummaryReport(tx, orgId, { ...range, officerId });
        assert.ok("rows" in one && one.rows.some((x) => x.farmerId === F.id));
        assert.deepEqual(one, r);
        const all = await svc.managementSummaryReport(tx, orgId, range);
        assert.ok("officers" in all);
        const mine = all.officers.find((o) => o.officerId === officerId)!;
        assert.ok(mine && typeof mine.officerName === "string");
        assert.deepEqual(mine.rows, r.rows);
        assert.deepEqual(mine.totals, r.totals);
        const on = all.officers.map((o) => o.officerName);
        assert.deepEqual(on, [...on].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })));
        assert.ok(all.officers.every((o) => o.rows.length > 0));
        console.log("management:", JSON.stringify(all.officers.map((o) => ({ officerName: o.officerName, rows: o.rows.length, totals: o.totals }))));

        // ---- entry mutations: deposit and bankless broiler sale ----
        await svc.setCanAskPrice(tx, orgId, officerId, 48);
        // The list only counts balances of farmers with an account.
        await tx.insert(schema.moneyAccounts).values({ farmerId: G.id, openingBalance: "0", cutoffDate: dhaka("2026-01-01"), createdBy: officerId });
        const listed = await svc.list(tx, scope);
        assert.equal(listed.canAskPrice, 48);
        assert.equal(listed.items.find((x) => x.farmerId === G.id)!.canAsk, 104);
        assert.equal((await svc.list(tx, { orgId })).canAskPrice, null);

        const securityOf = async () => (await tx.select({ s: schema.farmer.securityMoney }).from(schema.farmer).where(eq(schema.farmer.id, F.id)))[0].s;
        const rowOf = async (id: string) => (await tx.select().from(schema.moneyEntries).where(eq(schema.moneyEntries.id, id)))[0];
        const before = await securityOf();
        const depInput = (amount: number) => entryInput.parse({ purpose: "deposit", entryDate: dhaka("2026-12-02").toISOString(), amount, bankCode: "DBBL" });
        const dep = (await svc.createEntry(tx, scope, officerId, F.id, depInput(400))) as { id: string };
        await svc.updateEntry(tx, scope, officerId, dep.id, depInput(450));
        assert.equal((await rowOf(dep.id)).amount, "450");
        await svc.revertEntry(tx, scope, officerId, dep.id, "smoke");
        assert.equal(await securityOf(), before, "deposit never touches security money");

        // Old broiler entry keeps its bank data on edit.
        const saleInput = entryInput.parse({ purpose: "broiler_sale", entryDate: dhaka("2026-11-10").toISOString(), saleEventIds: [sale.id], orderNo: "SO-EDIT" });
        const edited = (await svc.updateEntry(tx, scope, officerId, b.id, saleInput)) as { changed: string[] };
        assert.equal(edited.changed.includes("Bank changed"), false);
        assert.equal((await rowOf(b.id)).bankCode, "DBBL");
        // A new one stores no bank. The service checks ownership, so hand the sale's cycle to F first.
        const [ev] = await tx.select({ cycleId: schema.saleEvents.cycleId, historyId: schema.saleEvents.historyId })
            .from(schema.saleEvents).where(eq(schema.saleEvents.id, sale.id));
        if (ev.cycleId) await tx.update(schema.cycles).set({ farmerId: F.id }).where(eq(schema.cycles.id, ev.cycleId));
        if (ev.historyId) await tx.update(schema.cycleHistory).set({ farmerId: F.id, status: "archived" }).where(eq(schema.cycleHistory.id, ev.historyId));
        await svc.revertEntry(tx, scope, officerId, b.id, "smoke");
        const fresh = (await svc.createEntry(tx, scope, officerId, F.id, saleInput)) as { id: string };
        assert.equal((await rowOf(fresh.id)).bankCode, null);
        console.log("deposit and bankless broiler sale mutations ok");

        // ---- weekly reports: weekStart filter ----
        const frScope: fr.Scope = { orgId, officerId };
        const pre = await fr.wrPrefill(tx, frScope, { weekStart: "2026-12-19" });
        const saved = await fr.wrSave(tx, frScope, wrSaveInput.parse({
            weekStart: "2026-12-19", days: pre.days, feedCondition: pre.feedCondition, marketCondition: pre.marketCondition, docPlan: pre.docPlan, remarks: pre.remarks,
        }));
        await fr.wrSave(tx, frScope, wrSaveInput.parse({
            weekStart: "2026-12-12", days: fr.weekDates("2026-12-12").map((date) => ({ date, newFarm: 0, oldFarm: 0 })),
            feedCondition: "x", marketCondition: "x", docPlan: "1", remarks: "x",
        }));
        const wk = await fr.wrList(tx, frScope, { weekStart: "2026-12-19" });
        assert.deepEqual(wk.map((x: any) => x.id), [saved.id]);
        const mg = await fr.wrList(tx, { orgId, officerId: null }, { weekStart: "2026-12-19" });
        assert.ok(mg.some((x: any) => x.id === saved.id) && mg.every((x: any) => x.weekStart === "2026-12-19"));
        assert.ok((await fr.wrList(tx, frScope, {})).length >= 2);
        assert.equal((await fr.wrList(tx, frScope, { weekStart: "2026-12-05" })).some((x: any) => x.id === saved.id), false);
        console.log("weeklyReports weekStart filter ok", JSON.stringify({ officer: wk.length, managementAllOfficers: mg.length }));
        throw ROLLBACK;
    }).catch((e) => { if (e !== ROLLBACK) throw e; });
    console.log("verify-money-summary-report: ok (rolled back)");
}

main().then(() => pool.end()).catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
