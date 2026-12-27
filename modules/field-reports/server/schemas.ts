import { z } from "zod";

const ymdRe = /^\d{4}-\d{2}-\d{2}$/;
/** A calendar date as YYYY-MM-DD (must be a real date). */
export const ymd = () => z.string().regex(ymdRe, "Expected YYYY-MM-DD")
    .refine((s) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; }, "Invalid date");

const optText = (max: number) => z.string().trim().max(max).optional().nullable().transform((v) => v ?? "");

// ---------- New farm visits ----------
export const nfvFields = z.object({
    visitDate: ymd(),
    location: z.string().trim().min(1, "Location is required").max(200),
    farmerName: z.string().trim().min(1, "Farmer name is required").max(200),
    cap: z.number().int().nonnegative().optional().nullable().transform((v) => v ?? null),
    feed: optText(200),
    doc: optText(200),
    company: optText(200),
    note: optText(2000),
});
export type NfvFields = z.output<typeof nfvFields>;

export const nfvListInput = z.object({
    officerId: z.string().optional().nullable(),
    from: ymd().optional().nullable(),
    to: ymd().optional().nullable(),
    search: z.string().optional().nullable(),
});
export type NfvListInput = z.output<typeof nfvListInput>;

export const nfvUpdateInput = z.object({ id: z.string() }).merge(nfvFields);
export const idInput = z.object({ id: z.string() });

// ---------- Weekly reports ----------
const reportText = (max: number) => z.string().trim().min(1, "Required").max(max);

export const wrDay = z.object({ date: ymd(), newFarm: z.number().int().nonnegative(), oldFarm: z.number().int().nonnegative() });

export const wrSaveInput = z.object({
    weekStart: ymd(),
    days: z.array(wrDay).length(6),
    feedCondition: reportText(2000),
    marketCondition: reportText(2000),
    docPlan: reportText(200),
    remarks: reportText(2000),
});
export type WrSaveInput = z.output<typeof wrSaveInput>;

export const wrPrefillInput = z.object({ weekStart: ymd() });
export const wrListInput = z.object({
    officerId: z.string().optional().nullable(),
    weekStart: ymd().optional().nullable(),
    weekFrom: ymd().optional().nullable(),
    weekTo: ymd().optional().nullable(),
});
