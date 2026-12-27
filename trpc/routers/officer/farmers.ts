import { cycleHistory, cycles, farmer, farmerSecurityMoneyLogs, member, saleEvents, stockLogs } from "@/db/schema";
import { createTRPCRouter, proProcedure, protectedProcedure } from "@/trpc/init";
import { TRPCError } from "@trpc/server";
import { and, asc, desc, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import { z } from "zod";

// Helper function for benchmark calculations
type CycleHistoryRow = {
    doc: number;
    mortality: number;
    finalIntake: number;
    age: number;
};

function calculateCycleStats(history: CycleHistoryRow[]) {
    if (history.length === 0) {
        return {
            mortalityRate: 0,
            fcr: 0,
            cycleCount: 0,
            totalDoc: 0,
            totalMortality: 0,
            totalIntake: 0,
            avgAge: 0
        };
    }

    const totalDoc = history.reduce((sum, h) => sum + h.doc, 0);
    const totalMortality = history.reduce((sum, h) => sum + h.mortality, 0);
    const totalIntake = history.reduce((sum, h) => sum + h.finalIntake, 0);
    const totalAge = history.reduce((sum, h) => sum + h.age, 0);
    const liveBirds = totalDoc - totalMortality;

    // Mortality rate as percentage
    const mortalityRate = totalDoc > 0 ? (totalMortality / totalDoc) * 100 : 0;

    // FCR = Total Feed / Live Birds (approximation - ideally would include weight)
    // Lower FCR = better efficiency
    const fcr = liveBirds > 0 ? totalIntake / liveBirds : 0;

    return {
        mortalityRate: Math.round(mortalityRate * 100) / 100,
        fcr: Math.round(fcr * 1000) / 1000,
        cycleCount: history.length,
        totalDoc,
        totalMortality,
        totalIntake: Math.round(totalIntake * 100) / 100,
        avgAge: Math.round(totalAge / history.length)
    };
}

// Farmer codes are unique among an organization's active farmers (uq_farmer_code_per_org).
async function assertCodeFree(db: any, orgId: string, code: string | null, selfId?: string) {
    if (!code) return;
    const clash = await db.query.farmer.findFirst({
        where: and(
            eq(farmer.organizationId, orgId),
            eq(farmer.status, "active"),
            eq(farmer.code, code),
            selfId ? ne(farmer.id, selfId) : undefined,
        ),
    });
    if (clash) throw new TRPCError({ code: "CONFLICT", message: `Another farmer in this organization already has code ${code}` });
}

export const officerFarmersRouter = createTRPCRouter({
    // DASHBOARD: "Warehouse View" / List for Officer
    listWithStock: protectedProcedure
        .input(z.object({
            orgId: z.string(),
            search: z.string().optional(),
            page: z.number().default(1),
            // Page number used by useInfiniteQuery. Falls back to `page` for existing callers.
            cursor: z.number().int().min(1).nullish(),
            pageSize: z.number().default(10),
            sortBy: z.string().optional(),
            sortOrder: z.enum(["asc", "desc"]).optional(),
        }))
        .query(async ({ ctx, input }) => {
            const { orgId, search, pageSize } = input;
            const page = input.cursor ?? input.page;
            const officerFilter = eq(farmer.officerId, ctx.user.id);
            const statusFilter = eq(farmer.status, 'active');

            const farmersData = await ctx.db.query.farmer.findMany({
                where: and(
                    eq(farmer.organizationId, orgId),
                    officerFilter,
                    statusFilter,
                    search ? ilike(farmer.name, `%${search}%`) : undefined
                ),
                limit: pageSize,
                offset: (page - 1) * pageSize,
                orderBy: [asc(farmer.name), asc(farmer.id)],
                with: {
                    cycles: {
                        where: eq(cycles.status, "active"),
                        orderBy: [desc(cycles.createdAt)]
                    }
                }
            });
            const [total] = await ctx.db.select({ count: sql<number>`count(*)` })
                .from(farmer)
                .where(and(
                    eq(farmer.organizationId, orgId),
                    officerFilter,
                    statusFilter,
                    search ? ilike(farmer.name, `%${search}%`) : undefined
                ));

            // Fetch latest cycle end date per farmer
            const farmerIds = farmersData.map(f => f.id);
            const latestHistoryMap = new Map<string, { latestEndDate: Date, pastCyclesCount: number }>();

            if (farmerIds.length > 0) {
                const latestEndDates = await ctx.db.select({
                    farmerId: cycleHistory.farmerId,
                    latestEndDate: sql<Date>`max(${cycleHistory.endDate})`,
                    count: sql<number>`count(*)::int`
                })
                    .from(cycleHistory)
                    .where(and(
                        inArray(cycleHistory.farmerId, farmerIds),
                        ne(cycleHistory.status, "deleted")
                    ))
                    .groupBy(cycleHistory.farmerId);

                latestEndDates.forEach(log => {
                    if (log.farmerId) {
                        latestHistoryMap.set(log.farmerId, {
                            latestEndDate: log.latestEndDate ? new Date(log.latestEndDate) : new Date(0),
                            pastCyclesCount: Number(log.count) || 0
                        });
                    }
                });
            }

            return {
                items: farmersData.map(f => {
                    // 1. Active Consumption: Feed eaten by cycles that are currently OPEN
                    const activeConsumption = f.cycles.reduce((sum, c) => sum + (Number(c.intake) || 0), 0);
                    // 2. Real Available Stock: Book Balance - Active Consumption
                    const remainingStock = f.mainStock - activeConsumption;

                    const historyData = latestHistoryMap.get(f.id);

                    return {
                        ...f,
                        activeCycles: f.cycles,
                        activeCyclesCount: f.cycles.length,
                        activeBirdsCount: f.cycles.reduce((sum, c) => sum + (c.doc - c.mortality), 0),
                        pastCyclesCount: historyData?.pastCyclesCount || 0,
                        mainStock: f.mainStock,
                        totalConsumed: f.totalConsumed,
                        activeConsumption: activeConsumption,
                        remainingStock: remainingStock,
                        isLowStock: remainingStock < 5,
                        lastCycleEndDate: historyData?.latestEndDate || null,
                    };
                }),
                total: Number(total.count),
                totalPages: Math.ceil(Number(total.count) / pageSize),
                nextCursor: page * pageSize < Number(total.count) ? page + 1 : null
            };
        }),

    getMany: protectedProcedure
        .input(z.object({
            orgId: z.string(),
            search: z.string().optional(),
            page: z.number().default(1),
            pageSize: z.number().default(20),
            sortBy: z.string().optional(),
            sortOrder: z.enum(["asc", "desc"]).optional(),
        }))
        .query(async ({ ctx, input }) => {
            const { orgId, search, page, pageSize, sortBy, sortOrder } = input;

            const whereClause = and(
                eq(farmer.organizationId, orgId),
                eq(farmer.officerId, ctx.user.id),
                eq(farmer.status, "active"),
                search ? ilike(farmer.name, `%${search}%`) : undefined
            );

            // Determine sort order
            let orderBy = [desc(farmer.createdAt)];
            if (sortBy === "createdAt") {
                orderBy = [sortOrder === "asc" ? sql`${farmer.createdAt} asc` : desc(farmer.createdAt)];
            } else if (sortBy === "name") {
                orderBy = [sortOrder === "asc" ? sql`${farmer.name} asc` : desc(farmer.name)];
            }

            const data = await ctx.db.query.farmer.findMany({
                where: whereClause,
                limit: pageSize,
                offset: (page - 1) * pageSize,
                orderBy: orderBy,
                with: {
                    cycles: { where: eq(cycles.status, 'active') }
                }
            });

            const [total] = await ctx.db.select({ count: sql<number>`count(*)` })
                .from(farmer)
                .where(whereClause);

            // Fetch latest stock log date per farmer and latest cycle end date
            const farmerIds = data.map(f => f.id);
            let stockDatesMap = new Map<string, Date>();
            let latestHistoryMap = new Map<string, { latestEndDate: Date, pastCyclesCount: number }>();

            if (farmerIds.length > 0) {
                const [latestLogs, latestEndDates] = await Promise.all([
                    ctx.db.select({
                        farmerId: stockLogs.farmerId,
                        latestDate: sql<Date>`max(${stockLogs.createdAt})`
                    })
                        .from(stockLogs)
                        .where(inArray(stockLogs.farmerId, farmerIds))
                        .groupBy(stockLogs.farmerId),

                    ctx.db.select({
                        farmerId: cycleHistory.farmerId,
                        latestEndDate: sql<Date>`max(${cycleHistory.endDate})`,
                        count: sql<number>`count(*)::int`
                    })
                        .from(cycleHistory)
                        .where(and(
                            inArray(cycleHistory.farmerId, farmerIds),
                            ne(cycleHistory.status, "deleted")
                        ))
                        .groupBy(cycleHistory.farmerId)
                ]);

                latestLogs.forEach(log => {
                    if (log.farmerId) stockDatesMap.set(log.farmerId, log.latestDate);
                });

                latestEndDates.forEach(log => {
                    if (log.farmerId) {
                        latestHistoryMap.set(log.farmerId, {
                            latestEndDate: log.latestEndDate ? new Date(log.latestEndDate) : new Date(0),
                            pastCyclesCount: Number(log.count) || 0
                        });
                    }
                });
            }

            return {
                items: data.map(f => {
                    const historyData = latestHistoryMap.get(f.id);

                    return {
                        ...f,
                        activeCyclesCount: f.cycles.length,
                        activeBirdsCount: f.cycles.reduce((sum, c) => sum + (c.doc - c.mortality), 0),
                        pastCyclesCount: historyData?.pastCyclesCount || 0,
                        officerName: "Me",
                        mainStockUpdatedAt: stockDatesMap.get(f.id),
                        lastCycleEndDate: historyData?.latestEndDate || null,
                    };
                }),
                total: Number(total.count),
                totalPages: Math.ceil(Number(total.count) / pageSize)
            };
        }),

    create: protectedProcedure
        .input(z.object({
            name: z.string().min(2).max(100),
            orgId: z.string(),
            initialStock: z.number().min(0).max(1000, "Initial stock cannot exceed 1000 bags"),
            initialStockFeedType: z.string().trim().max(50).optional(),
            location: z.string().max(200).optional().nullable(),
            code: z.string().trim().max(40).optional().nullable(),
            mobile: z.string().regex(/^(?:\+?88)?01[3-9]\d{8}$/, "Invalid mobile number").optional().nullable()
        }))
        .mutation(async ({ ctx, input }) => {
            // SECURITY CHECK: Verify user is a member of the organization
            if (ctx.user.globalRole !== "ADMIN") {
                const membership = await ctx.db.query.member.findFirst({
                    where: and(
                        eq(member.userId, ctx.user.id),
                        eq(member.organizationId, input.orgId),
                        eq(member.status, "ACTIVE")
                    )
                });

                if (!membership) {
                    throw new TRPCError({
                        code: "FORBIDDEN",
                        message: "You are not a member of this organization."
                    });
                }
            }

            const existing = await ctx.db.query.farmer.findFirst({
                where: and(
                    eq(farmer.organizationId, input.orgId),
                    eq(farmer.officerId, ctx.user.id),
                    eq(farmer.status, "active"),
                    ilike(farmer.name, input.name.toUpperCase())
                )
            });

            if (existing) {
                throw new TRPCError({
                    code: "CONFLICT",
                    message: `A farmer named "${input.name}" is already registered under your account.`
                });
            }

            const newCode = input.code?.trim() || null;
            await assertCodeFree(ctx.db, input.orgId, newCode);

            return await ctx.db.transaction(async (tx) => {
                const [newFarmer] = await tx.insert(farmer).values({
                    code: newCode,
                    name: input.name.toUpperCase(),
                    organizationId: input.orgId,
                    officerId: ctx.user.id,
                    mainStock: input.initialStock,
                    location: input.location,
                    mobile: input.mobile
                }).returning();

                if (input.initialStock > 0) {
                    await tx.insert(stockLogs).values({
                        farmerId: newFarmer.id,
                        amount: input.initialStock.toString(),
                        type: "STOCK_ADDED",
                        feedType: input.initialStockFeedType?.trim() || null,
                        note: "Initial Stock Assignment",
                        balanceAfter: input.initialStock.toString(),
                    });
                }

                // NOTIFICATION: Notify Managers
                try {
                    // We need to import NotificationService dynamically or at top level if not circular
                    // Assuming dynamic import to avoid circular dep risks or just use it if standard
                    const { NotificationService } = await import("@/modules/notifications/server/notification-service");
                    await NotificationService.sendToOrgManagers({
                        organizationId: input.orgId,
                        title: "New Farmer Created",
                        message: `Officer ${ctx.user.name} created farmer "${newFarmer.name}"`,
                        type: "INFO",
                        link: `/management/farmers/${newFarmer.id}`,
                        metadata: { farmerId: newFarmer.id, actorId: ctx.user.id }
                    });
                } catch (e) {
                    console.error("Failed to send notification for farmer creation", e);
                }

                return newFarmer;
            });
        }),

    updateProfile: protectedProcedure
        .input(z.object({
            id: z.string(),
            name: z.string().min(2).max(100),
            orgId: z.string(),
            location: z.string().max(200).optional().nullable(),
            code: z.string().trim().max(40).optional().nullable(),
            mobile: z.string().regex(/^(?:\+?88)?01[3-9]\d{8}$/, "Invalid mobile number").optional().nullable()
        }))
        .mutation(async ({ ctx, input }) => {
            // Fetch farmer first to check status
            const currentFarmer = await ctx.db.query.farmer.findFirst({
                where: and(eq(farmer.id, input.id), eq(farmer.officerId, ctx.user.id))
            });

            if (!currentFarmer) throw new TRPCError({ code: "NOT_FOUND" });
            if (currentFarmer.status === "deleted") {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: "Cannot modify a deleted farmer profile."
                });
            }

            // Check for duplicate name (only if name changed)
            if (currentFarmer.name !== input.name.toUpperCase()) {
                const existing = await ctx.db.query.farmer.findFirst({
                    where: and(
                        eq(farmer.organizationId, input.orgId),
                        eq(farmer.officerId, ctx.user.id),
                        eq(farmer.status, "active"),
                        ilike(farmer.name, input.name.toUpperCase()),
                        ne(farmer.id, input.id) // Exclude self
                    )
                });

                if (existing) {
                    throw new TRPCError({
                        code: "CONFLICT",
                        message: `A farmer named "${input.name}" is already registered.`
                    });
                }
            }

            // code: undefined = leave as is; null/"" = clear.
            const codeChange = input.code === undefined ? undefined : (input.code?.trim() || null);
            if (codeChange !== undefined) await assertCodeFree(ctx.db, currentFarmer.organizationId, codeChange, input.id);

            return await ctx.db.transaction(async (tx) => {
                const oldName = currentFarmer.name;
                const oldLocation = currentFarmer.location;
                const newName = input.name.toUpperCase();
                const newLocation = input.location ?? null;

                const [updated] = await tx.update(farmer)
                    .set({
                        name: newName,
                        location: newLocation,
                        mobile: input.mobile ?? null,
                        ...(codeChange !== undefined ? { code: codeChange } : {}),
                        updatedAt: new Date()
                    })
                    .where(eq(farmer.id, input.id))
                    .returning();

                if (!updated) return null;

                // Cascade Name Changes
                if (oldName !== newName) {
                    // Update active cycles name if it matches old farmer name
                    await tx.update(cycles)
                        .set({ name: newName })
                        .where(eq(cycles.farmerId, input.id));

                    // Update archived cycles name if it matches old farmer name
                    await tx.update(cycleHistory)
                        .set({ cycleName: newName })
                        .where(eq(cycleHistory.farmerId, input.id));

                    // Update sale events location if it matches old farmer name
                    // We target sale events linked to this farmer's cycles or history
                    const farmerCycles = await tx.select({ id: cycles.id }).from(cycles).where(eq(cycles.farmerId, input.id));
                    const farmerHistory = await tx.select({ id: cycleHistory.id }).from(cycleHistory).where(eq(cycleHistory.farmerId, input.id));

                    const cycleIds = farmerCycles.map(c => c.id);
                    const historyIds = farmerHistory.map(h => h.id);

                    if (cycleIds.length > 0 || historyIds.length > 0) {
                        await tx.update(saleEvents)
                            .set({ location: newLocation ?? newName })
                            .where(and(
                                eq(saleEvents.location, oldLocation ?? oldName),
                                or(
                                    cycleIds.length > 0 ? inArray(saleEvents.cycleId, cycleIds) : undefined,
                                    historyIds.length > 0 ? inArray(saleEvents.historyId, historyIds) : undefined
                                )
                            ));
                    }
                }

                // Cascade Location Changes (for Sale Events specifically)
                if ((oldLocation && oldLocation !== newLocation) || (oldLocation === null && newLocation !== null)) {
                    const farmerCycles = await tx.select({ id: cycles.id }).from(cycles).where(eq(cycles.farmerId, input.id));
                    const farmerHistory = await tx.select({ id: cycleHistory.id }).from(cycleHistory).where(eq(cycleHistory.farmerId, input.id));

                    const cycleIds = farmerCycles.map(c => c.id);
                    const historyIds = farmerHistory.map(h => h.id);

                    if (cycleIds.length > 0 || historyIds.length > 0) {
                        await tx.update(saleEvents)
                            .set({ location: newLocation || newName }) // Fallback to name if location is cleared
                            .where(and(
                                eq(saleEvents.location, oldLocation ?? ""),
                                or(
                                    cycleIds.length > 0 ? inArray(saleEvents.cycleId, cycleIds) : undefined,
                                    historyIds.length > 0 ? inArray(saleEvents.historyId, historyIds) : undefined
                                )
                            ));
                    }
                }

                // NOTIFICATION: Farmer Profile Updated
                try {
                    const { NotificationService } = await import("@/modules/notifications/server/notification-service");
                    await NotificationService.sendToOrgManagers({
                        organizationId: input.orgId,
                        title: "Farmer Profile Updated",
                        message: `Officer ${ctx.user.name} updated farmer "${updated.name}"`,
                        type: "INFO",
                        link: `/management/farmers/${updated.id}`
                    });
                } catch (e) {
                    console.error("Failed to send farmer profile update notification", e);
                }

                return updated;
            });
        }),

    createBulk: proProcedure
        .input(z.object({
            farmers: z.array(z.object({
                name: z.string().min(2).max(100),
                initialStock: z.number().min(0).default(0),
                location: z.string().max(200).optional().nullable(),
                mobile: z.string().regex(/^(?:\+?88)?01[3-9]\d{8}$/, "Invalid mobile number").optional().nullable()
            })),
            orgId: z.string()
        }))
        .mutation(async ({ ctx, input }) => {
            const { farmers: newFarmers, orgId } = input;

            if (newFarmers.length === 0) return [];

            return await ctx.db.transaction(async (tx) => {
                const results = [];
                const namesToCheck = newFarmers.map(f => f.name.toUpperCase());

                // 1. Find existing farmers to skip
                const existing = await tx.query.farmer.findMany({
                    where: and(
                        eq(farmer.organizationId, orgId),
                        eq(farmer.officerId, ctx.user.id),
                        eq(farmer.status, "active"),
                        inArray(sql`upper(${farmer.name})`, namesToCheck)
                    )
                });

                const existingNames = new Set(existing.map(f => f.name.toUpperCase()));

                // 2. Filter out duplicates
                const toCreate = newFarmers.filter(f => !existingNames.has(f.name.toUpperCase()));

                // Deduplicate input list itself (in case duplications in input)
                const uniqueToCreate = Array.from(new Map(toCreate.map(item => [item.name.toUpperCase(), item])).values());

                if (uniqueToCreate.length === 0) return existing;

                // 3. Insert new farmers in bulk
                const createdFarmers = await tx.insert(farmer).values(uniqueToCreate.map(f => ({
                    name: f.name.toUpperCase(),
                    organizationId: orgId,
                    officerId: ctx.user.id,
                    mainStock: f.initialStock,
                    location: f.location,
                    mobile: f.mobile
                }))).returning();

                results.push(...createdFarmers);

                // 4. Create and insert stock logs in bulk
                const stockLogsToInsert = createdFarmers
                    .map(f => {
                        const original = uniqueToCreate.find(u => u.name.toUpperCase() === f.name.toUpperCase());
                        const initialStock = original?.initialStock || 0;
                        return {
                            farmerId: f.id,
                            amount: initialStock.toString(),
                            type: "STOCK_ADDED",
                            note: "Initial Stock Assignment",
                            balanceAfter: initialStock.toString(),
                        };
                    })
                    .filter(log => parseFloat(log.amount) > 0);

                if (stockLogsToInsert.length > 0) {
                    await tx.insert(stockLogs).values(stockLogsToInsert);
                }

                // 4. NOTIFICATION: Notify Managers
                if (results.length > 0) {
                    try {
                        const { NotificationService } = await import("@/modules/notifications/server/notification-service");
                        await NotificationService.sendToOrgManagers({
                            organizationId: orgId,
                            title: "Bulk Farmers Created",
                            message: `Officer ${ctx.user.name} created ${results.length} new farmers.`,
                            type: "INFO",
                            link: `/management/farmers`,
                            metadata: { count: results.length, actorId: ctx.user.id }
                        });
                    } catch (e) {
                        console.error("Failed to send notification for bulk farmer creation", e);
                    }
                }

                return results;
            });
        }),

    delete: protectedProcedure
        .input(z.object({ id: z.string(), orgId: z.string() }))
        .mutation(async ({ ctx, input }) => {
            // 1. Check for active cycles
            const activeCycles = await ctx.db.query.cycles.findFirst({
                where: and(eq(cycles.farmerId, input.id), eq(cycles.status, "active"))
            });

            if (activeCycles) {
                throw new TRPCError({
                    code: "PRECONDITION_FAILED",
                    message: "Cannot delete farmer with active cycles. Please end all cycles first."
                });
            }

            // Fetch farmer to get name
            const currentFarmer = await ctx.db.query.farmer.findFirst({
                where: and(eq(farmer.id, input.id), eq(farmer.officerId, ctx.user.id))
            });
            if (!currentFarmer) throw new TRPCError({ code: "NOT_FOUND" });

            // 2. Perform soft deletion
            // We append a unique shortId (from UUID) to the name to free up the original name for reuse
            const shortId = input.id.slice(0, 4).toUpperCase();
            const archivedName = `${currentFarmer.name}_${shortId}`;

            const [deleted] = await ctx.db.update(farmer)
                .set({
                    status: "deleted",
                    deletedAt: new Date(),
                    name: archivedName,
                    updatedAt: new Date()
                })
                .where(and(eq(farmer.id, input.id), eq(farmer.officerId, ctx.user.id)))
                .returning();

            if (!deleted) throw new TRPCError({ code: "NOT_FOUND" });

            // NOTIFICATION: Farmer Deleted
            try {
                const { NotificationService } = await import("@/modules/notifications/server/notification-service");
                await NotificationService.sendToOrgManagers({
                    organizationId: input.orgId,
                    title: "Farmer Profile Deleted",
                    message: `Officer ${ctx.user.name} deleted farmer profile "${deleted.name}"`,
                    type: "WARNING",
                    link: `/management/farmers`
                });
            } catch (e) {
                console.error("Failed to send farmer deletion notification", e);
            }

            return deleted;
        }),

    getDetails: protectedProcedure
        .input(z.object({ farmerId: z.string() }))
        .query(async ({ ctx, input }) => {
            // 1. Fetch farmer first to check Org and Status
            const f = await ctx.db.query.farmer.findFirst({
                where: eq(farmer.id, input.farmerId),
            });

            if (!f || f.status === "deleted") throw new TRPCError({ code: "NOT_FOUND" });

            // 2. Authorization: Officer assigned OR Org Admin (Manager/Owner) OR Global Admin
            if (ctx.user.globalRole !== "ADMIN") {
                const membership = await ctx.db.query.member.findFirst({
                    where: and(
                        eq(member.userId, ctx.user.id),
                        eq(member.organizationId, f.organizationId),
                        eq(member.status, "ACTIVE")
                    )
                });

                if (!membership) throw new TRPCError({ code: "FORBIDDEN" });

                const isOrgAdmin = membership.role === "OWNER" || membership.role === "MANAGER";
                if (!isOrgAdmin && f.officerId !== ctx.user.id) {
                    throw new TRPCError({ code: "FORBIDDEN", message: "You are not assigned to this farmer" });
                }
            }

            // 3. Fetch full data with cycles
            const data = await ctx.db.query.farmer.findFirst({
                where: eq(farmer.id, input.farmerId),
                with: {
                    cycles: { where: eq(cycles.status, 'active') },
                }
            });

            const [latestEndDateResult] = await ctx.db.select({
                latestEndDate: sql<Date>`max(${cycleHistory.endDate})`
            })
                .from(cycleHistory)
                .where(and(
                    eq(cycleHistory.farmerId, input.farmerId),
                    ne(cycleHistory.status, "deleted")
                ));

            const lastCycleEndDate = latestEndDateResult?.latestEndDate ? new Date(latestEndDateResult.latestEndDate) : null;

            return {
                ...data!,
                lastCycleEndDate
            };
        }),

    getSecurityMoneyHistory: protectedProcedure
        .input(z.object({ farmerId: z.string() }))
        .query(async ({ ctx, input }) => {
            return await ctx.db.query.farmerSecurityMoneyLogs.findMany({
                where: eq(farmerSecurityMoneyLogs.farmerId, input.farmerId),
                orderBy: [desc(farmerSecurityMoneyLogs.changedAt)],
                with: {
                    editor: true
                }
            });
        }),

    updateSecurityMoney: protectedProcedure
        .input(z.object({
            id: z.string(),
            amount: z.number().min(0),
            reason: z.string().optional()
        }))
        .mutation(async ({ ctx, input }) => {
            const currentFarmer = await ctx.db.query.farmer.findFirst({
                where: and(eq(farmer.id, input.id), eq(farmer.officerId, ctx.user.id))
            });

            if (!currentFarmer) throw new TRPCError({ code: "NOT_FOUND" });
            if (currentFarmer.status === "deleted") {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: "Cannot modify security money for a deleted farmer profile."
                });
            }

            const oldAmount = currentFarmer.securityMoney || "0";
            if (parseFloat(oldAmount) === input.amount) return currentFarmer;

            return await ctx.db.transaction(async (tx) => {
                const [updated] = await tx.update(farmer)
                    .set({
                        securityMoney: input.amount.toString(),
                        updatedAt: new Date()
                    })
                    .where(eq(farmer.id, input.id))
                    .returning();

                await tx.insert(farmerSecurityMoneyLogs).values({
                    farmerId: input.id,
                    previousAmount: oldAmount,
                    newAmount: input.amount.toString(),
                    changedBy: ctx.user.id,
                    reason: input.reason
                });

                // NOTIFICATION: Security Money Updated
                if (updated) {
                    try {
                        const { NotificationService } = await import("@/modules/notifications/server/notification-service");
                        await NotificationService.sendToOrgManagers({
                            organizationId: updated.organizationId,
                            title: "Security Money Updated",
                            message: `Officer ${ctx.user.name} updated security money for farmer "${updated.name}" from ${oldAmount} to ${input.amount}`,
                            type: "INFO",
                            link: `/management/farmers/${updated.id}`
                        });
                    } catch (e) {
                        console.error("Failed to send security money update notification", e);
                    }
                }

                return updated;
            });
        }),

    // Update Problematic Feed
    updateProblematicFeed: protectedProcedure
        .input(z.object({
            id: z.string(),
            amount: z.number().min(0, "Amount must be positive"),
        }))
        .mutation(async ({ ctx, input }) => {
            const currentFarmer = await ctx.db.query.farmer.findFirst({
                where: and(eq(farmer.id, input.id), eq(farmer.officerId, ctx.user.id))
            });

            if (!currentFarmer) throw new TRPCError({ code: "NOT_FOUND" });
            if (currentFarmer.status === "deleted") {
                throw new TRPCError({
                    code: "BAD_REQUEST",
                    message: "Cannot modify problematic feed for a deleted farmer profile."
                });
            }

            const oldAmount = currentFarmer.problematicFeed || "0";
            if (parseFloat(oldAmount) === input.amount) return currentFarmer;

            return await ctx.db.transaction(async (tx) => {
                const [updated] = await tx.update(farmer)
                    .set({
                        problematicFeed: input.amount.toString(),
                        problematicFeedUpdatedAt: new Date(),
                        updatedAt: new Date()
                    })
                    .where(eq(farmer.id, input.id))
                    .returning();

                // NOTIFICATION: Problematic Feed Updated
                if (updated) {
                    try {
                        const { NotificationService } = await import("@/modules/notifications/server/notification-service");
                        await NotificationService.sendToOrgManagers({
                            organizationId: updated.organizationId,
                            title: "Problematic Feed Updated",
                            message: `Officer ${ctx.user.name} updated problematic feed for farmer "${updated.name}" from ${oldAmount} to ${input.amount}`,
                            type: "INFO",
                            link: `/management/farmers/${updated.id}`
                        });
                    } catch (e) {
                        console.error("Failed to send problematic feed update notification", e);
                    }
                }

                return updated;
            });
        }),

    // Get Problematic Feeds List
    getProblematicFeeds: protectedProcedure
        .input(z.object({ orgId: z.string() }))
        .query(async ({ ctx, input }) => {
            const farmersData = await ctx.db.query.farmer.findMany({
                where: and(
                    eq(farmer.organizationId, input.orgId),
                    eq(farmer.officerId, ctx.user.id),
                    eq(farmer.status, "active"),
                    // SQLite/Postgres cast depending on db, but assuming Postgres since there's numeric
                    // Note: Drizzle can use sql injection
                    sql`${farmer.problematicFeed} IS NOT NULL AND CAST(${farmer.problematicFeed} AS NUMERIC) > 0`
                ),
                orderBy: [asc(farmer.name)]
            });

            return farmersData.map(f => ({
                id: f.id,
                name: f.name,
                mainStock: f.mainStock,
                problematicFeed: f.problematicFeed,
                problematicFeedUpdatedAt: f.problematicFeedUpdatedAt,
                officerName: ctx.user.name || "Unknown"
            }));
        }),

    // PRO FEATURE: Performance Benchmarking
    getBenchmark: proProcedure
        .input(z.object({
            farmerId: z.string(),
            orgId: z.string()
        }))
        .query(async ({ ctx, input }) => {
            const { farmerId, orgId } = input;

            // 1. Get farmer's completed cycles (from history)
            const farmerHistory = await ctx.db.query.cycleHistory.findMany({
                where: and(
                    eq(cycleHistory.farmerId, farmerId),
                    eq(cycleHistory.organizationId, orgId),
                    ne(cycleHistory.status, "deleted")
                )
            });

            // 2. Get all org's completed cycles for comparison (ONLY for active farmers)
            const orgHistory = await ctx.db.select({
                doc: cycleHistory.doc,
                mortality: cycleHistory.mortality,
                finalIntake: cycleHistory.finalIntake,
                age: cycleHistory.age
            })
                .from(cycleHistory)
                .innerJoin(farmer, eq(cycleHistory.farmerId, farmer.id))
                .where(and(
                    eq(cycleHistory.organizationId, orgId),
                    ne(cycleHistory.status, "deleted"),
                    eq(farmer.status, "active")
                ));

            // Calculate farmer's metrics
            const farmerStats = calculateCycleStats(farmerHistory);
            const orgStats = calculateCycleStats(orgHistory);

            // Calculate performance score (0-100)
            // Lower mortality = better, Lower FCR = better
            let score = 50; // baseline

            if (farmerStats.cycleCount > 0 && orgStats.cycleCount > 0) {
                // Mortality comparison: +25 if better than avg, -25 if worse
                if (orgStats.mortalityRate > 0) {
                    const mortalityDiff = (orgStats.mortalityRate - farmerStats.mortalityRate) / orgStats.mortalityRate;
                    score += Math.max(-25, Math.min(25, mortalityDiff * 50));
                }

                // FCR comparison: +25 if better than avg, -25 if worse
                if (orgStats.fcr > 0) {
                    const fcrDiff = (orgStats.fcr - farmerStats.fcr) / orgStats.fcr;
                    score += Math.max(-25, Math.min(25, fcrDiff * 50));
                }
            }

            return {
                farmer: {
                    mortalityRate: farmerStats.mortalityRate,
                    fcr: farmerStats.fcr,
                    totalCycles: farmerStats.cycleCount,
                    totalBirds: farmerStats.totalDoc,
                    totalMortality: farmerStats.totalMortality,
                    totalFeed: farmerStats.totalIntake,
                    avgAge: farmerStats.avgAge
                },
                organization: {
                    mortalityRate: orgStats.mortalityRate,
                    fcr: orgStats.fcr,
                    totalCycles: orgStats.cycleCount,
                    avgAge: orgStats.avgAge
                },
                score: Math.round(Math.max(0, Math.min(100, score))),
                hasEnoughData: farmerStats.cycleCount >= 1
            };
        }),
});
