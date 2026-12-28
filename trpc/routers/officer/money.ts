import * as svc from "@/modules/money/server/money-service";
import { entryInput, listInput, moneyNumber } from "@/modules/money/server/schemas";
import { z } from "zod";
import { createTRPCRouter, orgProProcedure } from "../../init";

// Officer scope is pinned to the caller; any officerId in the input is ignored.
const scopeOf = (ctx: { user: { id: string } }, input: { orgId: string }): svc.Scope => ({ orgId: input.orgId, officerId: ctx.user.id });

export const officerMoneyRouter = createTRPCRouter({
    list: orgProProcedure.input(listInput).query(({ ctx, input }) => svc.list(ctx.db, scopeOf(ctx, input), input)),
    // officerId is accepted (and ignored) so the officer and management routers share one input shape.
    summary: orgProProcedure.input(z.object({ officerId: z.string().optional().nullable() })).query(({ ctx, input }) => svc.summary(ctx.db, scopeOf(ctx, input))),
    farmer: orgProProcedure.input(z.object({ farmerId: z.string() }))
        .query(({ ctx, input }) => svc.farmerDetail(ctx.db, scopeOf(ctx, input), input.farmerId)),
    openAccount: orgProProcedure.input(z.object({ farmerId: z.string(), openingBalance: moneyNumber(), cutoffDate: z.coerce.date() }))
        .mutation(({ ctx, input }) => svc.openAccount(ctx.db, scopeOf(ctx, input), ctx.user.id, input)),
    updateAccount: orgProProcedure.input(z.object({ farmerId: z.string(), openingBalance: moneyNumber().optional(), cutoffDate: z.coerce.date().optional() }))
        .mutation(({ ctx, input }) => svc.updateAccount(ctx.db, scopeOf(ctx, input), ctx.user.id, input)),
    availableSales: orgProProcedure.input(z.object({ farmerId: z.string(), includeOlder: z.boolean().default(false), entryId: z.string().optional() }))
        .query(({ ctx, input }) => svc.availableSales(ctx.db, scopeOf(ctx, input), input)),
    createEntry: orgProProcedure.input(z.object({ farmerId: z.string(), entry: entryInput }))
        .mutation(({ ctx, input }) => svc.createEntry(ctx.db, scopeOf(ctx, input), ctx.user.id, input.farmerId, input.entry)),
    updateEntry: orgProProcedure.input(z.object({ entryId: z.string(), entry: entryInput }))
        .mutation(({ ctx, input }) => svc.updateEntry(ctx.db, scopeOf(ctx, input), ctx.user.id, input.entryId, input.entry)),
    revertEntry: orgProProcedure.input(z.object({ entryId: z.string(), reason: z.string().trim().min(1).max(300) }))
        .mutation(({ ctx, input }) => svc.revertEntry(ctx.db, scopeOf(ctx, input), ctx.user.id, input.entryId, input.reason)),
    setFarmerCode: orgProProcedure.input(z.object({ farmerId: z.string(), code: z.string().max(40).nullable() }))
        .mutation(({ ctx, input }) => svc.setFarmerCode(ctx.db, scopeOf(ctx, input), input)),
    branches: orgProProcedure.input(z.object({ bankCode: z.string(), q: z.string().default("") }))
        .query(({ ctx, input }) => svc.branches(ctx.db, scopeOf(ctx, input), input)),
    summaryReport: orgProProcedure.input(z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }))
        .query(({ ctx, input }) => svc.summaryReport(ctx.db, scopeOf(ctx, input), input)),
    statement: orgProProcedure.input(z.object({ farmerId: z.string(), from: z.coerce.date(), to: z.coerce.date() }))
        .query(({ ctx, input }) => svc.statement(ctx.db, scopeOf(ctx, input), input)),
    statements: orgProProcedure.input(z.object({ from: z.coerce.date().optional(), to: z.coerce.date().optional() }))
        .query(({ ctx, input }) => svc.statements(ctx.db, scopeOf(ctx, input), input)),
    setCanAskPrice: orgProProcedure.input(z.object({ price: z.number().positive().max(100000) }))
        .mutation(({ ctx, input }) => svc.setCanAskPrice(ctx.db, input.orgId, ctx.user.id, input.price)),
});
