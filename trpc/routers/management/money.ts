import * as svc from "@/modules/money/server/money-service";
import { entryInput, listInput, moneyNumber } from "@/modules/money/server/schemas";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { createTRPCRouter, managementProProcedure } from "../../init";

// Management sees the whole org; list/summary can narrow to one officer.
const orgScope = (input: { orgId: string }): svc.Scope => ({ orgId: input.orgId });

// View-only managers can read but not write.
const assertCanEdit = (ctx: { user: { globalRole?: string | null }; membership?: { accessLevel: string } | null }) => {
    if (ctx.user.globalRole === "ADMIN") return;
    if (ctx.membership?.accessLevel !== "EDIT") {
        throw new TRPCError({ code: "FORBIDDEN", message: "View-only managers can't change Money info." });
    }
};

export const managementMoneyRouter = createTRPCRouter({
    list: managementProProcedure.input(listInput)
        .query(({ ctx, input }) => svc.list(ctx.db, svc.narrowScopeToOfficer(orgScope(input), input.officerId), input)),
    summary: managementProProcedure.input(z.object({ officerId: z.string().optional().nullable() }))
        .query(({ ctx, input }) => svc.summary(ctx.db, svc.narrowScopeToOfficer(orgScope(input), input.officerId))),
    farmer: managementProProcedure.input(z.object({ farmerId: z.string() }))
        .query(({ ctx, input }) => svc.farmerDetail(ctx.db, orgScope(input), input.farmerId)),
    openAccount: managementProProcedure.input(z.object({ farmerId: z.string(), openingBalance: moneyNumber(), cutoffDate: z.coerce.date() }))
        .mutation(({ ctx, input }) => { assertCanEdit(ctx as any); return svc.openAccount(ctx.db, orgScope(input), ctx.user.id, input); }),
    updateAccount: managementProProcedure.input(z.object({ farmerId: z.string(), openingBalance: moneyNumber().optional(), cutoffDate: z.coerce.date().optional() }))
        .mutation(({ ctx, input }) => { assertCanEdit(ctx as any); return svc.updateAccount(ctx.db, orgScope(input), ctx.user.id, input); }),
    availableSales: managementProProcedure.input(z.object({ farmerId: z.string(), includeOlder: z.boolean().default(false), entryId: z.string().optional() }))
        .query(({ ctx, input }) => svc.availableSales(ctx.db, orgScope(input), input)),
    createEntry: managementProProcedure.input(z.object({ farmerId: z.string(), entry: entryInput }))
        .mutation(({ ctx, input }) => { assertCanEdit(ctx as any); return svc.createEntry(ctx.db, orgScope(input), ctx.user.id, input.farmerId, input.entry); }),
    updateEntry: managementProProcedure.input(z.object({ entryId: z.string(), entry: entryInput }))
        .mutation(({ ctx, input }) => { assertCanEdit(ctx as any); return svc.updateEntry(ctx.db, orgScope(input), ctx.user.id, input.entryId, input.entry); }),
    revertEntry: managementProProcedure.input(z.object({ entryId: z.string(), reason: z.string().trim().min(1).max(300) }))
        .mutation(({ ctx, input }) => { assertCanEdit(ctx as any); return svc.revertEntry(ctx.db, orgScope(input), ctx.user.id, input.entryId, input.reason); }),
    setFarmerCode: managementProProcedure.input(z.object({ farmerId: z.string(), code: z.string().max(40).nullable() }))
        .mutation(({ ctx, input }) => { assertCanEdit(ctx as any); return svc.setFarmerCode(ctx.db, orgScope(input), input); }),
    branches: managementProProcedure.input(z.object({ bankCode: z.string(), q: z.string().default("") }))
        .query(({ ctx, input }) => svc.branches(ctx.db, orgScope(input), input)),
    // Read-only: any management access level.
    summaryReport: managementProProcedure.input(z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional(), officerId: z.string().optional().nullable() }))
        .query(({ ctx, input }) => svc.managementSummaryReport(ctx.db, input.orgId, input)),
    statement: managementProProcedure.input(z.object({ farmerId: z.string(), from: z.coerce.date(), to: z.coerce.date() }))
        .query(({ ctx, input }) => svc.statement(ctx.db, orgScope(input), input)),
    statements: managementProProcedure.input(z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional(), officerId: z.string().optional().nullable() }))
        .query(({ ctx, input }) => svc.statements(ctx.db, svc.narrowScopeToOfficer(orgScope(input), input.officerId), input)),
});
