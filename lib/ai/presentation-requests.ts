import { TRPCError } from "@trpc/server";
import { keepGroundedBullets, slideNumbers } from "./number-check";
import { draftUser, insightsUser, rewriteUser } from "./presentation-prompts";
import { createRedactor, dropPhoneColumns, type Redactor } from "./redact";

/**
 * Token budget for Groq's free tier: 8,000 tokens per minute per model, prompt + completion counted together
 * (and reasoning tokens count against the completion cap).
 * Measured on deck payloads: ~0.4 prompt tokens per char of JSON (digits and punctuation tokenize densely).
 * - insights / draft: up to 12,000 chars of data (~5,000 tokens with the instructions) + 2,500 completion tokens:
 *   at most ~7,500, so one full request fits in a minute. A full 11-slide deck is ~5,000 chars (2,200 prompt tokens).
 * - rewrite: 6,000 chars (~2,500 tokens) + 1,500 completion tokens.
 * Larger requests are refused with BAD_REQUEST "AI_TOO_LARGE" before any quota is taken.
 */
export const AI_BUDGET = {
    insights: { maxTokens: 2500, promptChars: 12000 },
    draft: { maxTokens: 2500, promptChars: 12000 },
    rewrite: { maxTokens: 1500, promptChars: 6000 },
};

const MAX_BULLET_CHARS = 160;

function checkBudget(data: unknown, maxChars: number): void {
    if (JSON.stringify(data).length > maxChars) throw new TRPCError({ code: "BAD_REQUEST", message: "AI_TOO_LARGE" });
}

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
