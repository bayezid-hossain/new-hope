import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { keepGroundedBullets, slideNumbers } from "./number-check";
import { draftUser, insightsUser, rewriteUser, voiceUser, type VoiceTarget } from "./presentation-prompts";
import { createRedactor, dropPhoneColumns, type Redactor } from "./redact";
import { infographicUser, type InfographicLayout } from "./infographic";
import { normalizeRows } from "./vision-table";

/**
 * Token budget for Groq's free tier: 8,000 tokens per minute per model, prompt + completion counted together
 * (and reasoning tokens count against the completion cap).
 * Measured on deck payloads: ~0.4 prompt tokens per char of JSON (digits and punctuation tokenize densely).
 * - insights / draft: up to 12,000 chars of data (~5,000 tokens with the instructions) + 2,500 completion tokens:
 *   at most ~7,500, so one full request fits in a minute. A full 11-slide deck is ~5,000 chars (2,200 prompt tokens).
 * - rewrite: 6,000 chars (~2,500 tokens) + 1,500 completion tokens.
 * - infographic: topic + context, raw length (zod caps them at 200 + 1,500 chars; ~1,500 prompt tokens with the
 *   instructions, more in Bangla) + 3,000 completion tokens (a Bangla tableCards reply needs ~2,000).
 * Larger requests are refused with BAD_REQUEST "AI_TOO_LARGE" before any quota is taken.
 */
export const AI_BUDGET = {
    insights: { maxTokens: 2500, promptChars: 12000 },
    draft: { maxTokens: 2500, promptChars: 12000 },
    rewrite: { maxTokens: 1500, promptChars: 6000 },
    infographic: { maxTokens: 3000, promptChars: 3500 },
};

const MAX_BULLET_CHARS = 160;

const tooLarge = () => new TRPCError({ code: "BAD_REQUEST", message: "AI_TOO_LARGE" });

function checkBudget(data: unknown, maxChars: number): void {
    if (JSON.stringify(data).length > maxChars) throw tooLarge();
}

/**
 * A base64 media input (audio or image). Over 4,000,000 chars is refused by zod with the message AI_TOO_LARGE (the
 * error formatter in trpc/init sends a zod error's field messages as the error message); under 16 chars with `badMessage`.
 * The per-format caps (smaller) are checked by checkAudio / checkVisionImage, also as AI_TOO_LARGE.
 */
export const mediaBase64 = (badMessage: "AI_BAD_AUDIO" | "AI_BAD_IMAGE") =>
    z.string().min(16, badMessage).max(4_000_000, "AI_TOO_LARGE");

// ---------- insights ----------

export type InsightSlideIn = {
    slideId: string;
    title: string;
    kind: "chart" | "table";
    categories?: string[];
    series?: { name: string; values: (number | null)[] }[];
    rows?: string[][];
};
export type InsightsPrepared = { slides: InsightSlideIn[]; user: string; redactor: Redactor };

/** Drops phone columns, masks phone numbers, checks the budget, builds the prompt. */
export function prepareInsights(input: InsightSlideIn[]): InsightsPrepared {
    const redactor = createRedactor();
    const slides = input.map((s) => ({
        ...s,
        title: redactor.text(s.title),
        categories: s.categories?.map(redactor.text),
        series: s.series?.map((se) => ({ ...se, name: redactor.text(se.name) })),
        rows: s.rows ? redactor.rows(dropPhoneColumns(s.rows)) : undefined,
    }));
    checkBudget(slides, AI_BUDGET.insights.promptChars);
    return { slides, user: insightsUser(slides), redactor };
}

type InsightsOut = { slides: { slideId: string; bullets: { text: string; numbers?: string[] }[] }[] };

/** Known slides only; bullets with ungrounded numbers dropped; at most 3 bullets of at most 160 chars. */
export function finishInsights(out: InsightsOut, p: InsightsPrepared, o: { years: number[] }) {
    const byId = new Map(p.slides.map((s) => [s.slideId, s]));
    return {
        slides: out.slides
            .filter((s) => byId.has(s.slideId))
            .map((s) => {
                const src = byId.get(s.slideId)!;
                const count = Math.max(src.categories?.length ?? 0, (src.rows?.length ?? 1) - 1);
                return {
                    slideId: s.slideId,
                    bullets: keepGroundedBullets(s.bullets, { numbers: slideNumbers(src), years: o.years, count })
                        .slice(0, 3)
                        .map((b) => ({ text: p.redactor.restore(b.text.trim()).slice(0, MAX_BULLET_CHARS).trim(), numbers: b.numbers ?? [] })),
                };
            }),
    };
}

// ---------- draft ----------

export type DraftSlideIn = { slideId: string; kind: string; text?: string; rows?: string[][] };
export type DraftPrepared = { ids: Set<string>; user: string; redactor: Redactor };

/** Masks phone numbers in every string of the facts and slides (numbers stay numbers), checks the budget. */
export function prepareDraft(facts: Record<string, unknown>, input: DraftSlideIn[]): DraftPrepared {
    const redactor = createRedactor();
    const f = redactor.deep(facts);
    const slides = input.map((s) => ({ ...s, text: s.text === undefined ? undefined : redactor.text(s.text), rows: s.rows && redactor.rows(s.rows) }));
    checkBudget({ facts: f, slides }, AI_BUDGET.draft.promptChars);
    return { ids: new Set(input.map((s) => s.slideId)), user: draftUser(f, slides), redactor };
}

type DraftOut = { slides: { slideId: string; text?: string; rows?: string[][] }[] };

/** Known slides only, phone numbers put back. */
export function finishDraft(out: DraftOut, p: DraftPrepared): DraftOut {
    return {
        slides: out.slides
            .filter((s) => p.ids.has(s.slideId))
            .map((s) => ({
                slideId: s.slideId,
                ...(s.text !== undefined && { text: p.redactor.restore(s.text) }),
                ...(s.rows !== undefined && { rows: p.redactor.restoreRows(s.rows) }),
            })),
    };
}

// ---------- rewrite ----------

export type RewritePrepared = { hasText: boolean; hasRows: boolean; user: string; redactor: Redactor };

export function prepareRewrite(mode: string, instruction: string | undefined, text: string | undefined, rows: string[][] | undefined): RewritePrepared {
    const redactor = createRedactor();
    const payload = { text: text === undefined ? undefined : redactor.text(text), rows: rows && redactor.rows(rows) };
    checkBudget({ instruction, ...payload }, AI_BUDGET.rewrite.promptChars);
    return { hasText: text !== undefined, hasRows: rows !== undefined, user: rewriteUser(mode, instruction, payload), redactor };
}

/** Only what was sent comes back, phone numbers put back. */
export function finishRewrite(out: { text?: string; rows?: string[][] }, p: RewritePrepared) {
    return {
        text: p.hasText && out.text !== undefined ? p.redactor.restore(out.text) : undefined,
        rows: p.hasRows && out.rows !== undefined ? p.redactor.restoreRows(out.rows) : undefined,
    };
}

// ---------- voice to slide ----------

/**
 * voice: the transcript is capped at 4,000 chars by the input (~2,000 tokens with the instructions; Bangla tokenizes denser).
 * Completion tokens per target: a 30-row table needs more than 6 bullets or 10 pairs.
 */
export const VOICE_BUDGET = { maxTokens: { bullets: 1500, rows: 2500, pairs: 1500 } satisfies Record<VoiceTarget, number>, promptChars: 6000, bullets: 6, rows: 30, cols: 12, cellChars: 200, pairs: 10, pairChars: 300 };

export type VoicePrepared = { target: VoiceTarget; headers?: string[]; user: string; redactor: Redactor };

/** Masks phone numbers in the transcript (and headers), checks the budget, builds the prompt. */
export function prepareVoice(target: VoiceTarget, transcript: string, headers?: string[]): VoicePrepared {
    const redactor = createRedactor();
    const t = redactor.text(transcript);
    const h = headers?.length ? headers.map((x) => x.replace(/\s+/g, " ").trim()).slice(0, VOICE_BUDGET.cols) : undefined;
    checkBudget({ t, h }, VOICE_BUDGET.promptChars);
    return { target, headers: h, user: voiceUser(target, t, h), redactor };
}

export type VoiceOut = { bullets?: string[]; rows?: string[][]; pairs?: { problem: string; solution: string }[] };
const cut = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n).trim();

/**
 * bullets -> { text } ("• " lines); rows -> { rows } (header row first; exactly the given headers when sent);
 * pairs -> { rows: [problem, solution][] } (no header row). Phone numbers put back. With headers and nothing tabular said,
 * rows is just the header row. Throws Error("AI_INVALID") when the reply has nothing for the target (tokens spent, not refunded).
 */
export function finishVoice(out: VoiceOut, p: VoicePrepared): { text: string } | { rows: string[][] } {
    // Placeholders go back before cutting, so a [P#] at the edge is never cut in half.
    const r = (s: string, n: number) => cut(p.redactor.restore(s), n);
    if (p.target === "bullets") {
        const lines = (out.bullets ?? []).map((b) => r(b.replace(/^\s*(?:[•\-*–]|\d+[.)])\s*/, ""), MAX_BULLET_CHARS)).filter(Boolean).slice(0, VOICE_BUDGET.bullets);
        if (!lines.length) throw new Error("AI_INVALID");
        return { text: lines.map((l) => `• ${l}`).join("\n") };
    }
    if (p.target === "pairs") {
        const rows = (out.pairs ?? []).map((x) => [r(x.problem, VOICE_BUDGET.pairChars), r(x.solution, VOICE_BUDGET.pairChars)]).filter((x) => x[0] !== "").slice(0, VOICE_BUDGET.pairs);
        if (!rows.length) throw new Error("AI_INVALID");
        return { rows };
    }
    const norm = normalizeRows((out.rows ?? []).map((row) => row.map((c) => r(c, VOICE_BUDGET.cellChars))), p.headers);
    const rows = norm.slice(0, VOICE_BUDGET.rows + 1);
    if (!rows.length) throw new Error("AI_INVALID");
    return { rows };
}

const vstr = z.union([z.string(), z.number(), z.null()]).transform((v) => (v === null ? "" : String(v)));
/** Reply schema per target: at least one bullet / row / pair, else the model is asked again. */
export const voiceOutSchema = {
    bullets: z.object({ bullets: z.array(vstr).min(1) }),
    rows: z.object({ rows: z.array(z.array(vstr)).min(1) }),
    pairs: z.object({ pairs: z.array(z.object({ problem: vstr, solution: vstr.optional().transform((v) => v ?? "") })).min(1) }),
} satisfies Record<VoiceTarget, z.ZodTypeAny>;

// ---------- infographic ----------

export type InfographicPrepared = { user: string; redactor: Redactor };

/** Checks the budget on the raw topic + context length, masks phone numbers in them, builds the prompt. */
export function prepareInfographic(topic: string, context: string | undefined, layout?: InfographicLayout): InfographicPrepared {
    if (topic.length + (context?.length ?? 0) > AI_BUDGET.infographic.promptChars) throw tooLarge();
    const redactor = createRedactor();
    const t = redactor.text(topic);
    const c = context === undefined ? undefined : redactor.text(context);
    return { user: infographicUser(t, c, layout), redactor };
}

/** Puts back any phone number the model copied from the context, in every string of the result. */
export function finishInfographic<T>(out: T, p: InfographicPrepared): T {
    const walk = (v: unknown): unknown =>
        typeof v === "string" ? p.redactor.restore(v) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
    return walk(out) as T;
}
