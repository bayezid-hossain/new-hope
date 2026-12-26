import { z } from "zod";

export const bankNote = z.enum(["NPSB", "BFTN", "EFTN", "RTGS"]);
const optText = z.string().trim().max(200).optional().nullable().transform((v) => (v ? v : null));

const entryCommon = {
    entryDate: z.coerce.date(),
    bankCode: z.string().trim().min(1).max(20),
    fromBankCode: z.string().trim().max(20).optional().nullable().transform((v) => (v ? v : null)),
    bankNote: bankNote.optional().nullable().transform((v) => v ?? null),
    bankCharge: z.number().nonnegative().optional().nullable().transform((v) => v ?? null),
    branchName: optText,
    note: z.string().trim().max(1000).optional().nullable().transform((v) => (v ? v : null)),
};

export const entryInput = z.discriminatedUnion("purpose", [
    z.object({ purpose: z.literal("broiler_sale"), saleEventIds: z.array(z.string()).min(1).max(200), orderNo: optText, ...entryCommon }),
    z.object({ purpose: z.literal("security_money"), amount: z.number().positive(), ...entryCommon }),
]).refine((v) => !v.fromBankCode || !!v.bankNote, { message: "Pick NPSB, BFTN, EFTN or RTGS for a From bank", path: ["bankNote"] });

export type EntryInput = z.output<typeof entryInput>;

export const listInput = z.object({
    officerId: z.string().optional().nullable(),
    search: z.string().optional(),
    filter: z.enum(["all", "collect", "advance"]).default("all"),
    from: z.coerce.date().optional().nullable(),
    to: z.coerce.date().optional().nullable(),
});

export type ListInput = z.output<typeof listInput>;
