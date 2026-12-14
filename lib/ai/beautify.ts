import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { INFOGRAPHIC_ICONS, normalizeIcon, type InfographicIcon } from "./infographic";
import { numbersIn } from "./number-check";
import { createRedactor, type Redactor } from "./redact";

/**
 * Beautify (spec 2026-12-14, part 2): one slide's compact structure in, a short list of small design actions out.
 * The app applies them (lib/presentation/beautify.ts) between two rule-based tidy passes and checks them again.
 *
 * Every action from the model is checked one by one and dropped when invalid: unknown type or element, an element of the
 * wrong kind or locked, a layout the slide does not list, words not in the text, a chart type other than bar / line or the
 * current one, and `shorten` / `bullets` whose numbers or names differ from the element's text (no number added, none
 * dropped, no ALL-CAPS name or mid-sentence capitalised name dropped). Icons are mapped onto INFOGRAPHIC_ICONS.
 */

export const BEAUTIFY_CAPS = { elements: 40, variants: 12, text: 600, textFallback: 300, actions: 6, words: 3, wordChars: 40, bullets: 8, bulletChars: 160 };
/** ~0.4 prompt tokens per char of JSON; 8,000 chars of slide + instructions stay well under Groq's 8,000 TPM with 1,500 out. */
export const BEAUTIFY_BUDGET = { maxTokens: 1500, promptChars: 8000 };

const BEAUTIFY_CHART_TYPES = ["bar", "line"] as const;

// ---------- input (from the app) ----------

const num = z.number().finite().transform((v) => Math.round(v));
const shortStr = (n: number) => z.string().max(n);
/** Longer text is cut to 600 chars (the model sees that excerpt, or 300 chars when the slide is over budget; grounding uses the same excerpt). */
const excerpt = z.string().max(5000).transform((s) => s.slice(0, BEAUTIFY_CAPS.text));

export const beautifyElementSchema = z.object({
    id: shortStr(40),
    kind: z.enum(["text", "image", "table", "chart", "shape"]),
    x: num, y: num, w: num, h: num,
    text: excerpt.optional(),                 // text elements
    role: shortStr(30).optional(),            // e.g. "title", "body", "logo" (the element's slot)
    rows: z.number().int().min(0).max(500).optional(), // tables
    cols: z.number().int().min(0).max(50).optional(),
    chartType: shortStr(20).optional(),       // charts: "bar" | "barTarget" | "line"
    series: z.number().int().min(0).max(50).optional(),
    categories: z.number().int().min(0).max(500).optional(),
    shape: shortStr(20).optional(),           // shapes: "rect" | "roundRect" | "ellipse" | "line" | "icon"
    locked: z.boolean().optional(),
});
export const beautifySlideSchema = z.object({
    type: shortStr(20),                       // the slide type: "title" | "section" | "text" | "table" | "chart" ...
    layout: shortStr(40).optional(),          // current layout variant id
    variants: z.array(shortStr(40)).max(BEAUTIFY_CAPS.variants).default([]), // layout variant ids the slide can switch to
    width: z.number().finite().optional(),    // slide size in the app's units (default 1280 x 720)
    height: z.number().finite().optional(),
    elements: z.array(beautifyElementSchema).max(BEAUTIFY_CAPS.elements),
});
export type BeautifySlide = z.infer<typeof beautifySlideSchema>;
export type BeautifyElement = z.infer<typeof beautifyElementSchema>;

// ---------- actions (to the app) ----------

const id = z.union([z.string(), z.number()]).transform(String);
export const beautifyActionSchema = z.discriminatedUnion("type", [
    z.object({ type: z.literal("layout"), variant: z.string() }),
    z.object({ type: z.literal("emphasize"), elementId: id, words: z.array(z.string()).min(1) }),
    z.object({ type: z.literal("shorten"), elementId: id, text: z.string().min(1) }),
    z.object({ type: z.literal("bullets"), elementId: id, items: z.array(z.string()).min(2) }),
    z.object({ type: z.literal("chartType"), elementId: id, chartType: z.string() }),
    z.object({ type: z.literal("icon"), elementId: id, icon: z.unknown() }),
    z.object({ type: z.literal("card"), elementId: id }),
]);

export type BeautifyAction =
    | { type: "layout"; variant: string }
    | { type: "emphasize"; elementId: string; words: string[] }
    | { type: "shorten"; elementId: string; text: string }
    | { type: "bullets"; elementId: string; items: string[] }
    | { type: "chartType"; elementId: string; chartType: (typeof BEAUTIFY_CHART_TYPES)[number] }
    | { type: "icon"; elementId: string; icon: InfographicIcon }
    | { type: "card"; elementId: string };

/** The model's reply: any list; each item is checked on its own. */
export const beautifyOutSchema = z.object({ actions: z.array(z.unknown()).default([]) });

// ---------- grounding ----------

const numValue = (raw: string) => Number(raw.replace(/[,%xX]/g, ""));
const numberSet = (s: string) => new Set(numbersIn(s).map(numValue).filter(Number.isFinite));

/** ALL-CAPS tokens (DOC, FCR, CP, farm names typed in capitals) and capitalised words that do not start a sentence. */
export function namesIn(s: string): string[] {
    const out = new Set<string>();
    for (const m of s.matchAll(/\b[A-Z][A-Z0-9&-]*[A-Z0-9]\b/g)) out.add(m[0]);
    for (const sentence of s.split(/[.!?:;\n•]+/)) {
        for (const w of sentence.trim().split(/\s+/).slice(1)) {
            const m = w.match(/^[("']?([A-Z][a-z]+)/);
            if (m) out.add(m[1]);
        }
    }
    return [...out];
}

/** List numbering at the start of a line ("1. ", "2) ") is layout, not a fact: bullets may drop it. */
export const stripListNumbers = (s: string) => s.replace(/^(\s*)\d{1,2}[.)](?=\s)/gm, "$1");
/** "January:" / "Problem:" at the start of a line: labels a rewrite must keep. */
export const labelsIn = (s: string) => [...s.matchAll(/^\s*(?:[•\-*]\s*)?(?:\d{1,2}[.)]\s*)?([^\n:]{2,30}):/gm)].map((m) => m[1].trim().toLowerCase());
/** A bracketed placeholder the model made up ("(issue)", "[farm name]"): no digit, and a word the source does not have. */
export function madeUpPlaceholder(src: string, out: string): boolean {
    const lower = src.toLowerCase();
    return [...out.matchAll(/[([]([^)\]]{1,30})[)\]]/g)].some((m) => !/\d/.test(m[1]) && !src.includes(m[0]) && m[1].split(/\s+/).some((w) => w && !lower.includes(w.toLowerCase())));
}

/**
 * True when `out` keeps exactly the numbers of `src` (every number of `out` is one of `src`, written with the same value,
 * and every number of `src` is still in `out`; list numbering "1." is not counted), every name of `src` (see namesIn)
 * and every line label ("January:") of `src`, and adds no bracketed placeholder ("(issue)").
 */
export function keepsFacts(src: string, out: string): boolean {
    if (madeUpPlaceholder(src, out)) return false;
    const lowerOut = out.toLowerCase();
    if (!labelsIn(src).every((l) => lowerOut.includes(l))) return false;
    src = stripListNumbers(src);
    out = stripListNumbers(out);
    const a = numberSet(src);
    const b = numberSet(out);
    if ([...b].some((v) => !a.has(v)) || [...a].some((v) => !b.has(v))) return false;
    return namesIn(src).every((n) => out.includes(n));
}

// ---------- prepare / finish ----------

export type BeautifyPrepared = { slide: BeautifySlide; byId: Map<string, BeautifyElement>; user: string; redactor: Redactor; textCap: number };

const tooLarge = () => new TRPCError({ code: "BAD_REQUEST", message: "AI_TOO_LARGE" });

/**
 * Masks phone numbers in the element texts, checks the budget (AI_TOO_LARGE before a use is taken), builds the prompt.
 * Texts go in up to 600 characters; a slide over the budget is tried again with 300. `textCap` (returned to the app with
 * the actions) says which: the app only lets the model rewrite texts it read in full.
 */
export function prepareBeautify(slide: BeautifySlide, user: (s: unknown) => string): BeautifyPrepared {
    for (const cap of [BEAUTIFY_CAPS.text, BEAUTIFY_CAPS.textFallback]) {
        const redactor = createRedactor();
        const cut: BeautifySlide = { ...slide, elements: slide.elements.map((e) => (e.text !== undefined ? { ...e, text: e.text.slice(0, cap) } : e)) };
        const compact = {
            type: cut.type,
            ...(cut.layout && { layout: cut.layout }),
            variants: cut.variants,
            size: [cut.width ?? 1280, cut.height ?? 720],
            elements: cut.elements.map((e) => {
                const { id, kind, x, y, w, h, ...rest } = e;
                return {
                    id, kind, rect: [x, y, w, h],
                    ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== false)),
                    ...(e.text !== undefined && { text: redactor.text(e.text) }),
                };
            }),
        };
        if (JSON.stringify(compact).length > BEAUTIFY_BUDGET.promptChars) continue;
        return { slide: cut, byId: new Map(cut.elements.map((e) => [e.id, e])), user: user(compact), redactor, textCap: cap };
    }
    throw tooLarge();
}

const clean = (s: string, n: number) => s.normalize("NFC").replace(/\s+/g, " ").trim().slice(0, n).trim();
const stripMarker = (s: string) => s.replace(/^\s*(?:[•\-*–]|\d+[.)])\s+/, "");

/** Valid actions only (see the module comment), at most one per (type, element), one layout, at most 6. */
export function finishBeautify(out: { actions: unknown[] }, p: BeautifyPrepared): { actions: BeautifyAction[]; textCap: number } {
    const actions: BeautifyAction[] = [];
    const seen = new Set<string>();
    const rewritten = new Set<string>(); // shorten and bullets are exclusive on one element
    const textEl = (elementId: string) => {
        const e = p.byId.get(elementId);
        return e && e.kind === "text" && !e.locked && e.role !== "logo" && (e.text ?? "").trim() ? e : undefined;
    };
    for (const raw of out.actions) {
        if (actions.length >= BEAUTIFY_CAPS.actions) break;
        const r = beautifyActionSchema.safeParse(raw);
        if (!r.success) continue;
        const a = r.data;
        const key = a.type === "layout" ? "layout" : `${a.type}:${a.elementId}`;
        if (seen.has(key)) continue;
        let ok: BeautifyAction | undefined;
        switch (a.type) {
            case "layout":
                if (p.slide.variants.includes(a.variant) && a.variant !== p.slide.layout) ok = { type: "layout", variant: a.variant };
                break;
            case "emphasize": {
                const e = textEl(a.elementId);
                if (!e) break;
                const text = e.text!.toLowerCase();
                const words = [...new Set(a.words.map((w) => clean(p.redactor.restore(w), BEAUTIFY_CAPS.wordChars)))]
                    .filter((w) => w && text.includes(w.toLowerCase()))
                    .slice(0, BEAUTIFY_CAPS.words);
                if (words.length) ok = { type: "emphasize", elementId: e.id, words };
                break;
            }
            case "shorten": {
                const e = textEl(a.elementId);
                if (!e || rewritten.has(e.id)) break;
                const text = p.redactor.restore(a.text).trim().slice(0, p.textCap);
                if (text && text.length < e.text!.trim().length && keepsFacts(e.text!, text)) {
                    ok = { type: "shorten", elementId: e.id, text };
                    rewritten.add(e.id);
                }
                break;
            }
            case "bullets": {
                const e = textEl(a.elementId);
                if (!e || rewritten.has(e.id)) break;
                const items = a.items.map((i) => clean(stripMarker(p.redactor.restore(i)), BEAUTIFY_CAPS.bulletChars)).filter(Boolean).slice(0, BEAUTIFY_CAPS.bullets);
                if (items.length >= 2 && keepsFacts(e.text!, items.join("\n"))) {
                    ok = { type: "bullets", elementId: e.id, items };
                    rewritten.add(e.id);
                }
                break;
            }
            case "chartType": {
                const e = p.byId.get(a.elementId);
                const t = a.chartType.trim().toLowerCase();
                if (e?.kind === "chart" && !e.locked && (BEAUTIFY_CHART_TYPES as readonly string[]).includes(t) && t !== e.chartType)
                    ok = { type: "chartType", elementId: e.id, chartType: t as "bar" | "line" };
                break;
            }
            case "icon": {
                const e = textEl(a.elementId);
                if (e) ok = { type: "icon", elementId: e.id, icon: normalizeIcon(a.icon) };
                break;
            }
            case "card": {
                const e = textEl(a.elementId);
                if (e) ok = { type: "card", elementId: e.id };
                break;
            }
        }
        if (ok) {
            seen.add(key);
            actions.push(ok);
        }
    }
    // Emphasized words must also be in the element's new text when it is shortened or made into bullets.
    const newText = new Map<string, string>();
    for (const a of actions) {
        if (a.type === "shorten") newText.set(a.elementId, a.text.toLowerCase());
        if (a.type === "bullets") newText.set(a.elementId, a.items.join("\n").toLowerCase());
    }
    return {
        textCap: p.textCap,
        actions: actions.flatMap((a): BeautifyAction[] => {
            if (a.type !== "emphasize" || !newText.has(a.elementId)) return [a];
            const words = a.words.filter((w) => newText.get(a.elementId)!.includes(w.toLowerCase()));
            return words.length ? [{ ...a, words }] : [];
        }),
    };
}

export const BEAUTIFY_ICON_LIST = INFOGRAPHIC_ICONS.join(", ");
