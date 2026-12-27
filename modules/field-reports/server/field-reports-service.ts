// Field reports: new farm (prospect) visits and Saturday..Thursday weekly reports.
// Scope: officer routes pin officerId to the caller; management passes an officer filter or null (whole org).
import { farmerVisitReports, newFarmVisits, user, weeklyReports, type WeeklyReportDay } from "@/db/schema";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, gte, ilike, lte, or, sql } from "drizzle-orm";
import type { NfvFields, NfvListInput, WrSaveInput } from "./schemas";

type Db = any;
export type Scope = { orgId: string; officerId: string | null };

export const WEEKLY_DEFAULTS = {
    feedCondition: "The current feed condition is average. Please ensure that the quality remains stable and consistent.",
    marketCondition: "Coccidiosis, Indigestion, E.Coli & CRD due to fluctuating weather pattern",
    docPlan: "20000",
    remarks: "Farmers payment needs fast",
} as const;

// Officers are in Asia/Dhaka (UTC+6, no DST).
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
export const dhakaToday = (now = new Date()) => new Date(now.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
export const addDays = (ymd: string, n: number) => {
    const d = new Date(`${ymd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
};
export const isSaturday = (ymd: string) => new Date(`${ymd}T00:00:00Z`).getUTCDay() === 6;
/** Sat..Thu dates of the week starting at weekStart. */
export const weekDates = (weekStart: string) => Array.from({ length: 6 }, (_, i) => addDays(weekStart, i));

const requireOfficer = (scope: Scope): string => {
    if (!scope.officerId) throw new TRPCError({ code: "FORBIDDEN", message: "Only officers can change field reports" });
    return scope.officerId;
};
const assertSaturday = (weekStart: string) => {
    if (!isSaturday(weekStart)) throw new TRPCError({ code: "BAD_REQUEST", message: "Week must start on a Saturday" });
};

// ======================= New farm visits =======================

const nfvSelect = {
    id: newFarmVisits.id,
    officerId: newFarmVisits.officerId,
    officerName: user.name,
    visitDate: newFarmVisits.visitDate,
    location: newFarmVisits.location,
    farmerName: newFarmVisits.farmerName,
    cap: newFarmVisits.cap,
    feed: newFarmVisits.feed,
    doc: newFarmVisits.doc,
    company: newFarmVisits.company,
    note: newFarmVisits.note,
    createdAt: newFarmVisits.createdAt,
    updatedAt: newFarmVisits.updatedAt,
};

const nfvScopeCond = (scope: Scope) => and(
    eq(newFarmVisits.organizationId, scope.orgId),
    scope.officerId ? eq(newFarmVisits.officerId, scope.officerId) : undefined,
);

export async function nfvList(db: Db, scope: Scope, input: Omit<NfvListInput, "officerId"> = {}) {
    const conds = [nfvScopeCond(scope)];
    if (input.from) conds.push(gte(newFarmVisits.visitDate, input.from));
    if (input.to) conds.push(lte(newFarmVisits.visitDate, input.to));
    const q = input.search?.trim();
    if (q) {
        const pat = `%${escapeLike(q)}%`;
        conds.push(or(ilike(newFarmVisits.farmerName, pat), ilike(newFarmVisits.location, pat)));
    }
    return db.select(nfvSelect).from(newFarmVisits)
        .leftJoin(user, eq(user.id, newFarmVisits.officerId))
        .where(and(...conds))
        .orderBy(desc(newFarmVisits.visitDate), desc(newFarmVisits.createdAt));
}

async function nfvGet(db: Db, scope: Scope, id: string) {
    const [row] = await db.select(nfvSelect).from(newFarmVisits)
        .leftJoin(user, eq(user.id, newFarmVisits.officerId))
        .where(and(eq(newFarmVisits.id, id), nfvScopeCond(scope))).limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "New farm visit not found" });
    return row;
}

const assertNotFuture = (visitDate: string) => {
    if (visitDate > dhakaToday()) throw new TRPCError({ code: "BAD_REQUEST", message: "Visit date cannot be in the future" });
};

export async function nfvCreate(db: Db, scope: Scope, input: NfvFields) {
    const officerId = requireOfficer(scope);
    assertNotFuture(input.visitDate);
    const [row] = await db.insert(newFarmVisits).values({ organizationId: scope.orgId, officerId, ...input })
        .returning({ id: newFarmVisits.id });
    return nfvGet(db, scope, row.id);
}

export async function nfvUpdate(db: Db, scope: Scope, id: string, input: NfvFields) {
    const officerId = requireOfficer(scope);
    assertNotFuture(input.visitDate);
    const rows = await db.update(newFarmVisits).set({ ...input, updatedAt: new Date() })
        .where(and(eq(newFarmVisits.id, id), eq(newFarmVisits.organizationId, scope.orgId), eq(newFarmVisits.officerId, officerId)))
        .returning({ id: newFarmVisits.id });
    if (rows.length === 0) throw new TRPCError({ code: "NOT_FOUND", message: "New farm visit not found" });
    return nfvGet(db, scope, id);
}

export async function nfvDelete(db: Db, scope: Scope, id: string) {
    const officerId = requireOfficer(scope);
    const rows = await db.delete(newFarmVisits)
        .where(and(eq(newFarmVisits.id, id), eq(newFarmVisits.organizationId, scope.orgId), eq(newFarmVisits.officerId, officerId)))
        .returning({ id: newFarmVisits.id });
    if (rows.length === 0) throw new TRPCError({ code: "NOT_FOUND", message: "New farm visit not found" });
    return { id };
}

/** Distinct non-empty past values, most recently used first, max 20 each. */
export async function nfvSuggestions(db: Db, scope: Scope) {
    const col = async (c: any) => {
        const rows = await db.select({ v: sql<string>`btrim(${c})` })
            .from(newFarmVisits)
            .where(and(nfvScopeCond(scope), sql`btrim(${c}) <> ''`))
            .groupBy(sql`btrim(${c})`)
            .orderBy(sql`max(${newFarmVisits.visitDate}) desc`, sql`max(${newFarmVisits.createdAt}) desc`)
            .limit(20);
        return rows.map((r: { v: string }) => r.v);
    };
    const [location, feed, doc, company] = await Promise.all([
        col(newFarmVisits.location), col(newFarmVisits.feed), col(newFarmVisits.doc), col(newFarmVisits.company),
    ]);
    return { location, feed, doc, company };
}

// ======================= Weekly reports =======================

const totalsOf = (days: WeeklyReportDay[]) => {
    const newFarm = days.reduce((s, d) => s + (d.newFarm || 0), 0);
    const oldFarm = days.reduce((s, d) => s + (d.oldFarm || 0), 0);
    return { newFarm, oldFarm, grand: newFarm + oldFarm };
};

const wrSelect = {
    id: weeklyReports.id,
    officerId: weeklyReports.officerId,
    officerName: user.name,
    weekStart: weeklyReports.weekStart,
    weekEnd: weeklyReports.weekEnd,
    days: weeklyReports.days,
    feedCondition: weeklyReports.feedCondition,
    marketCondition: weeklyReports.marketCondition,
    docPlan: weeklyReports.docPlan,
    remarks: weeklyReports.remarks,
    createdAt: weeklyReports.createdAt,
    updatedAt: weeklyReports.updatedAt,
};
const withTotals = <T extends { days: WeeklyReportDay[] }>(r: T) => ({ ...r, totals: totalsOf(r.days) });

const wrScopeCond = (scope: Scope) => and(
    eq(weeklyReports.organizationId, scope.orgId),
    scope.officerId ? eq(weeklyReports.officerId, scope.officerId) : undefined,
);

/** Reports in scope, newest week first. weekStart = one week; weekFrom/weekTo = inclusive range of weekStart. */
export async function wrList(db: Db, scope: Scope, input: { weekStart?: string | null; weekFrom?: string | null; weekTo?: string | null } = {}) {
    const rows = await db.select(wrSelect).from(weeklyReports)
        .leftJoin(user, eq(user.id, weeklyReports.officerId))
        .where(and(
            wrScopeCond(scope),
            input.weekStart ? eq(weeklyReports.weekStart, input.weekStart) : undefined,
            input.weekFrom ? gte(weeklyReports.weekStart, input.weekFrom) : undefined,
            input.weekTo ? lte(weeklyReports.weekStart, input.weekTo) : undefined,
        ))
        .orderBy(desc(weeklyReports.weekStart), desc(weeklyReports.updatedAt));
    return rows.map(withTotals);
}

export async function wrGet(db: Db, scope: Scope, id: string) {
    const [row] = await db.select(wrSelect).from(weeklyReports)
        .leftJoin(user, eq(user.id, weeklyReports.officerId))
        .where(and(eq(weeklyReports.id, id), wrScopeCond(scope))).limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Weekly report not found" });
    return withTotals(row);
}

async function wrByWeek(db: Db, scope: Scope, officerId: string, weekStart: string) {
    const [row] = await db.select(wrSelect).from(weeklyReports)
        .leftJoin(user, eq(user.id, weeklyReports.officerId))
        .where(and(eq(weeklyReports.organizationId, scope.orgId), eq(weeklyReports.officerId, officerId), eq(weeklyReports.weekStart, weekStart)))
        .limit(1);
    return row ? withTotals(row) : null;
}

export async function wrPrefill(db: Db, scope: Scope, input: { weekStart: string }) {
    const officerId = requireOfficer(scope);
    assertSaturday(input.weekStart);
    const dates = weekDates(input.weekStart);
    const weekEnd = dates[5];

    const [newRows, oldRows, [last], existing] = await Promise.all([
        db.select({ date: newFarmVisits.visitDate, n: sql<number>`count(*)::int` }).from(newFarmVisits)
            .where(and(eq(newFarmVisits.organizationId, scope.orgId), eq(newFarmVisits.officerId, officerId),
                gte(newFarmVisits.visitDate, input.weekStart), lte(newFarmVisits.visitDate, weekEnd)))
            .groupBy(newFarmVisits.visitDate),
        // Old farm = farmer visit reports this officer wrote (created_by), per spec.
        db.select({ date: farmerVisitReports.visitDate, n: sql<number>`count(*)::int` }).from(farmerVisitReports)
            .where(and(eq(farmerVisitReports.organizationId, scope.orgId), eq(farmerVisitReports.createdBy, officerId),
                gte(farmerVisitReports.visitDate, input.weekStart), lte(farmerVisitReports.visitDate, weekEnd)))
            .groupBy(farmerVisitReports.visitDate),
        db.select({
            feedCondition: weeklyReports.feedCondition, marketCondition: weeklyReports.marketCondition,
            docPlan: weeklyReports.docPlan, remarks: weeklyReports.remarks,
        }).from(weeklyReports)
            .where(and(eq(weeklyReports.organizationId, scope.orgId), eq(weeklyReports.officerId, officerId)))
            .orderBy(desc(weeklyReports.weekStart)).limit(1),
        wrByWeek(db, scope, officerId, input.weekStart),
    ]);
    const newBy = new Map<string, number>(newRows.map((r: any) => [String(r.date), Number(r.n)]));
    const oldBy = new Map<string, number>(oldRows.map((r: any) => [String(r.date), Number(r.n)]));
    const days: WeeklyReportDay[] = dates.map((date) => ({ date, newFarm: newBy.get(date) ?? 0, oldFarm: oldBy.get(date) ?? 0 }));
    const text = last ?? WEEKLY_DEFAULTS;
    return {
        weekStart: input.weekStart,
        weekEnd,
        days,
        totals: totalsOf(days),
        feedCondition: text.feedCondition,
        marketCondition: text.marketCondition,
        docPlan: text.docPlan,
        remarks: text.remarks,
        existing,
    };
}

/** Upsert on (officer, weekStart). Saved values are what the officer sent, not recomputed. */
export async function wrSave(db: Db, scope: Scope, input: WrSaveInput) {
    const officerId = requireOfficer(scope);
    assertSaturday(input.weekStart);
    const dates = weekDates(input.weekStart);
    if (input.days.length !== 6 || input.days.some((d, i) => d.date !== dates[i])) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Days must be the 6 dates Saturday to Thursday of this week" });
    }
    const days = input.days.map((d) => ({ date: d.date, newFarm: d.newFarm, oldFarm: d.oldFarm }));
    const values = {
        organizationId: scope.orgId, officerId, weekStart: input.weekStart, weekEnd: dates[5], days,
        feedCondition: input.feedCondition, marketCondition: input.marketCondition, docPlan: input.docPlan, remarks: input.remarks,
    };
    const rows = await db.insert(weeklyReports).values(values)
        .onConflictDoUpdate({
            target: [weeklyReports.officerId, weeklyReports.weekStart],
            set: {
                weekEnd: values.weekEnd, days, feedCondition: values.feedCondition, marketCondition: values.marketCondition,
                docPlan: values.docPlan, remarks: values.remarks, updatedAt: new Date(),
            },
            // A report of this week saved in another organization is never moved or overwritten.
            setWhere: eq(weeklyReports.organizationId, scope.orgId),
        })
        .returning({ id: weeklyReports.id });
    if (rows.length === 0) throw new TRPCError({ code: "CONFLICT", message: "A report for this week exists in another organization" });
    return wrGet(db, scope, rows[0].id);
}

export async function wrDelete(db: Db, scope: Scope, id: string) {
    const officerId = requireOfficer(scope);
    const rows = await db.delete(weeklyReports)
        .where(and(eq(weeklyReports.id, id), eq(weeklyReports.organizationId, scope.orgId), eq(weeklyReports.officerId, officerId)))
        .returning({ id: weeklyReports.id });
    if (rows.length === 0) throw new TRPCError({ code: "NOT_FOUND", message: "Weekly report not found" });
    return { id };
}
