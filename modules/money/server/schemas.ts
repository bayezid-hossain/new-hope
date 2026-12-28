import { z } from "zod";

export const bankNote = z.enum(["NPSB", "BFTN", "EFTN", "RTGS"]);
/** Rounds money to 2 decimals once, at input; the server then works with these exact values. */
export const round2 = (v: number) => Math.round(v * 100) / 100;
/** A money amount (any sign), rounded to 2 decimals. */
export const moneyNumber = () => z.number().transform(round2);

const optText = z.string().trim().max(200).optional().nullable().transform((v) => (v ? v : null));

const entryBase = {
    entryDate: z.coerce.date(),
    note: z.string().trim().max(1000).optional().nullable().transform((v) => (v ? v : null)),
};

const bankParts = {
    bankCode: z.string().trim().min(1).max(20),
    fromBankCode: z.string().trim().max(20).optional().nullable().transform((v) => (v ? v : null)),
    bankNote: bankNote.optional().nullable().transform((v) => v ?? null),
    bankCharge: z.number().nonnegative().optional().nullable().transform((v) => (v == null ? null : round2(v))),
    branchName: optText,
};

const typedAmount = z.number().transform(round2).pipe(z.number().positive());

export const entryInput = z.discriminatedUnion("purpose", [
    z.object({ purpose: z.literal("broiler_sale"), saleEventIds: z.array(z.string()).min(1).max(200), orderNo: optText, ...entryBase }),
    z.object({ purpose: z.literal("security_money"), amount: typedAmount, ...bankParts, ...entryBase }),
    z.object({ purpose: z.literal("deposit"), amount: typedAmount, ...bankParts, ...entryBase }),
]).refine((v) => v.purpose === "broiler_sale" || !v.fromBankCode || !!v.bankNote, { message: "Pick NPSB, BFTN, EFTN or RTGS for a From bank", path: ["bankNote"] });

export type EntryInput = z.output<typeof entryInput>;

export const listInput = z.object({
    officerId: z.string().optional().nullable(),
    search: z.string().optional(),
    filter: z.enum(["all", "collect", "advance"]).default("all"),
    from: z.coerce.date().optional().nullable(),
    to: z.coerce.date().optional().nullable(),
});

export type ListInput = z.output<typeof listInput>;
