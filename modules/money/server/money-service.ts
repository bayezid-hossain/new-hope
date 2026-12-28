// Money info: DB loaders and mutations, scoped by { orgId, officerId? }.
// Officer routes pin officerId to the caller; management routes leave it unset (org-wide) or narrow it.
import {
    bankBranches, cycleHistory, cycles, farmer, farmerSecurityMoneyLogs, moneyAccountLogs, moneyAccounts,
    member, moneyEntries, moneyEntryLogs, moneyEntrySales, saleEvents, saleReports, user,
} from "@/db/schema";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import {
    buildStatement, canAskDoc, computeLedger, entryAmount, saleValue, type LedgerEntry, type LedgerSale, type StatementRow,
} from "../lib/ledger";
import { round2, type EntryInput, type ListInput } from "./schemas";

export type Scope = { orgId: string; officerId?: string };

/**
 * Applies a requested officer filter to a scope. It can only narrow: the org never changes,
 * and a scope already pinned to an officer keeps its own officerId.
 */
export const narrowScopeToOfficer = (scope: Scope, officerId?: string | null): Scope =>
    scope.officerId || !officerId ? scope : { ...scope, officerId };

const SALE_CONFLICT = "This sale was just added elsewhere";

const pgError = (err: any): { code?: string; constraint?: string } => {
    const e = err?.code ? err : err?.cause;
    return { code: e?.code, constraint: e?.constraint };
};
const isUniqueViolation = (err: any, constraint?: string) => {
    const e = pgError(err);
    return e.code === "23505" && (!constraint || !e.constraint || e.constraint === constraint);
};

// Officers are in Asia/Dhaka (UTC+6, no DST): date-range filters use Dhaka calendar days, like buildStatement.
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const dhakaParts = (d: Date) => { const x = new Date(d.getTime() + DHAKA_OFFSET_MS); return [x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()] as const; };
const dhakaDayStart = (d: Date) => { const [y, m, day] = dhakaParts(d); return new Date(Date.UTC(y, m, day) - DHAKA_OFFSET_MS); };
const dhakaDayEnd = (d: Date) => { const [y, m, day] = dhakaParts(d); return new Date(Date.UTC(y, m, day, 23, 59, 59, 999) - DHAKA_OFFSET_MS); };
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Farmer must be in the org, not deleted, and (officer scope) owned by the officer. */
export async function getScopedFarmer(db: any, scope: Scope, farmerId: string) {
    const f = await db.query.farmer.findFirst({ where: and(eq(farmer.id, farmerId), eq(farmer.organizationId, scope.orgId)) });
    if (!f || f.status === "deleted" || (scope.officerId && f.officerId !== scope.officerId)) {
        throw new TRPCError({ code: "NOT_FOUND", message: "Farmer not found" });
    }
    return f as typeof farmer.$inferSelect;
}

/** Sale type label for a sale: "<bird type> sale", default "Broiler sale". */
const saleTypeLabel = (birdType: string | null | undefined) => `${birdType?.trim() || "Broiler"} sale`;

/** Active farmers in a scope, as a subquery (keeps big id lists out of bind parameters). */
const scopedFarmerIds = (db: any, scope: Scope) => {
    const conds = [eq(farmer.organizationId, scope.orgId), eq(farmer.status, "active")];
    if (scope.officerId) conds.push(eq(farmer.officerId, scope.officerId));
    return db.select({ id: farmer.id }).from(farmer).where(and(...conds));
};

/**
 * Loads entries (with live sale values) for the given farmers, or for every active farmer in a scope.
 * Sale links are joined through money_entries, so entry ids are never sent as bind parameters.
 */
export async function loadEntries(db: any, farmers: string[] | Scope): Promise<Map<string, LedgerEntry[]>> {
    const out = new Map<string, LedgerEntry[]>();
    let entryCond;
    if (Array.isArray(farmers)) {
        if (farmers.length === 0) return out;
        entryCond = inArray(moneyEntries.farmerId, farmers);
    } else {
        entryCond = and(eq(moneyEntries.organizationId, farmers.orgId), inArray(moneyEntries.farmerId, scopedFarmerIds(db, farmers)));
    }
    const rows = await db.select().from(moneyEntries).where(entryCond);
    const links = rows.length === 0 ? [] : await db
        .select({
            entryId: moneyEntrySales.entryId,
            saleEventId: saleEvents.id,
            saleDate: saleEvents.saleDate,
            evWeight: saleEvents.totalWeight,
            evAmount: saleEvents.totalAmount,
            repWeight: saleReports.totalWeight,
            repAmount: saleReports.totalAmount,
            cycleBird: cycles.birdType,
            historyBird: cycleHistory.birdType,
        })
        .from(moneyEntrySales)
        .innerJoin(moneyEntries, eq(moneyEntries.id, moneyEntrySales.entryId))
        .innerJoin(saleEvents, eq(saleEvents.id, moneyEntrySales.saleEventId))
        .leftJoin(saleReports, eq(saleReports.id, saleEvents.selectedReportId))
        .leftJoin(cycles, eq(cycles.id, saleEvents.cycleId))
        .leftJoin(cycleHistory, eq(cycleHistory.id, saleEvents.historyId))
        .where(entryCond);
    const salesByEntry = new Map<string, LedgerSale[]>();
    for (const l of links) {
        const v = saleValue({ totalWeight: l.evWeight, totalAmount: l.evAmount }, l.repAmount == null ? null : { totalWeight: l.repWeight, totalAmount: l.repAmount });
        const list = salesByEntry.get(l.entryId) ?? [];
        list.push({ saleEventId: l.saleEventId, saleDate: l.saleDate, kg: v.kg, amount: v.amount, saleType: saleTypeLabel(l.cycleBird ?? l.historyBird) });
        salesByEntry.set(l.entryId, list);
    }
    for (const r of rows) {
        const sales = (salesByEntry.get(r.id) ?? []).sort((a, b) => b.saleDate.getTime() - a.saleDate.getTime());
        const e: LedgerEntry = {
            id: r.id, purpose: r.purpose, entryDate: r.entryDate, status: r.status,
            amount: r.amount == null ? null : Number(r.amount), sales,
            orderNo: r.orderNo, bankCode: r.bankCode, fromBankCode: r.fromBankCode, bankNote: r.bankNote,
            bankCharge: r.bankCharge == null ? null : Number(r.bankCharge), branchName: r.branchName, note: r.note,
            revertReason: r.revertReason, revertedAmount: r.revertedAmount == null ? null : Number(r.revertedAmount),
            createdAt: r.createdAt,
        };
        const list = out.get(r.farmerId) ?? [];
        list.push(e);
        out.set(r.farmerId, list);
    }
    return out;
}

/** The officer's DOC rate for "Eligible: N DOC" (member.can_ask_price, default 50). */
export async function docRateFor(db: any, orgId: string, officerId: string): Promise<number> {
    const [m] = await db.select({ p: member.canAskPrice }).from(member)
        .where(and(eq(member.organizationId, orgId), eq(member.userId, officerId))).limit(1);
    const v = m ? Number(m.p) : 50;
    return v > 0 ? v : 50;
}

/** Running DOC per farmer (sum of doc on active cycles). */
async function runningDoc(db: any, farmerIds: string[]) {
    const m = new Map<string, number>();
    if (farmerIds.length === 0) return m;
    const rows = await db.select({ farmerId: cycles.farmerId, doc: sql<number>`COALESCE(SUM(${cycles.doc}),0)::int` })
        .from(cycles).where(and(inArray(cycles.farmerId, farmerIds), eq(cycles.status, "active"))).groupBy(cycles.farmerId);
    for (const r of rows) m.set(r.farmerId, Number(r.doc));
    return m;
}

async function loadAccounts(db: any, farmerIds: string[]) {
    const m = new Map<string, { openingBalance: number; cutoffDate: Date }>();
    if (farmerIds.length === 0) return m;
    const rows = await db.select().from(moneyAccounts).where(inArray(moneyAccounts.farmerId, farmerIds));
    for (const r of rows) m.set(r.farmerId, { openingBalance: Number(r.openingBalance), cutoffDate: r.cutoffDate });
    return m;
}

async function getAccount(db: any, farmerId: string) {
    const [a] = await db.select().from(moneyAccounts).where(eq(moneyAccounts.farmerId, farmerId)).limit(1);
    return a ? { openingBalance: Number(a.openingBalance), cutoffDate: a.cutoffDate as Date } : null;
}

/** DOC rate per officer, looked up once per officer. */
const docRateCache = (db: any, orgId: string) => {
    const cache = new Map<string, Promise<number>>();
    return (officerId: string) => {
        if (!cache.has(officerId)) cache.set(officerId, docRateFor(db, orgId, officerId));
        return cache.get(officerId)!;
    };
};

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------

export type ListItem = {
    farmerId: string; name: string; code: string | null; location: string | null; officerId: string;
    opened: boolean; balance: number; canAsk: number | null; runningDoc: number;
};

/** Farmers in scope with balance, Can ask and running DOC. Tiles cover the whole scope (before search/filter). */
export async function list(db: any, scope: Scope, input: Partial<ListInput> = {}) {
    const conds = [eq(farmer.organizationId, scope.orgId), eq(farmer.status, "active")];
    if (scope.officerId) conds.push(eq(farmer.officerId, scope.officerId));
    const farmers = await db.select({
        id: farmer.id, name: farmer.name, code: farmer.code, location: farmer.location, officerId: farmer.officerId,
    }).from(farmer).where(and(...conds));
    const ids = farmers.map((f: any) => f.id as string);
    const [accounts, entries, docs] = await Promise.all([loadAccounts(db, ids), loadEntries(db, scope), runningDoc(db, ids)]);

    const priceOf = docRateCache(db, scope.orgId);

    const all: (ListItem & { entryDates: Date[] })[] = [];
    for (const f of farmers) {
        const acc = accounts.get(f.id);
        const es = entries.get(f.id) ?? [];
        const balance = acc ? computeLedger(acc.openingBalance, es).balance : 0;
        const canAsk = balance < 0 ? canAskDoc(balance, await priceOf(f.officerId)) : null;
        all.push({
            farmerId: f.id, name: f.name, code: f.code, location: f.location, officerId: f.officerId,
            opened: !!acc, balance, canAsk, runningDoc: docs.get(f.id) ?? 0,
            entryDates: es.filter((e) => e.status === "active").map((e) => e.entryDate), // date filter counts active entries only
        });
    }

    const toCollect = { total: 0, count: 0 };
    const advance = { total: 0, count: 0 };
    for (const i of all) {
        if (i.balance > 0) { toCollect.total += i.balance; toCollect.count++; }
        else if (i.balance < 0) { advance.total += i.balance; advance.count++; }
    }

    const q = input.search?.trim().toLowerCase();
    const from = input.from ? dhakaDayStart(input.from) : null;
    const to = input.to ? dhakaDayEnd(input.to) : null;
    const filter = input.filter ?? "all";
    const items = all
        .filter((i) => !q || i.name.toLowerCase().includes(q) || (i.code ?? "").toLowerCase().includes(q))
        .filter((i) => (!from && !to) || i.entryDates.some((d) => (!from || d >= from) && (!to || d <= to)))
        .filter((i) => filter === "all" || (filter === "collect" ? i.balance > 0 : i.balance < 0))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }))
        .map(({ entryDates: _drop, ...rest }) => rest);

    const canAskPrice = scope.officerId ? await docRateFor(db, scope.orgId, scope.officerId) : null;
    return { items, toCollect, advance, canAskPrice };
}

/** Dashboard alert: farmers with a positive balance. */
export async function summary(db: any, scope: Scope) {
    const r = await list(db, scope, { filter: "collect" });
    return {
        total: r.toCollect.total,
        count: r.toCollect.count,
        top: [...r.items].sort((a, b) => b.balance - a.balance).slice(0, 3).map((i) => ({ farmerId: i.farmerId, name: i.name, code: i.code, balance: i.balance })),
        advance: r.advance,
    };
}

export type SummaryReportRow = {
    farmerId: string; code: string | null; name: string; location: string | null;
    opening: number; sales: number; security: number; balance: number;
    status: "Owes" | "Advance" | "Settled"; canAsk: number | null;
};
export type SummaryReportTotals = {
    sales: number; security: number; balance: number; toCollect: number; advance: number; farmersOwing: number;
};
export type SummaryReport = { rows: SummaryReportRow[]; totals: SummaryReportTotals };

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" });

function summaryTotals(rows: SummaryReportRow[]): SummaryReportTotals {
    const t = { sales: 0, security: 0, balance: 0, toCollect: 0, advance: 0, farmersOwing: 0 };
    for (const r of rows) {
        t.sales += r.sales; t.security += r.security; t.balance += r.balance;
        if (r.balance > 0) { t.toCollect += r.balance; t.farmersOwing++; } else if (r.balance < 0) t.advance += r.balance;
    }
    return { ...t, sales: round2(t.sales), security: round2(t.security), balance: round2(t.balance), toCollect: round2(t.toCollect), advance: round2(t.advance) };
}

/** Summary rows for every farmer in scope, each tagged with its officer (batched: a few queries for the whole scope). */
type ScopeFarmer = { id: string; name: string; code: string | null; location: string | null; officerId: string };

/** Every active farmer in scope with its account and entries: three queries for the whole scope. */
async function loadScopeLedgers(db: any, scope: Scope) {
    const conds = [eq(farmer.organizationId, scope.orgId), eq(farmer.status, "active")];
    if (scope.officerId) conds.push(eq(farmer.officerId, scope.officerId));
    const farmers: ScopeFarmer[] = await db.select({
        id: farmer.id, name: farmer.name, code: farmer.code, location: farmer.location, officerId: farmer.officerId,
    }).from(farmer).where(and(...conds));
    const ids = farmers.map((f) => f.id);
    const [accounts, entries] = await Promise.all([loadAccounts(db, ids), loadEntries(db, scope)]);
    return { farmers, accounts, entries };
}

async function officerNames(db: any, officerIds: string[]) {
    const ids = [...new Set(officerIds)];
    const rows = ids.length === 0 ? [] : await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, ids));
    return new Map<string, string>(rows.map((u: any) => [u.id, u.name]));
}

async function summaryRows(db: any, scope: Scope, range: { from?: Date; to?: Date }) {
    const { farmers, accounts, entries } = await loadScopeLedgers(db, scope);
    const priceOf = docRateCache(db, scope.orgId);
    const from = range.from ?? new Date(0);     // no from: everything is in range, opening = account opening
    const to = range.to ?? new Date();

    const rows: (SummaryReportRow & { officerId: string })[] = [];
    for (const f of farmers) {
        const acc = accounts.get(f.id);
        const es = entries.get(f.id) ?? [];
        if (!acc && es.length === 0) continue;
        const st = buildStatement({ openingBalance: acc?.openingBalance ?? 0, entries: es, from, to });
        let sales = 0, security = 0;
        for (const r of st.rows) { if (r.type === "Invoice") sales += r.amount; else security -= r.amount; }
        const balance = round2(st.closing);
        if (!acc && st.rows.length === 0 && balance === 0) continue;
        rows.push({
            farmerId: f.id, code: f.code, name: f.name, location: f.location, officerId: f.officerId,
            opening: round2(st.opening), sales: round2(sales), security: round2(security), balance,
            status: balance > 0 ? "Owes" : balance < 0 ? "Advance" : "Settled",
            canAsk: balance < 0 ? canAskDoc(balance, await priceOf(f.officerId)) : null,
        });
    }
    return rows.sort(byName);
}

const stripOfficer = ({ officerId: _drop, ...r }: SummaryReportRow & { officerId: string }): SummaryReportRow => r;

/**
 * Money summary for [from, to] (Dhaka days): opening at the start of `from`, sales and security in range,
 * balance at the end of `to`. Reverted entries are excluded. Farmers with no account, nothing in range
 * and a zero balance are left out.
 */
export async function summaryReport(db: any, scope: Scope, range: { from?: Date; to?: Date } = {}): Promise<SummaryReport> {
    const rows = (await summaryRows(db, scope, range)).map(stripOfficer);
    return { rows, totals: summaryTotals(rows) };
}

/** Management: one officer's summary, or (no officerId) one block per officer with rows, sorted by officer name. */
export async function managementSummaryReport(db: any, orgId: string, input: { from?: Date; to?: Date; officerId?: string | null } = {}) {
    if (input.officerId) return summaryReport(db, narrowScopeToOfficer({ orgId }, input.officerId), input);
    const all = await summaryRows(db, { orgId }, input);
    const byOfficer = new Map<string, SummaryReportRow[]>();
    for (const r of all) {
        const list = byOfficer.get(r.officerId) ?? [];
        list.push(stripOfficer(r));
        byOfficer.set(r.officerId, list);
    }
    const officerIds = [...byOfficer.keys()];
    const nameOf = await officerNames(db, officerIds);
    const officers = officerIds
        .map((officerId) => {
            const rows = byOfficer.get(officerId)!;
            return { officerId, officerName: nameOf.get(officerId) ?? "Unknown officer", rows, totals: summaryTotals(rows) };
        })
        .sort((a, b) => a.officerName.localeCompare(b.officerName, undefined, { sensitivity: "base" }));
    return { officers };
}

export type StatementFarmer = {
    farmerId: string; officerId: string; officerName: string;
    farmer: { code: string | null; name: string; location: string | null };
    from: Date; to: Date;
    opening: number; rows: StatementRow[]; totalKg: number; closing: number;
    status: "Owes" | "Advance" | "Settled";
};

/**
 * One statement per farmer in scope (same maths as `statement`), batched like summaryReport.
 * Same inclusion as the summary: farmers with an account, or with entries in range or a non-zero balance.
 * No from: from the account cutoff (or earliest entry if older), so opening = account opening. No to: today.
 * Farmers without an account start from 0. Sorted by officer name, then farmer name.
 */
export async function statements(db: any, scope: Scope, range: { from?: Date; to?: Date } = {}): Promise<{ farmers: StatementFarmer[] }> {
    const { farmers, accounts, entries } = await loadScopeLedgers(db, scope);
    const to = range.to ?? new Date();
    const out: Omit<StatementFarmer, "officerName">[] = [];
    for (const f of farmers) {
        const acc = accounts.get(f.id);
        const es = entries.get(f.id) ?? [];
        if (!acc && es.length === 0) continue;
        let from = range.from;
        if (!from) {
            const times = es.filter((e) => e.status === "active").map((e) => e.entryDate.getTime());
            if (acc) times.push(acc.cutoffDate.getTime());
            from = times.length ? new Date(Math.min(...times)) : to;
        }
        const st = buildStatement({ openingBalance: acc?.openingBalance ?? 0, entries: es, from, to });
        const balance = round2(st.closing);
        if (!acc && st.rows.length === 0 && balance === 0) continue;
        out.push({
            farmerId: f.id, officerId: f.officerId, farmer: { code: f.code, name: f.name, location: f.location }, from, to,
            ...st, status: balance > 0 ? "Owes" : balance < 0 ? "Advance" : "Settled",
        });
    }
    const nameOf = await officerNames(db, out.map((r) => r.officerId));
    const cmp = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });
    const rows = out.map((r) => ({ ...r, officerName: nameOf.get(r.officerId) ?? "Unknown officer" }))
        .sort((a, b) => cmp(a.officerName, b.officerName) || a.officerId.localeCompare(b.officerId) || cmp(a.farmer.name, b.farmer.name));
    return { farmers: rows };
}

export async function farmerDetail(db: any, scope: Scope, farmerId: string) {
    const f = await getScopedFarmer(db, scope, farmerId);
    const [account, entriesMap, docs, docPrice] = await Promise.all([
        getAccount(db, farmerId), loadEntries(db, [farmerId]), runningDoc(db, [farmerId]), docRateFor(db, scope.orgId, f.officerId),
    ]);
    const entries = entriesMap.get(farmerId) ?? [];
    const ledger = computeLedger(account?.openingBalance ?? 0, entries);

    const logs: Record<string, Array<{ kind: string; reason: string | null; changedAt: Date; changedByName: string | null }>> = {};
    if (entries.length > 0) {
        const rows = await db.select({
            entryId: moneyEntryLogs.entryId, kind: moneyEntryLogs.kind, reason: moneyEntryLogs.reason,
            changedAt: moneyEntryLogs.changedAt, changedByName: user.name,
        }).from(moneyEntryLogs)
            .leftJoin(user, eq(user.id, moneyEntryLogs.changedBy))
            .where(inArray(moneyEntryLogs.entryId, entries.map((e) => e.id)))
            .orderBy(desc(moneyEntryLogs.changedAt));
        for (const r of rows) (logs[r.entryId] ??= []).push({ kind: r.kind, reason: r.reason, changedAt: r.changedAt, changedByName: r.changedByName });
    }
    const accountLogs = await db.select({
        kind: moneyAccountLogs.kind, changedAt: moneyAccountLogs.changedAt, changedByName: user.name,
    }).from(moneyAccountLogs)
        .leftJoin(user, eq(user.id, moneyAccountLogs.changedBy))
        .where(eq(moneyAccountLogs.farmerId, farmerId))
        .orderBy(desc(moneyAccountLogs.changedAt));

    return {
        farmer: { id: f.id, name: f.name, code: f.code, location: f.location, securityMoney: Number(f.securityMoney), officerId: f.officerId },
        account,
        balance: ledger.balance,
        canAsk: canAskDoc(ledger.balance, docPrice),
        docPrice,
        runningDoc: docs.get(farmerId) ?? 0,
        rows: ledger.rows,
        logs,
        accountLogs,
    };
}

/** Sales of the farmer (via active cycle or archived history), optionally narrowed to some sale ids. */
function farmerSalesQuery(db: any, farmerId: string, saleEventIds?: string[]) {
    const ofFarmer = or(
        inArray(saleEvents.cycleId, db.select({ id: cycles.id }).from(cycles).where(eq(cycles.farmerId, farmerId))),
        inArray(saleEvents.historyId, db.select({ id: cycleHistory.id }).from(cycleHistory).where(eq(cycleHistory.farmerId, farmerId))),
    );
    return db.select({
        saleEventId: saleEvents.id,
        saleDate: saleEvents.saleDate,
        evWeight: saleEvents.totalWeight,
        evAmount: saleEvents.totalAmount,
        repWeight: saleReports.totalWeight,
        repAmount: saleReports.totalAmount,
        cycleName: sql<string | null>`COALESCE(${cycles.name}, ${cycleHistory.cycleName})`,
        doc: sql<number | null>`COALESCE(${cycles.doc}, ${cycleHistory.doc})`,
        cycleBird: cycles.birdType,
        historyBird: cycleHistory.birdType,
        historyStatus: cycleHistory.status,
    })
        .from(saleEvents)
        .leftJoin(saleReports, eq(saleReports.id, saleEvents.selectedReportId))
        .leftJoin(cycles, eq(cycles.id, saleEvents.cycleId))
        .leftJoin(cycleHistory, eq(cycleHistory.id, saleEvents.historyId))
        .where(saleEventIds ? and(ofFarmer, inArray(saleEvents.id, saleEventIds)) : ofFarmer);
}

/** A sale whose archived cycle was deleted can't be picked into a new entry (it may stay where it already is). */
const inDeletedCycle = (s: { historyStatus: string | null }) => s.historyStatus === "deleted";

export async function availableSales(db: any, scope: Scope, input: { farmerId: string; includeOlder?: boolean; entryId?: string }) {
    await getScopedFarmer(db, scope, input.farmerId);
    if (input.entryId) {
        const [e] = await db.select({ farmerId: moneyEntries.farmerId }).from(moneyEntries).where(eq(moneyEntries.id, input.entryId)).limit(1);
        if (!e || e.farmerId !== input.farmerId) throw new TRPCError({ code: "NOT_FOUND", message: "Entry not found" });
    }
    const account = await getAccount(db, input.farmerId);
    const sales = await farmerSalesQuery(db, input.farmerId).orderBy(desc(saleEvents.saleDate));
    const ids = sales.map((s: any) => s.saleEventId as string);
    const links = ids.length === 0 ? [] : await db.select({ saleEventId: moneyEntrySales.saleEventId, entryId: moneyEntrySales.entryId })
        .from(moneyEntrySales)
        .where(and(inArray(moneyEntrySales.saleEventId, ids), eq(moneyEntrySales.active, true)));
    const linkOf = new Map<string, string>(links.map((l: any) => [l.saleEventId, l.entryId]));

    const out = [];
    for (const s of sales) {
        const linked = linkOf.get(s.saleEventId);
        const inThisEntry = !!input.entryId && linked === input.entryId;
        if (linked && !inThisEntry) continue;
        if (inDeletedCycle(s) && !inThisEntry) continue;
        const olderThanCutoff = !!account && s.saleDate < account.cutoffDate;
        if (olderThanCutoff && !input.includeOlder && !inThisEntry) continue;
        const v = saleValue({ totalWeight: s.evWeight, totalAmount: s.evAmount }, s.repAmount == null ? null : { totalWeight: s.repWeight, totalAmount: s.repAmount });
        out.push({
            saleEventId: s.saleEventId as string, saleDate: s.saleDate as Date, kg: v.kg, amount: v.amount,
            saleType: saleTypeLabel(s.cycleBird ?? s.historyBird), cycleName: s.cycleName as string | null,
            doc: s.doc == null ? null : Number(s.doc), olderThanCutoff, inThisEntry,
        });
    }
    return out;
}

export async function statement(db: any, scope: Scope, input: { farmerId: string; from: Date; to: Date }) {
    const f = await getScopedFarmer(db, scope, input.farmerId);
    const account = await getAccount(db, input.farmerId);
    if (!account) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Set the opening balance first" });
    const entries = (await loadEntries(db, [input.farmerId])).get(input.farmerId) ?? [];
    const [officer] = await db.select({ name: user.name }).from(user).where(eq(user.id, f.officerId)).limit(1);
    return {
        farmer: { name: f.name, code: f.code, location: f.location },
        preparedBy: (officer?.name as string | undefined) ?? null,
        ...buildStatement({ openingBalance: account.openingBalance, entries, from: input.from, to: input.to }),
    };
}

/** Branch suggestions for a bank, shared across all organizations. */
export async function branches(db: any, _scope: Scope, input: { bankCode: string; q?: string }) {
    const q = input.q?.trim() ?? "";
    const conds = [eq(bankBranches.bankCode, input.bankCode)];
    if (q) conds.push(ilike(bankBranches.name, `%${escapeLike(q)}%`));
    const rows = await db.selectDistinctOn([sql`lower(${bankBranches.name})`], { name: bankBranches.name })
        .from(bankBranches)
        .where(and(...conds))
        .orderBy(sql`lower(${bankBranches.name})`, asc(bankBranches.name))
        .limit(30);
    return rows.map((r: any) => ({ name: r.name as string }));
}

// ---------------------------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------------------------

export async function openAccount(db: any, scope: Scope, userId: string, input: { farmerId: string; openingBalance: number; cutoffDate: Date }) {
    await getScopedFarmer(db, scope, input.farmerId);
    try {
        return await db.transaction(async (tx: any) => {
            const existing = await getAccount(tx, input.farmerId);
            if (existing) throw new TRPCError({ code: "CONFLICT", message: "Opening balance is already set for this farmer" });
            await tx.insert(moneyAccounts).values({
                farmerId: input.farmerId, openingBalance: String(input.openingBalance), cutoffDate: input.cutoffDate, createdBy: userId,
            });
            await tx.insert(moneyAccountLogs).values({ farmerId: input.farmerId, kind: "Opened", changedBy: userId });
            return { ok: true as const };
        });
    } catch (err) {
        if (isUniqueViolation(err)) throw new TRPCError({ code: "CONFLICT", message: "Opening balance is already set for this farmer" });
        throw err;
    }
}

export async function updateAccount(db: any, scope: Scope, userId: string, input: { farmerId: string; openingBalance?: number; cutoffDate?: Date }) {
    await getScopedFarmer(db, scope, input.farmerId);
    return db.transaction(async (tx: any) => {
        const [acc] = await tx.select().from(moneyAccounts).where(eq(moneyAccounts.farmerId, input.farmerId)).for("update");
        if (!acc) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Set the opening balance first" });
        const kinds: string[] = [];
        const set: Record<string, unknown> = {};
        if (input.openingBalance !== undefined && input.openingBalance !== Number(acc.openingBalance)) {
            set.openingBalance = String(input.openingBalance);
            kinds.push("Opening balance changed");
        }
        if (input.cutoffDate !== undefined && input.cutoffDate.getTime() !== new Date(acc.cutoffDate).getTime()) {
            set.cutoffDate = input.cutoffDate;
            kinds.push("Cutoff date changed");
        }
        if (kinds.length === 0) return { ok: true as const };
        await tx.update(moneyAccounts).set({ ...set, updatedAt: new Date() }).where(eq(moneyAccounts.id, acc.id));
        await tx.insert(moneyAccountLogs).values(kinds.map((kind) => ({ farmerId: input.farmerId, kind, changedBy: userId })));
        return { ok: true as const };
    });
}

/**
 * Adds (add - sub) to farmer.securityMoney and logs it. add/sub are numeric strings and all maths is
 * done in SQL numeric, so the stored value and the log stay exact. Skipped when the delta is 0.
 */
async function adjustSecurity(tx: any, farmerId: string, delta: { add?: string | null; sub?: string | null }, userId: string, reason: string) {
    const d = sql`(${delta.add ?? "0"}::numeric - ${delta.sub ?? "0"}::numeric)`;
    const [row] = await tx.update(farmer)
        .set({ securityMoney: sql`${farmer.securityMoney} + ${d}`, updatedAt: new Date() })
        .where(and(eq(farmer.id, farmerId), sql`${d} <> 0`))
        .returning({
            newAmount: sql<string>`${farmer.securityMoney}::text`,
            previousAmount: sql<string>`(${farmer.securityMoney} - ${d})::text`,
        });
    if (!row) return; // delta 0 (or farmer gone): nothing changed, nothing to log
    await tx.insert(farmerSecurityMoneyLogs).values({
        farmerId, previousAmount: row.previousAmount, newAmount: row.newAmount, changedBy: userId, reason,
    });
}

/** Saves a typed branch for suggestions unless the same bank already has it (any org, case-insensitive). */
async function rememberBranch(tx: any, orgId: string, bankCode: string, name: string | null) {
    const n = name?.trim();
    if (!n) return;
    const [hit] = await tx.select({ id: bankBranches.id }).from(bankBranches)
        .where(and(eq(bankBranches.bankCode, bankCode), sql`lower(${bankBranches.name}) = lower(${n})`)).limit(1);
    if (!hit) await tx.insert(bankBranches).values({ bankCode, name: n, organizationId: orgId });
}

/**
 * Checks every sale belongs to the farmer, none is in another active entry, and no newly picked sale
 * is in a deleted cycle. `alreadyInEntry` are sales already linked to the entry being edited.
 */
async function assertSalesUsable(tx: any, farmerId: string, saleEventIds: string[], exceptEntryId?: string, alreadyInEntry: Set<string> = new Set()) {
    const own = await farmerSalesQuery(tx, farmerId, saleEventIds);
    if (own.length !== saleEventIds.length) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A picked sale doesn't belong to this farmer" });
    }
    if (own.some((s: any) => inDeletedCycle(s) && !alreadyInEntry.has(s.saleEventId))) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "A picked sale is in a deleted cycle" });
    }
    const conds = [inArray(moneyEntrySales.saleEventId, saleEventIds), eq(moneyEntrySales.active, true)];
    if (exceptEntryId) conds.push(ne(moneyEntrySales.entryId, exceptEntryId));
    const [taken] = await tx.select({ id: moneyEntrySales.id }).from(moneyEntrySales).where(and(...conds)).limit(1);
    if (taken) throw new TRPCError({ code: "CONFLICT", message: SALE_CONFLICT });
}

/** Bank columns for deposit and security money; a broiler sale stores none (null). */
const bankFields = (i: EntryInput) => i.purpose === "broiler_sale"
    ? { bankCode: null, fromBankCode: null, bankNote: null, bankCharge: null, branchName: null, note: i.note }
    : {
        bankCode: i.bankCode, fromBankCode: i.fromBankCode, bankNote: i.bankNote,
        bankCharge: i.bankCharge == null ? null : String(i.bankCharge), branchName: i.branchName, note: i.note,
    };

/** Runs a transaction, turning a race on the active-sale unique index into CONFLICT. */
async function withSaleConflict<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn();
    } catch (err) {
        if (isUniqueViolation(err, "uq_money_entry_sales_active_sale")) throw new TRPCError({ code: "CONFLICT", message: SALE_CONFLICT });
        throw err;
    }
}

export async function createEntry(db: any, scope: Scope, userId: string, farmerId: string, input: EntryInput) {
    const f = await getScopedFarmer(db, scope, farmerId);
    return withSaleConflict(() => db.transaction(async (tx: any) => {
        const account = await getAccount(tx, farmerId);
        if (!account) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Set the opening balance first" });

        const base = {
            organizationId: f.organizationId, officerId: f.officerId, farmerId, purpose: input.purpose,
            entryDate: input.entryDate, createdBy: userId, ...bankFields(input),
        };
        let id: string;
        if (input.purpose === "broiler_sale") {
            const saleIds = [...new Set(input.saleEventIds)];
            await assertSalesUsable(tx, farmerId, saleIds);
            const [row] = await tx.insert(moneyEntries).values({ ...base, amount: null, orderNo: input.orderNo }).returning({ id: moneyEntries.id });
            id = row.id;
            await tx.insert(moneyEntrySales).values(saleIds.map((saleEventId) => ({ entryId: id, saleEventId, active: true })));
        } else {
            const [row] = await tx.insert(moneyEntries).values({ ...base, amount: String(input.amount), orderNo: null }).returning({ id: moneyEntries.id });
            id = row.id;
            if (input.purpose === "security_money") {
                await adjustSecurity(tx, farmerId, { add: String(input.amount) }, userId, "Money info entry");
            }
            await rememberBranch(tx, scope.orgId, input.bankCode, input.branchName);
        }
        await tx.insert(moneyEntryLogs).values({ entryId: id, kind: "Created", changedBy: userId });
        return { id };
    }));
}

/** Entry must exist and belong to a farmer in scope. */
async function getScopedEntry(db: any, scope: Scope, entryId: string) {
    const [e] = await db.select().from(moneyEntries).where(and(eq(moneyEntries.id, entryId), eq(moneyEntries.organizationId, scope.orgId))).limit(1);
    if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "Entry not found" });
    await getScopedFarmer(db, scope, e.farmerId);
    return e as typeof moneyEntries.$inferSelect;
}

const sameNum = (a: string | null, b: number | null) => (a == null ? null : Number(a)) === b;

export async function updateEntry(db: any, scope: Scope, userId: string, entryId: string, input: EntryInput) {
    await getScopedEntry(db, scope, entryId);
    return withSaleConflict(() => db.transaction(async (tx: any) => {
        const [e] = await tx.select().from(moneyEntries).where(eq(moneyEntries.id, entryId)).for("update");
        if (!e) throw new TRPCError({ code: "NOT_FOUND", message: "Entry not found" });
        if (e.status !== "active") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Reverted entries can't be edited" });
        if (input.purpose !== e.purpose) throw new TRPCError({ code: "BAD_REQUEST", message: "Purpose can't be changed" });

        const kinds: string[] = [];
        // A broiler sale edit leaves the bank columns alone, so older entries keep their bank data.
        const set: Record<string, unknown> = input.purpose === "broiler_sale"
            ? { entryDate: input.entryDate, note: input.note, updatedAt: new Date() }
            : { entryDate: input.entryDate, ...bankFields(input), updatedAt: new Date() };

        if (input.purpose === "broiler_sale") {
            const saleIds = [...new Set(input.saleEventIds)];
            const current = await tx.select({ saleEventId: moneyEntrySales.saleEventId }).from(moneyEntrySales).where(eq(moneyEntrySales.entryId, entryId));
            const before = current.map((r: any) => r.saleEventId as string).sort();
            const after = [...saleIds].sort();
            if (before.join(",") !== after.join(",")) {
                await assertSalesUsable(tx, e.farmerId, saleIds, entryId, new Set(before));
                await tx.delete(moneyEntrySales).where(eq(moneyEntrySales.entryId, entryId));
                await tx.insert(moneyEntrySales).values(saleIds.map((saleEventId) => ({ entryId, saleEventId, active: true })));
                kinds.push("Sales changed");
            }
            set.orderNo = input.orderNo;
            if ((e.orderNo ?? null) !== input.orderNo) kinds.push("Order no changed");
        } else {
            const oldAmount = Number(e.amount ?? 0);
            if (input.amount !== oldAmount) {
                set.amount = String(input.amount);
                if (input.purpose === "security_money") {
                    await adjustSecurity(tx, e.farmerId, { add: String(input.amount), sub: e.amount }, userId, "Money info entry edited");
                }
                kinds.push("Amount changed");
            }
        }

        if (new Date(e.entryDate).getTime() !== input.entryDate.getTime()) kinds.push("Date changed");
        if (input.purpose !== "broiler_sale") {
            if (e.bankCode !== input.bankCode || (e.fromBankCode ?? null) !== input.fromBankCode || (e.bankNote ?? null) !== input.bankNote
                || !sameNum(e.bankCharge, input.bankCharge) || (e.branchName ?? null) !== input.branchName) kinds.push("Bank changed");
        }
        if ((e.note ?? null) !== input.note) kinds.push("Note changed");

        await tx.update(moneyEntries).set(set).where(eq(moneyEntries.id, entryId));
        if (input.purpose !== "broiler_sale") await rememberBranch(tx, scope.orgId, input.bankCode, input.branchName);
        if (kinds.length > 0) await tx.insert(moneyEntryLogs).values(kinds.map((kind) => ({ entryId, kind, changedBy: userId })));
        return { id: entryId, changed: kinds };
    }));
}

export async function revertEntry(db: any, scope: Scope, userId: string, entryId: string, reason: string) {
    const why = reason.trim();
    if (why.length < 1 || why.length > 300) throw new TRPCError({ code: "BAD_REQUEST", message: "Give a reason (up to 300 characters)" });
    const entry = await getScopedEntry(db, scope, entryId);
    return db.transaction(async (tx: any) => {
        const [e] = await tx.select().from(moneyEntries).where(eq(moneyEntries.id, entryId)).for("update");
        if (!e || e.status !== "active") throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This entry is already reverted" });
        const ledgerEntry = ((await loadEntries(tx, [entry.farmerId])).get(entry.farmerId) ?? []).find((x) => x.id === entryId)!;
        const amount = entryAmount(ledgerEntry);
        await tx.update(moneyEntries).set({
            status: "reverted", revertReason: why, revertedAmount: String(amount), updatedAt: new Date(),
        }).where(eq(moneyEntries.id, entryId));
        await tx.update(moneyEntrySales).set({ active: false }).where(eq(moneyEntrySales.entryId, entryId));
        if (e.purpose === "security_money") {
            await adjustSecurity(tx, e.farmerId, { sub: e.amount }, userId, "Money info entry reverted");
        }
        await tx.insert(moneyEntryLogs).values({ entryId, kind: "Reverted", reason: why, changedBy: userId });
        return { id: entryId, revertedAmount: amount };
    });
}

export async function setFarmerCode(db: any, scope: Scope, input: { farmerId: string; code: string | null }) {
    await getScopedFarmer(db, scope, input.farmerId);
    const code = input.code?.trim() || null;
    try {
        await db.update(farmer).set({ code, updatedAt: new Date() }).where(eq(farmer.id, input.farmerId));
    } catch (err) {
        if (isUniqueViolation(err)) {
            throw new TRPCError({ code: "CONFLICT", message: `Another farmer in this organization already has code ${code}` });
        }
        throw err;
    }
    return { farmerId: input.farmerId, code };
}

/** Sets the caller's own DOC rate in this org. */
export async function setCanAskPrice(db: any, orgId: string, userId: string, price: number) {
    if (!(price > 0) || price > 100000) throw new TRPCError({ code: "BAD_REQUEST", message: "Enter a rate above 0" });
    const rows = await db.update(member).set({ canAskPrice: String(round2(price)), updatedAt: new Date() })
        .where(and(eq(member.organizationId, orgId), eq(member.userId, userId))).returning({ id: member.id });
    if (rows.length === 0) throw new TRPCError({ code: "NOT_FOUND", message: "Membership not found" });
    return { price: round2(price) };
}
