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
 *
 * List slides (the app sends `list`: the slide's 3-8 list items, numbering stripped): the model also returns a
 * `redesign` the app turns into an infographic (numbered icon cards, steps, timeline): per item an icon, a short heading
 * from the item's own words and the item with obvious typos / spacing fixed. Each field is checked (see finishRedesign);
 * a field that fails is sent back empty and the app uses its own (the item's first words, the item as written).
 *
 * Paragraph slides (the app sends `sentences`: the paragraph's sentences that could be a key point): the model also
 * returns `keySentence`, the ONE most important sentence copied verbatim. It is sent back only when it is one of the
 * sentences (spacing, capitals and the final stop aside; see finishKeySentence), as the app's own copy; the app shows it
 * as a large quote and checks it again.
 */

export const BEAUTIFY_CAPS = { elements: 40, variants: 12, text: 600, textFallback: 300, actions: 6, words: 3, wordChars: 40, bullets: 8, bulletChars: 160, listItems: 8, listItemChars: 300, heading: 40, sentences: 12, sentenceChars: 240 };
/** The layouts the app can build a list slide in (lib/presentation/beautify-redesign.ts). */
export const REDESIGN_LAYOUTS = ["grid", "cards", "list", "steps", "timeline"] as const;
export type RedesignLayout = (typeof REDESIGN_LAYOUTS)[number];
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
    /** A list slide's items (the app found them; numbering stripped). Asks for a `redesign`. */
    list: z.array(z.string().max(2000).transform((s) => s.slice(0, BEAUTIFY_CAPS.listItemChars))).max(BEAUTIFY_CAPS.listItems).optional(),
    /** A paragraph slide's sentences (the ones that could be its key point). Asks for a `keySentence`. */
    sentences: z.array(z.string().max(2000).transform((s) => s.slice(0, BEAUTIFY_CAPS.sentenceChars))).max(BEAUTIFY_CAPS.sentences).optional(),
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

export type RedesignItem = { icon: InfographicIcon; heading: string; text: string };
export type Redesign = { layout?: RedesignLayout; items: RedesignItem[] };

/** The model's reply: any list; each item is checked on its own. `redesign` only for a slide sent with `list`. */
export const beautifyOutSchema = z.object({ actions: z.array(z.unknown()).default([]), redesign: z.unknown().optional(), keySentence: z.unknown().optional() });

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
export function keepsFacts(src: string, out: string, opts: { anyCase?: boolean } = {}): boolean {
    if (madeUpPlaceholder(src, out)) return false;
    const lowerOut = out.toLowerCase();
    if (!labelsIn(src).every((l) => lowerOut.includes(l))) return false;
    src = stripListNumbers(src);
    out = stripListNumbers(out);
    const a = numberSet(src);
    const b = numberSet(out);
    if ([...b].some((v) => !a.has(v)) || [...a].some((v) => !b.has(v))) return false;
    // anyCase: a copy-edit may fix capitals ("Every Month Target" -> "every month target")
    return namesIn(src).every((n) => (opts.anyCase ? lowerOut.includes(n.toLowerCase()) : out.includes(n)));
}

const stems = (s: string) => (s.toLowerCase().match(/[\p{L}\p{M}]{3,}/gu) ?? []).map((w) => w.slice(0, 4));
/** A copy-edit, not a rewrite: about the same length, and at least half of the source's words (first 4 letters) kept. */
export function lightEdit(src: string, out: string): boolean {
    if (out.length > src.length * 1.25 + 10 || out.length < src.length * 0.6) return false;
    const a = stems(src), b = new Set(stems(out));
    return !a.length || a.filter((w) => b.has(w)).length >= a.length * 0.5;
}
/** A heading of 1-6 words from the item: no number the item does not have, no brackets, half of its words in the item. */
export function headingFrom(src: string, h: string): boolean {
    const words = h.split(/\s+/).filter(Boolean);
    if (!words.length || words.length > 6 || /[[\]()]/.test(h)) return false;
    const nums = numberSet(src);
    if ([...numberSet(h)].some((v) => !nums.has(v))) return false;
    const a = new Set(stems(src)), b = stems(h);
    return !b.length || b.filter((w) => a.has(w)).length >= b.length * 0.5;
}

// ---------- prepare / finish ----------

export type BeautifyPrepared = { slide: BeautifySlide; byId: Map<string, BeautifyElement>; user: string; redactor: Redactor; textCap: number; list?: string[]; sentences?: string[] };

const tooLarge = () => new TRPCError({ code: "BAD_REQUEST", message: "AI_TOO_LARGE" });

/**
 * Masks phone numbers in the element texts, checks the budget (AI_TOO_LARGE before a use is taken), builds the prompt.
 * Texts go in up to 600 characters; a slide over the budget is tried again with 300. `textCap` (returned to the app with
 * the actions) says which: the app only lets the model rewrite texts it read in full.
 */
export function prepareBeautify(slide: BeautifySlide, user: (s: unknown) => string): BeautifyPrepared {
    const tries: [number, boolean][] = [[BEAUTIFY_CAPS.text, true], [BEAUTIFY_CAPS.textFallback, true], [BEAUTIFY_CAPS.textFallback, false]];
    for (const [cap, withSentences] of tries) {
        if (!withSentences && !slide.sentences?.length) continue;
        const redactor = createRedactor();
        const base: BeautifySlide = withSentences ? slide : { ...slide, sentences: undefined };
        const cut: BeautifySlide = { ...base, elements: base.elements.map((e) => (e.text !== undefined ? { ...e, text: e.text.slice(0, cap) } : e)) };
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
            ...(cut.list?.length && { list: cut.list.map((t) => redactor.text(t)) }),
            ...(cut.sentences?.length && { sentences: cut.sentences.map((t) => redactor.text(t)) }),
        };
        if (JSON.stringify(compact).length > BEAUTIFY_BUDGET.promptChars) continue;
        return {
            slide: cut, byId: new Map(cut.elements.map((e) => [e.id, e])), user: user(compact), redactor, textCap: cap,
            ...(cut.list?.length && { list: cut.list }), ...(cut.sentences?.length && { sentences: cut.sentences }),
        };
    }
    throw tooLarge();
}

const clean = (s: string, n: number) => s.normalize("NFC").replace(/\s+/g, " ").trim().slice(0, n).trim();
const stripMarker = (s: string) => s.replace(/^\s*(?:[•\-*–]|\d+[.)])\s+/, "");

/**
 * The model's redesign of a list slide, checked item by item (same order as `p.list`): the icon mapped onto the list;
 * the heading kept when it comes from the item's words (headingFrom); the text kept when it keeps the item's numbers and
 * names (capitals may change) and is a light edit of it. A field that fails is "": the app uses its own. Undefined when
 * the slide was sent without a list or the model gave no items.
 */
export function finishRedesign(raw: unknown, p: BeautifyPrepared): Redesign | undefined {
    if (!p.list?.length) return undefined;
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const list = Array.isArray(r.items) ? r.items : [];
    if (!list.length) return undefined;
    const items = p.list.map((src, i): RedesignItem => {
        const a = (list[i] && typeof list[i] === "object" ? list[i] : {}) as Record<string, unknown>;
        const str = (v: unknown, n: number) => (typeof v === "string" ? clean(stripMarker(p.redactor.restore(v)), n) : "");
        const heading = str(a.heading, BEAUTIFY_CAPS.heading).replace(/[\s.,;:!?।]+$/, "");
        const text = str(a.text, BEAUTIFY_CAPS.listItemChars);
        return {
            icon: normalizeIcon(a.icon),
            heading: heading && headingFrom(src, heading) ? heading : "",
            text: text && keepsFacts(src, text, { anyCase: true }) && lightEdit(src, text) ? text : "",
        };
    });
    const layout = REDESIGN_LAYOUTS.find((l) => l === r.layout);
    return { ...(layout && { layout }), items };
}

const bareSentence = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim().replace(/^["“'‘]+|["”'’]+$/g, "").replace(/[.!?।]+$/, "").trim().toLowerCase();

/**
 * The model's key sentence of a paragraph slide: kept only when it is verbatim one of `p.sentences` (after restoring
 * masked phone numbers; spacing, capitals, quotes and the final stop aside), and then returned as the app's own copy of
 * that sentence. Undefined for a slide sent without sentences, or a sentence the model changed or made up.
 */
export function finishKeySentence(raw: unknown, p: BeautifyPrepared): string | undefined {
    if (!p.sentences?.length || typeof raw !== "string" || !raw.trim()) return undefined;
    const want = bareSentence(p.redactor.restore(raw));
    return want ? p.sentences.find((s) => bareSentence(s) === want) : undefined;
}

/** Valid actions only (see the module comment), at most one per (type, element), one layout, at most 6; a list slide's redesign; a paragraph slide's key sentence. */
export function finishBeautify(out: { actions: unknown[]; redesign?: unknown; keySentence?: unknown }, p: BeautifyPrepared): { actions: BeautifyAction[]; textCap: number; redesign?: Redesign; keySentence?: string } {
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
    // the redesign as the model sometimes sends it: one of the actions ({"type":"redesign",...})
    const asAction = out.actions.find((a) => !!a && typeof a === "object" && (a as { type?: unknown }).type === "redesign");
    const redesign = finishRedesign(out.redesign ?? asAction, p);
    // also as the model may send it: an action {"type":"keySentence","text"|"sentence"|"keySentence": ...}
    const keyAction = out.actions.find((a) => !!a && typeof a === "object" && /^key_?sentence$/i.test(String((a as { type?: unknown }).type))) as Record<string, unknown> | undefined;
    const keySentence = finishKeySentence(out.keySentence ?? keyAction?.keySentence ?? keyAction?.sentence ?? keyAction?.text, p);
    return {
        textCap: p.textCap,
        ...(redesign && { redesign }),
        ...(keySentence && { keySentence }),
        actions: actions.flatMap((a): BeautifyAction[] => {
            if (a.type !== "emphasize" || !newText.has(a.elementId)) return [a];
            const words = a.words.filter((w) => newText.get(a.elementId)!.includes(w.toLowerCase()));
            return words.length ? [{ ...a, words }] : [];
        }),
    };
}

export const BEAUTIFY_ICON_LIST = INFOGRAPHIC_ICONS.join(", ");
