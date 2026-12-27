import * as svc from "@/modules/field-reports/server/field-reports-service";
import { nfvListInput, wrListInput } from "@/modules/field-reports/server/schemas";
import { z } from "zod";
import { createTRPCRouter, managementProcedure } from "../../init";

// Read-only. Whole org, or one officer when officerId is given.
const scopeOf = (input: { orgId: string; officerId?: string | null }): svc.Scope => ({ orgId: input.orgId, officerId: input.officerId || null });

export const managementNewFarmVisitsRouter = createTRPCRouter({
    list: managementProcedure.input(nfvListInput).query(({ ctx, input }) => svc.nfvList(ctx.db, scopeOf(input), input)),
});

export const managementWeeklyReportsRouter = createTRPCRouter({
    list: managementProcedure.input(wrListInput).query(({ ctx, input }) => svc.wrList(ctx.db, scopeOf(input), input)),
    get: managementProcedure.input(z.object({ id: z.string(), officerId: z.string().optional().nullable() }))
        .query(({ ctx, input }) => svc.wrGet(ctx.db, scopeOf(input), input.id)),
});
