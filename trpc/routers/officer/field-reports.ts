import * as svc from "@/modules/field-reports/server/field-reports-service";
import {
    idInput, nfvFields, nfvListInput, nfvUpdateInput, wrListInput, wrPrefillInput, wrSaveInput,
} from "@/modules/field-reports/server/schemas";
import { createTRPCRouter, orgProcedure } from "../../init";

// Officer scope is pinned to the caller; any officerId in the input is ignored.
const scopeOf = (ctx: { user: { id: string } }, input: { orgId: string }): svc.Scope => ({ orgId: input.orgId, officerId: ctx.user.id });

export const officerNewFarmVisitsRouter = createTRPCRouter({
    list: orgProcedure.input(nfvListInput).query(({ ctx, input }) => svc.nfvList(ctx.db, scopeOf(ctx, input), input)),
    create: orgProcedure.input(nfvFields).mutation(({ ctx, input }) => {
        const { orgId, ...fields } = input as typeof input & { orgId: string };
        return svc.nfvCreate(ctx.db, scopeOf(ctx, input), fields);
    }),
    update: orgProcedure.input(nfvUpdateInput).mutation(({ ctx, input }) => {
        const { orgId, id, ...fields } = input as typeof input & { orgId: string };
        return svc.nfvUpdate(ctx.db, scopeOf(ctx, input), id, fields);
    }),
    delete: orgProcedure.input(idInput).mutation(({ ctx, input }) => svc.nfvDelete(ctx.db, scopeOf(ctx, input), input.id)),
    suggestions: orgProcedure.query(({ ctx, input }) => svc.nfvSuggestions(ctx.db, scopeOf(ctx, input))),
});

export const officerWeeklyReportsRouter = createTRPCRouter({
    list: orgProcedure.input(wrListInput).query(({ ctx, input }) => svc.wrList(ctx.db, scopeOf(ctx, input), input)),
    get: orgProcedure.input(idInput).query(({ ctx, input }) => svc.wrGet(ctx.db, scopeOf(ctx, input), input.id)),
    prefill: orgProcedure.input(wrPrefillInput).query(({ ctx, input }) => svc.wrPrefill(ctx.db, scopeOf(ctx, input), input)),
    save: orgProcedure.input(wrSaveInput).mutation(({ ctx, input }) => svc.wrSave(ctx.db, scopeOf(ctx, input), input)),
    delete: orgProcedure.input(idInput).mutation(({ ctx, input }) => svc.wrDelete(ctx.db, scopeOf(ctx, input), input.id)),
});
