import { cycleLogs, cycles, farmer, farmerVisitReports, standardValues, user } from "@/db/schema";
import { updateCycleFeed } from "@/modules/cycles/server/services/feed-service";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, gte, ilike, lte, or, sql } from "drizzle-orm";
import { calcAvgFcr, calcLiveBirds, clampStdDay, sumFeed, validateVisitDate } from "../lib/calc";
import type { Scope } from "../lib/scope";
import type { ExportListInput, ListInput, SaveInput } from "./schemas";

// db and tx are both passed as `any` elsewhere in the codebase (see cycle-service.ts).
type Db = any;

export type { Scope } from "../lib/scope";

const scopeFilter = (scope: Scope) =>
    and(
        eq(farmer.organizationId, scope.orgId),
        scope.officerId ? eq(farmer.officerId, scope.officerId) : undefined,
    );

export async function getStandard(db: Db, age: number) {
    const day = clampStdDay(age);
    const [row] = await db.select().from(standardValues).where(eq(standardValues.day, day)).limit(1);
    if (!row) return null;
    return {
        day: row.day,
        dailyFeedG: row.dailyFeedG as number,
        bodyWeightG: row.bodyWeightG as number,
        fcr: row.fcr === null ? null : Number(row.fcr),
    };
}

async function loadActiveCycle(db: Db, scope: Scope, cycleId: string) {
    const [row] = await db
        .select({ cycle: cycles, farmerName: farmer.name, farmerLocation: farmer.location, farmerStatus: farmer.status })
        .from(cycles)
        .innerJoin(farmer, eq(cycles.farmerId, farmer.id))
        .where(and(eq(cycles.id, cycleId), eq(cycles.organizationId, scope.orgId), scopeFilter(scope)))
        .limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Cycle not found" });
    return row;
}

export async function getPrefill(db: Db, scope: Scope, input: { cycleId: string; date: string }) {
    const { cycle, farmerName, farmerLocation } = await loadActiveCycle(db, scope, input.cycleId);

    const [existing] = await db
        .select()
        .from(farmerVisitReports)
        .where(and(eq(farmerVisitReports.cycleId, cycle.id), eq(farmerVisitReports.visitDate, input.date)))
        .limit(1);

    return {
        cycle: {
            id: cycle.id,
            name: cycle.name,
            status: cycle.status,
            doc: cycle.doc,
            birdsOut: cycle.birdsOut,
            mortality: cycle.mortality,
            strain: cycle.birdType,
            startDate: (cycle.officialInputDate ?? cycle.createdAt) as Date,
            // Age is counted from createdAt (what updateCycleFeed and "Correct age" use), not officialInputDate.
            ageStartDate: cycle.createdAt as Date,
        },
        farmer: { id: cycle.farmerId, name: farmerName, location: farmerLocation },
        existing: existing ?? null,
    };
}

export async function saveReport(
    db: Db,
    scope: Scope,
    user: { id: string; name: string },
    input: SaveInput,
) {
    return await db.transaction(async (tx: Db) => {
        const { cycle, farmerStatus } = await loadActiveCycle(tx, scope, input.cycleId);

        if (cycle.status !== "active") {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Reports can only be created for active cycles" });
        }
        if (farmerStatus !== "active") {
            throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot create a report for an archived farmer" });
        }

        const cycleStart = (cycle.officialInputDate ?? cycle.createdAt) as Date;
        const dateError = validateVisitDate(input.visitDate, cycleStart, new Date());
        if (dateError) throw new TRPCError({ code: "BAD_REQUEST", message: dateError });

        if (input.totalMortality + cycle.birdsOut > cycle.doc) {
            throw new TRPCError({
                code: "BAD_REQUEST",
                message: `Total mortality (${input.totalMortality}) plus birds out (${cycle.birdsOut}) cannot exceed initial birds (${cycle.doc}).`,
            });
        }

        const std = await getStandard(tx, input.age);
        const liveBirds = calcLiveBirds(cycle.doc, input.totalMortality, cycle.birdsOut);
        const avgFcr = calcAvgFcr({
            runningBags: sumFeed(input.feedLines, "running"),
            avgWeightG: input.avgWeightG,
            liveBirds,
        });

        const values = {
            organizationId: scope.orgId,
            farmerId: cycle.farmerId,
            cycleId: cycle.id,
            createdBy: user.id,
            visitDate: input.visitDate,
            cycleName: cycle.name,
            age: input.age,
            docCount: cycle.doc,
            strain: cycle.birdType,
            todayMortality: input.todayMortality,
            totalMortality: input.totalMortality,
            avgWeightG: input.avgWeightG,
            stdWeightG: std?.bodyWeightG ?? null,
            stdFcr: std?.fcr == null ? null : std.fcr.toFixed(3),
            avgFcr: avgFcr.toFixed(3),
            feedLines: input.feedLines,
            litter: input.litter,
            disease: input.disease,
            medicine: input.medicine,
            suggestions: input.suggestions,
            updatedAt: new Date(),
        };

        const [report] = await tx
            .insert(farmerVisitReports)
            .values(values)
            .onConflictDoUpdate({
                target: [farmerVisitReports.cycleId, farmerVisitReports.visitDate],
                set: { ...values, createdBy: sql`${farmerVisitReports.createdBy}` },
            })
            .returning();

        // Sync cycle mortality only when this is the newest report and no birds have left yet
        // (same restriction as correctMortality).
        const [{ latest }] = await tx
            .select({ latest: sql<string>`max(${farmerVisitReports.visitDate})` })
            .from(farmerVisitReports)
            .where(eq(farmerVisitReports.cycleId, cycle.id));

        let mortalitySynced = false;
        if (input.visitDate >= latest && cycle.birdsOut === 0 && input.totalMortality !== cycle.mortality) {
            const [updated] = await tx
                .update(cycles)
                .set({ mortality: input.totalMortality, updatedAt: new Date() })
                .where(eq(cycles.id, cycle.id))
                .returning();

            await updateCycleFeed(
                updated,
                user.id,
                true,
                tx,
                `Mortality set to ${input.totalMortality} from farmer visit report (${input.visitDate}).`,
            );

            await tx.insert(cycleLogs).values({
                cycleId: cycle.id,
                userId: user.id,
                type: "CORRECTION",
                valueChange: input.totalMortality - cycle.mortality,
                previousValue: cycle.mortality,
                newValue: input.totalMortality,
                note: `Farmer visit report ${input.visitDate} by ${user.name}`,
            });
            mortalitySynced = true;
        }

        return { report, mortalitySynced };
    });
}

export async function listReports(db: Db, scope: Scope, input: ListInput) {
    const dir = input.order === "asc" ? asc : desc;
    const orderBy =
        input.sort === "farmer"
            ? [dir(farmer.name), desc(farmerVisitReports.visitDate), asc(farmerVisitReports.id)]
            : [dir(farmerVisitReports.visitDate), asc(farmer.name), asc(farmerVisitReports.id)];

    const rows = await db
        .select({ report: farmerVisitReports, farmerName: farmer.name, farmerLocation: farmer.location, officerName: user.name })
        .from(farmerVisitReports)
        .innerJoin(farmer, eq(farmerVisitReports.farmerId, farmer.id))
        .leftJoin(user, eq(farmer.officerId, user.id))
        .where(
            and(
                eq(farmerVisitReports.organizationId, scope.orgId),
                scope.officerId ? eq(farmer.officerId, scope.officerId) : undefined,
                input.search ? ilike(farmer.name, `%${input.search}%`) : undefined,
                input.dateFrom ? gte(farmerVisitReports.visitDate, input.dateFrom) : undefined,
                input.dateTo ? lte(farmerVisitReports.visitDate, input.dateTo) : undefined,
                input.cycleRef
                    ? or(eq(farmerVisitReports.cycleId, input.cycleRef), eq(farmerVisitReports.historyId, input.cycleRef))
                    : undefined,
            ),
        )
        .orderBy(...orderBy)
        .limit(input.pageSize + 1) // one extra row tells us whether another page exists
        .offset((input.cursor - 1) * input.pageSize);

    const hasMore = rows.length > input.pageSize;
    const items = rows.slice(0, input.pageSize).map((r: any) => ({
        ...r.report,
        farmerName: r.farmerName as string,
        farmerLocation: r.farmerLocation as string | null,
        officerName: (r.officerName as string | null) ?? null,
    }));
    return { items, nextCursor: hasMore ? input.cursor + 1 : null };
}

export const EXPORT_LIST_CAP = 5000;

/**
 * Visit reports in [dateFrom, dateTo] for Download Reports (no pagination).
 * Capped at the LATEST 5000 by visit date (user, 2026-12-27); `truncated` says older ones were left out.
 * Items are listReports items plus officerId, then sorted by officer name, farmer name, visit date (oldest first).
 */
export async function exportList(db: Db, scope: Scope, input: ExportListInput) {
    const rows = await db
        .select({
            report: farmerVisitReports, farmerName: farmer.name, farmerLocation: farmer.location,
            officerId: farmer.officerId, officerName: user.name,
        })
        .from(farmerVisitReports)
        .innerJoin(farmer, eq(farmerVisitReports.farmerId, farmer.id))
        .leftJoin(user, eq(farmer.officerId, user.id))
        .where(
            and(
                eq(farmerVisitReports.organizationId, scope.orgId),
                scope.officerId ? eq(farmer.officerId, scope.officerId) : undefined,
                input.dateFrom ? gte(farmerVisitReports.visitDate, input.dateFrom) : undefined,
                input.dateTo ? lte(farmerVisitReports.visitDate, input.dateTo) : undefined,
            ),
        )
        // Newest first so the cap keeps the latest visits; one extra row tells us if anything was cut.
        .orderBy(desc(farmerVisitReports.visitDate), desc(farmerVisitReports.createdAt), desc(farmerVisitReports.id))
        .limit(EXPORT_LIST_CAP + 1);

    const truncated = rows.length > EXPORT_LIST_CAP;
    const lower = (v: string | null | undefined) => (v ?? "").toLowerCase();
    const kept = rows.slice(0, EXPORT_LIST_CAP).sort((a: any, b: any) => {
        // Officer name (nulls last), officerId, farmer name, farmerId, visit date asc, id.
        const an = a.officerName == null, bn = b.officerName == null;
        if (an !== bn) return an ? 1 : -1;
        return lower(a.officerName).localeCompare(lower(b.officerName))
            || String(a.officerId ?? "").localeCompare(String(b.officerId ?? ""))
            || lower(a.farmerName).localeCompare(lower(b.farmerName))
            || String(a.report.farmerId).localeCompare(String(b.report.farmerId))
            || String(a.report.visitDate).localeCompare(String(b.report.visitDate))
            || String(a.report.id).localeCompare(String(b.report.id));
    });

    const items = kept.map((r: any) => ({
        ...r.report,
        farmerName: r.farmerName as string,
        farmerLocation: r.farmerLocation as string | null,
        officerId: r.officerId as string,
        officerName: (r.officerName as string | null) ?? null,
    }));
    return { items, truncated };
}

export async function cycleSummary(db: Db, scope: Scope, input: { cycleRef: string }) {
    const [row] = await db
        .select({
            count: sql<number>`count(*)::int`,
            lastVisitDate: sql<string | null>`max(${farmerVisitReports.visitDate})`,
        })
        .from(farmerVisitReports)
        .innerJoin(farmer, eq(farmerVisitReports.farmerId, farmer.id))
        .where(
            and(
                eq(farmerVisitReports.organizationId, scope.orgId),
                scope.officerId ? eq(farmer.officerId, scope.officerId) : undefined,
                or(eq(farmerVisitReports.cycleId, input.cycleRef), eq(farmerVisitReports.historyId, input.cycleRef)),
            ),
        );
    return { count: (row?.count ?? 0) as number, lastVisitDate: (row?.lastVisitDate ?? null) as string | null };
}

async function findScopedReport(db: Db, scope: Scope, id: string) {
    const [row] = await db
        .select({ report: farmerVisitReports, farmerName: farmer.name, farmerLocation: farmer.location })
        .from(farmerVisitReports)
        .innerJoin(farmer, eq(farmerVisitReports.farmerId, farmer.id))
        .where(and(eq(farmerVisitReports.id, id), eq(farmerVisitReports.organizationId, scope.orgId), scopeFilter(scope)))
        .limit(1);
    if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Report not found" });
    return { ...row.report, farmerName: row.farmerName as string, farmerLocation: row.farmerLocation as string | null };
}

export const getReport = findScopedReport;

// Deleting never rolls the cycle's mortality back; the CORRECTION log entry stays valid.
export async function deleteReport(db: Db, scope: Scope, id: string) {
    await findScopedReport(db, scope, id);
    await db.delete(farmerVisitReports).where(eq(farmerVisitReports.id, id));
    return { success: true };
}
