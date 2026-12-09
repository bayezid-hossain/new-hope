import { sql } from "drizzle-orm";

export type AiKind = "text" | "image";

/** Asia/Dhaka (UTC+6, no DST) calendar day as YYYY-MM-DD. */
export const dhakaDay = (d = new Date()) => new Date(d.getTime() + 6 * 3600e3).toISOString().slice(0, 10);

// drizzle's neon-serverless driver returns a pg QueryResult ({ rows }); other drivers return the rows array.
const rowsOf = <R>(r: any): R[] => (Array.isArray(r) ? r : r?.rows ?? []);

/** Takes one use atomically. Returns false when the daily limit is already reached. */
export async function takeUse(db: { execute: (q: any) => Promise<any> }, userId: string, kind: AiKind, limit: number): Promise<boolean> {
    if (!(limit > 0)) return false;
    const day = dhakaDay();
    const r = await db.execute(sql`
        INSERT INTO ai_usage (user_id, day, kind, count) VALUES (${userId}, ${day}, ${kind}, 1)
        ON CONFLICT (user_id, day, kind) DO UPDATE SET count = ai_usage.count + 1 WHERE ai_usage.count < ${limit}
        RETURNING count`);
    return rowsOf(r).length > 0;
}

/** Gives back a use after a failed AI call. */
export async function refundUse(db: { execute: (q: any) => Promise<any> }, userId: string, kind: AiKind): Promise<void> {
    await db.execute(sql`UPDATE ai_usage SET count = GREATEST(count - 1, 0) WHERE user_id = ${userId} AND day = ${dhakaDay()} AND kind = ${kind}`);
}

/** Today's used counts. */
export async function usage(db: { execute: (q: any) => Promise<any> }, userId: string): Promise<{ text: number; image: number }> {
    const r = await db.execute(sql`SELECT kind, count FROM ai_usage WHERE user_id = ${userId} AND day = ${dhakaDay()}`);
    const rows = rowsOf<{ kind: string; count: number }>(r);
    const of = (k: string) => Number(rows.find((x) => x.kind === k)?.count ?? 0);
    return { text: of("text"), image: of("image") };
}
