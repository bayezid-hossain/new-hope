import { TRPCError } from "@trpc/server";
import { sql } from "drizzle-orm";

/** "text" / "image" / "vision" / "voice" are the daily uses; "*_try" count every attempt (kind is free text in ai_usage). */
export type UseKind = "text" | "image" | "vision" | "voice";
export type AiKind = UseKind | `${UseKind}_try`;
type Db = { execute: (q: any) => Promise<any> };

/** Asia/Dhaka (UTC+6, no DST) calendar day as YYYY-MM-DD. */
export const dhakaDay = (d = new Date()) => new Date(d.getTime() + 6 * 3600e3).toISOString().slice(0, 10);

/** UTC calendar day as YYYY-MM-DD: the shared caps follow Cloudflare's daily free allocation, which resets at 00:00 UTC. */
export const utcDay = (d = new Date()) => d.toISOString().slice(0, 10);

// drizzle's neon-serverless driver returns a pg QueryResult ({ rows }); other drivers return the rows array.
const rowsOf = <R>(r: any): R[] => (Array.isArray(r) ? r : r?.rows ?? []);

/** Takes one use atomically. Returns the day it was counted on, or null when the daily limit is already reached. */
export async function takeUse(db: Db, userId: string, kind: AiKind, limit: number): Promise<string | null> {
    if (!(limit > 0)) return null;
    const day = dhakaDay();
    const r = await db.execute(sql`
        INSERT INTO ai_usage (user_id, day, kind, count) VALUES (${userId}, ${day}, ${kind}, 1)
        ON CONFLICT (user_id, day, kind) DO UPDATE SET count = ai_usage.count + 1 WHERE ai_usage.count < ${limit}
        RETURNING count`);
    return rowsOf(r).length > 0 ? day : null;
}

/** Gives back a use after a failed AI call, on the day it was taken (a call can cross Dhaka midnight). */
export async function refundUse(db: Db, userId: string, kind: AiKind, day: string): Promise<void> {
    await db.execute(sql`UPDATE ai_usage SET count = GREATEST(count - 1, 0) WHERE user_id = ${userId} AND day = ${day} AND kind = ${kind}`);
}

/**
 * Takes one use of the account-wide (all users together) daily cap for a Cloudflare kind, atomically, on the UTC day.
 * Returns the day, or null when the cap is reached. Never refunded: it counts calls made to the shared Cloudflare account.
 */
export async function takeGlobalUse(db: Db, kind: "vision" | "image", limit: number): Promise<string | null> {
    if (!(limit > 0)) return null;
    const day = utcDay();
    const r = await db.execute(sql`
        INSERT INTO ai_global_usage (day, kind, count) VALUES (${day}, ${kind}, 1)
        ON CONFLICT (day, kind) DO UPDATE SET count = ai_global_usage.count + 1 WHERE ai_global_usage.count < ${limit}
        RETURNING count`);
    return rowsOf(r).length > 0 ? day : null;
}

/** Today's used counts. */
export async function usage(db: Db, userId: string): Promise<Record<UseKind, number>> {
    const r = await db.execute(sql`SELECT kind, count FROM ai_usage WHERE user_id = ${userId} AND day = ${dhakaDay()}`);
    const rows = rowsOf<{ kind: string; count: number }>(r);
    const of = (k: string) => Number(rows.find((x) => x.kind === k)?.count ?? 0);
    return { text: of("text"), image: of("image"), vision: of("vision"), voice: of("voice") };
}

// Attempts per day, refunded or not: 3x the daily limit. Stops a client from looping on provider failures
// (each refunded failure still costs provider quota).
const TRY_FACTOR = 3;

/**
 * Takes an attempt (never refunded) and a daily use, then, with `globalLimit` (vision and image, the shared Cloudflare
 * account), a use of the account-wide UTC-day cap; runs `fn`.
 * Errors: AI_LIMIT (429, this user's cap), AI_SHARED_LIMIT (429, the shared cap or Cloudflare's daily allocation),
 * BAD_REQUEST from the provider call (AI_TOO_LARGE, AI_BAD_AUDIO, AI_BAD_IMAGE), else AI_BUSY (503).
 * The user's use is refunded when the call did not cost anything we count against them: provider errors, network,
 * timeouts (Error("AI_BUSY") or anything unexpected), a refused file, the shared cap. Not refunded: invalid model output
 * (Error("AI_INVALID"): tokens were spent) and AI_TOO_LARGE from the provider (a recording found too long after Whisper
 * billed it). The shared count is never refunded.
 */
export async function withUse<T>(db: Db, userId: string, kind: UseKind, limit: number, fn: () => Promise<T>, opts: { globalLimit?: number } = {}): Promise<T> {
    const limitHit = () => new TRPCError({ code: "TOO_MANY_REQUESTS", message: "AI_LIMIT" });
    const refund = (day: string) => refundUse(db, userId, kind, day).catch((err) => console.warn("[ai] refund failed:", err?.message ?? err));
    if (!(await takeUse(db, userId, `${kind}_try`, limit * TRY_FACTOR))) throw limitHit();
    const day = await takeUse(db, userId, kind, limit);
    if (!day) throw limitHit();
    if (opts.globalLimit !== undefined && (kind === "vision" || kind === "image")) {
        if (!(await takeGlobalUse(db, kind, opts.globalLimit))) {
            await refund(day);
            throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "AI_SHARED_LIMIT" });
        }
    }
    try {
        return await fn();
    } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const spent = msg === "AI_INVALID" || (e instanceof TRPCError && msg === "AI_TOO_LARGE");
        if (!spent) await refund(day);
        if (e instanceof TRPCError) throw e;
        if (msg !== "AI_BUSY" && msg !== "AI_INVALID") console.warn("[ai] presentation call failed:", msg);
        throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "AI_BUSY" });
    }
}
