import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { cleanJsonText } from "./groq-json";

/**
 * Cloudflare Workers AI vision models, in order. Picked by the spike (Dec 2026, free plan, 6 test images):
 * - qwen3.8-27b (thinking off): exact on printed and skewed-photo tables and on printed Bangla, best on a blurred
 *   Bangla photo; ~80-210 neurons and 5-12 s a photo.
 * - llama-4-scout: fallback. Exact on straight printed tables, weaker on skewed photos (rows shifted, digits doubled)
 *   and Bangla digits on photos (৪ read as 8); ~35-90 neurons.
 * Not used: mistral-small-3.1 (shifts rows on photos, misreads Bangla), llama-3.2-11b-vision (broken JSON),
 * gemma-3-12b (not allowed on the account), llava-1.5 (deprecated).
 */
export const VISION_MODELS = ["@cf/qwen/qwen3.8-27b", "@cf/meta/llama-4-scout-17b-16e-instruct"];

// Per-model request extras: qwen3 reasons by default (2-5x the neurons and latency, no gain on reading a table).
const extrasFor = (model: string) => (model.startsWith("@cf/qwen/") ? { chat_template_kwargs: { enable_thinking: false } } : {});
// Models asked for merged cells. llama-4-scout, asked for them, dropped the header and shifted rows (14 of 105 cells
// right on a register with merged farmer names, 86 with the rows-only prompt): it gets the rows-only prompt and
// mergeRepeats rebuilds the farmer-name merges.
const asksMerges = (model: string) => model.startsWith("@cf/qwen/");

/**
 * rows / cols / cellChars: the most the result carries (longer output is cut, not refused).
 * imageChars: base64 length cap (~1.1 MB of JPEG). The app sends <= 1600 px JPEG at quality 0.7, usually 100-400 KB.
 */
export const VISION_CAPS = { rows: 60, cols: 12, cellChars: 200, imageChars: 1_500_000, merges: 200 };

export type VisionHint = { headers?: string[] };
/** The procedure's hint input: 1-12 headers of 1-60 chars (an empty header would ask for a nameless column). */
export const visionHintSchema = z.object({ headers: z.array(z.string().trim().min(1).max(60)).min(1).max(12).optional() });

/**
 * Cloudflare's shared daily free allocation is used up: error code 4006 (or 3036, its older name) or HTTP 429.
 * 429 with code 3040 is "capacity temporarily exceeded" on one model: the next model is tried instead.
 * Shared by vision (here) and flux. Throws TOO_MANY_REQUESTS AI_SHARED_LIMIT (the user's use is refunded by withUse).
 */
export function isCloudflareDailyLimit(status: number, code: number): boolean {
    return code === 4006 || code === 3036 || (status === 429 && code !== 3040);
}
export const sharedLimit = () => new TRPCError({ code: "TOO_MANY_REQUESTS", message: "AI_SHARED_LIMIT" });

// 4xx statuses that are about the account, the model or the request rate, not the image.
/**
 * qwen takes 15-44 s on a 12-21 row register (Dec 2026), so it gets up to 40 s; the fallback gets what is left of a
 * 52 s deadline (the route's maxDuration is 60 s; the rest is for the quota queries), and is skipped under 8 s.
 */
export const VISION_TIMING = { deadlineMs: 52_000, primaryMs: 40_000, minFallbackMs: 8_000 };

const NOT_THE_IMAGE = new Set([401, 403, 404, 408, 429]);
export type VisionOpts = {
    accountId: string;
    token: string;
    fetch?: typeof fetch;
    /** All models together (default VISION_TIMING.deadlineMs). */
    deadlineMs?: number;
    /** The first model's request (default VISION_TIMING.primaryMs), cut to what is left of the deadline. */
    timeoutMs?: number;
    /** A fallback model is only tried with at least this much of the deadline left (default VISION_TIMING.minFallbackMs). */
    minFallbackMs?: number;
    lang?: "en" | "bn";
    mime?: string;
};

const bad = (message: "AI_TOO_LARGE" | "AI_BAD_IMAGE") => new TRPCError({ code: "BAD_REQUEST", message });

/** Strips a data-URI prefix, checks size, base64 and image type (JPEG, PNG, WebP). Throws BAD_REQUEST AI_TOO_LARGE / AI_BAD_IMAGE. */
export function checkVisionImage(input: string): { base64: string; mime: string } {
    const base64 = input.replace(/^data:[^;,]*;base64,/, "").replace(/\s+/g, "");
    if (base64.length > VISION_CAPS.imageChars) throw bad("AI_TOO_LARGE");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw bad("AI_BAD_IMAGE");
    const mime = base64.startsWith("/9j/") ? "image/jpeg" : base64.startsWith("iVBORw0KGgo") ? "image/png" : base64.startsWith("UklGR") ? "image/webp" : null;
    if (!mime) throw bad("AI_BAD_IMAGE");
    return { base64, mime };
}

export function visionPrompt(hint?: VisionHint, lang?: "en" | "bn", merges = true): string {
    const parts = merges ? [
        'Transcribe the table in this photo exactly as it is drawn. Reply with only a JSON object {"rows": string[][], "merges": {"r": number, "c": number, "rowSpan": number, "colSpan": number}[]}.',
        "rows: one array per printed row, top to bottom, in the same order; one string per cell, left to right. Every row has the same number of cells.",
        "Merged cells: when one cell spans several rows or columns (for example one farmer name written once beside several cycle rows), put its text only in its top-left cell, put \"\" in every other cell it covers, and add {\"r\": row index, \"c\": column index, \"rowSpan\": rows covered, \"colSpan\": columns covered} to merges (0-based, the first row is 0). Do NOT repeat a merged cell's text in the rows or columns it covers.",
    ] : [
        'Read the table in this photo. Reply with only a JSON object {"rows": string[][]}: one array per table row, top to bottom; one string per cell, left to right.',
    ];
    parts.push(
        "Copy every cell exactly as written: keep the original language and script, digits, decimals, commas and units. Empty cell = \"\". Do not translate, summarize, calculate or add rows.",
        lang === "bn" ? "The table is probably in Bangla (বাংলা); copy Bangla text and Bangla digits as they are." : "",
    );
    if (hint?.headers?.length) {
        parts.push(
            `Put the data into these columns, in this order: ${JSON.stringify(hint.headers)}. The first row must be exactly these headers.`,
            `Every row has exactly ${hint.headers.length} cells: match each column of the photo to the header with the same meaning, use "" for a header the photo does not have, leave out photo columns that match no header.${merges ? " Merge indexes refer to these columns." : ""}`,
        );
    } else {
        parts.push(merges ? "The first row is the table's header row (a header written on two lines is one cell)." : "The first row is the table's header row.");
    }
    parts.push(merges ? 'No merged cells: "merges": []. If there is no table, reply {"rows": [], "merges": []}. No other text.' : 'If there is no table, reply {"rows": []}. No other text.');
    return parts.filter(Boolean).join(" ");
}

const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]).transform((v) => (v === null ? "" : String(v)));
const replySchema = z.object({ rows: z.array(z.array(cell)), merges: z.array(z.unknown()).optional().catch([]) });

const clip = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim().slice(0, VISION_CAPS.cellChars).trim();
const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** Trims and cuts cells, drops empty rows, applies the caps, pads ragged rows; with headers: exactly those columns, headers first. */
export function normalizeRows(raw: string[][], headers?: string[]): string[][] {
    let rows = raw.map((r) => r.slice(0, VISION_CAPS.cols).map(clip)).filter((r) => r.some((c) => c !== ""));
    if (headers?.length) {
        const h = headers.slice(0, VISION_CAPS.cols);
        const isHeader = rows[0] && h.every((x, i) => norm(rows[0][i] ?? "") === norm(x));
        rows = [h, ...(isHeader ? rows.slice(1) : rows)].slice(0, VISION_CAPS.rows);
        return rows.map((r) => h.map((_, i) => r[i] ?? ""));
    }
    rows = rows.slice(0, VISION_CAPS.rows);
    const width = Math.max(0, ...rows.map((r) => r.length));
    return rows.map((r) => [...r, ...Array(width - r.length).fill("")]);
}

/** A merged cell: its text is in rows[r][c]; the other cells it covers are "". 0-based in rows (the header row is 0). */
export type TableMerge = { r: number; c: number; rowSpan: number; colSpan: number };
export type VisionTable = { rows: string[][]; merges: TableMerge[] };

const int = z.union([z.number(), z.string().trim().regex(/^\d+$/)]).transform(Number).pipe(z.number().int().min(0).max(10_000));
const mergeSchema = z.object({ r: int, c: int, rowSpan: int.optional().default(1), colSpan: int.optional().default(1) });

/** Parses the model's merges one by one (a bad item is dropped, not the reply); trivial (1x1) merges dropped. */
function parseMerges(raw: unknown[] | undefined): TableMerge[] {
    const out: TableMerge[] = [];
    for (const m of raw ?? []) {
        const p = mergeSchema.safeParse(m);
        if (p.success && p.data.rowSpan >= 1 && p.data.colSpan >= 1 && p.data.rowSpan * p.data.colSpan > 1) out.push(p.data);
    }
    return out;
}

/**
 * Keeps the merges that fit in the table (anchor and span in bounds, spans >= 1, at least 2 cells), in order,
 * dropping any that overlaps one already kept; at most VISION_CAPS.merges. Cells a merge covers (all but its
 * top-left) are set to "". minRow: merges may not touch rows above it (1 when the header row is fixed).
 * Returns new rows (the input is not changed).
 */
export function applyMerges(rows: string[][], merges: TableMerge[], minRow = 0): VisionTable {
    const width = rows[0]?.length ?? 0;
    const taken = rows.map((r) => r.map(() => false));
    const out = rows.map((r) => [...r]);
    const kept: TableMerge[] = [];
    for (const m of merges) {
        if (kept.length >= VISION_CAPS.merges) break;
        const ok = [m.r, m.c, m.rowSpan, m.colSpan].every(Number.isInteger) && m.rowSpan >= 1 && m.colSpan >= 1 && m.rowSpan * m.colSpan > 1
            && m.r >= minRow && m.c >= 0 && m.r + m.rowSpan <= rows.length && m.c + m.colSpan <= width;
        if (!ok) continue;
        let free = true;
        for (let r = m.r; free && r < m.r + m.rowSpan; r++) for (let c = m.c; c < m.c + m.colSpan; c++) if (taken[r][c]) { free = false; break; }
        if (!free) continue;
        for (let r = m.r; r < m.r + m.rowSpan; r++) for (let c = m.c; c < m.c + m.colSpan; c++) {
            taken[r][c] = true;
            if (r !== m.r || c !== m.c) out[r][c] = "";
        }
        kept.push({ r: m.r, c: m.c, rowSpan: m.rowSpan, colSpan: m.colSpan });
    }
    return { rows: out, merges: kept };
}

const IDENTITY_HEADER = /name|farmer|farm|খামার|নাম/i;
const SUMMARY = /^\s*(total|grand\s*total|sub\s*total|sum|মোট|সর্বমোট|সাব\s*টোটাল)\s*:?\s*$/i;
const NUMBER_LIKE = /^[\s\d০-৯.,:/%+\-()৳$]*$/;

/**
 * Safety net for models that repeat a merged cell's text or leave its rows blank without reporting the merge: in the
 * first 1-2 identity columns (header mentions name/farmer/farm/খামার/নাম; column 0 when neither header does), a
 * non-empty text followed in consecutive data rows by the same text or by empty cells becomes one vertical merge
 * (repeats blanked, an existing merge of that column extended). An empty cell does not continue the name in a
 * total/summary row (a cell reads total, sub total, sum, মোট...) or a row whose numeric columns are all empty. Numeric-looking columns
 * (most cells digits, dates, amounts) are left alone: equal numbers in a row are usually separate cells.
 * A run in the second identity column stops where the first one's group changes. Row 0 (the header) is never merged.
 */
export function mergeRepeats(table: VisionTable): VisionTable {
    const { rows } = table;
    if (rows.length < 3) return table;
    const width = rows[0].length;
    const byHeader = [0, 1].filter((c) => c < width && IDENTITY_HEADER.test(rows[0][c] ?? ""));
    const cols = (byHeader.length ? byHeader : [0]).filter((c) => {
        const vals = rows.slice(1).map((r) => r[c]).filter((v) => v !== "");
        return vals.length > 0 && vals.filter((v) => NUMBER_LIKE.test(v)).length * 2 < vals.length;
    });
    if (!cols.length) return table;
    // numeric columns: most non-empty data cells digits, dates or amounts
    const numericCols = rows[0].map((_, c) => c).filter((c) => {
        const vals = rows.slice(1).map((r) => r[c]).filter((v) => v !== "");
        return vals.length > 0 && vals.filter((v) => NUMBER_LIKE.test(v)).length * 2 >= vals.length;
    });
    // a blank-name row may join the name above unless it is a total/summary row or carries no numbers at all
    const canContinue = rows.map((row, r) => r > 0 && !row.some((v) => SUMMARY.test(v))
        && (!numericCols.length || numericCols.some((c) => row[c] !== "")));
    let merges = [...table.merges];
    const out = rows.map((r) => [...r]);
    // group id per row of the previous identity column (runs in the next one do not cross it)
    let groups: number[] = rows.map(() => 0);
    for (const c of cols) {
        // effective text: a cell covered by a vertical merge of this column reads as its anchor
        const owner = rows.map(() => -1 as number); // index in merges of the 1-column merge covering (r, c)
        const blocked = rows.map(() => false); // covered by a wider merge: not touched
        merges.forEach((m, i) => {
            if (c < m.c || c >= m.c + m.colSpan) return;
            for (let r = m.r; r < m.r + m.rowSpan; r++) {
                if (m.colSpan === 1) owner[r] = i; else blocked[r] = true;
            }
        });
        const text = (r: number) => (owner[r] >= 0 ? out[merges[owner[r]].r][c] : out[r][c]);
        const add: TableMerge[] = [];
        const drop = new Set<number>();
        let start = 1;
        for (let r = 2; r <= rows.length; r++) {
            // the same text again, or an empty cell under it (a model that left a merged cell's rows blank)
            const same = r < rows.length && !blocked[r] && !blocked[start] && groups[r] === groups[start]
                && text(start) !== "" && (text(r) === text(start) || (text(r) === "" && owner[r] < 0 && canContinue[r]));
            if (same) continue;
            const end = r - 1;
            if (end > start && text(start) !== "") {
                const inRun = new Set<number>();
                for (let k = start; k <= end; k++) if (owner[k] >= 0) inRun.add(owner[k]);
                // an existing merge reaching outside the run is kept as it is
                const outside = [...inRun].some((i) => merges[i].r < start || merges[i].r + merges[i].rowSpan - 1 > end);
                if (!outside) {
                    const t = text(start);
                    for (let k = start; k <= end; k++) out[k][c] = k === start ? t : "";
                    add.push({ r: start, c, rowSpan: end - start + 1, colSpan: 1 });
                    inRun.forEach((i) => drop.add(i));
                }
            }
            start = r;
        }
        merges = [...merges.filter((_, i) => !drop.has(i)), ...add].sort((a, b) => a.r - b.r || a.c - b.c);
        // groups for the next column: a new group where this column's effective text starts anew
        const next: number[] = rows.map(() => 0);
        let g = 0;
        const anchorOf = (r: number) => merges.find((m) => m.c <= c && c < m.c + m.colSpan && m.r <= r && r < m.r + m.rowSpan);
        for (let r = 1; r < rows.length; r++) {
            const a = anchorOf(r);
            if (!(a && a.r < r) || groups[r] !== groups[r - 1]) g++;
            next[r] = g;
        }
        groups = next;
    }
    return { rows: out, merges: merges.slice(0, VISION_CAPS.merges) };
}

/**
 * normalizeRows plus merges: merges are checked against the model's own table first (out of bounds: dropped),
 * then follow the rows (dropped empty rows, a header row put in front, the row/column caps: spans cut to fit;
 * a merge whose top-left cell is gone is dropped). With headers, merge columns are the header columns (a merge
 * starting past them is dropped) and the header row is never merged. A row a model wrote short (leaving out the
 * cells a merge covers) gets "" put in at the covered columns before padding. Then the safety net (mergeRepeats).
 */
export function normalizeTable(raw: string[][], rawMerges: TableMerge[], headers?: string[]): VisionTable {
    const rawWidth = Math.max(0, ...raw.map((r) => r.length));
    let merges = rawMerges.filter((m) => m.r + m.rowSpan <= raw.length && m.c + m.colSpan <= rawWidth);
    // ragged rows: put "" at the columns covered by a merge from another row
    const fixed = raw.map((row, ri) => {
        if (row.length >= rawWidth) return row;
        const covered = new Set<number>();
        for (const m of merges) if (ri > m.r && ri < m.r + m.rowSpan) for (let c = m.c; c < m.c + m.colSpan; c++) covered.add(c);
        if (!covered.size || row.length + covered.size !== rawWidth) return row;
        const out: string[] = [];
        let k = 0;
        for (let c = 0; c < rawWidth; c++) out.push(covered.has(c) ? "" : row[k++] ?? "");
        return out;
    });
    const clipped = fixed.map((r) => r.slice(0, VISION_CAPS.cols).map(clip));
    const keptIdx = clipped.map((r, i) => (r.some((c) => c !== "") ? i : -1)).filter((i) => i >= 0);
    let offset = 0; // new index = position in keptIdx + offset
    let startAt = 0; // first position of keptIdx that is used
    let rows: string[][];
    let width: number;
    if (headers?.length) {
        const h = headers.slice(0, VISION_CAPS.cols);
        const first = clipped[keptIdx[0]];
        const isHeader = !!first && h.every((x, i) => norm(first[i] ?? "") === norm(x));
        startAt = isHeader ? 1 : 0;
        offset = 1 - startAt;
        rows = [h, ...keptIdx.slice(startAt).map((i) => clipped[i])].slice(0, VISION_CAPS.rows).map((r) => h.map((_, i) => r[i] ?? ""));
        width = h.length;
    } else {
        rows = keptIdx.map((i) => clipped[i]).slice(0, VISION_CAPS.rows);
        width = Math.max(0, ...rows.map((r) => r.length));
        rows = rows.map((r) => [...r, ...Array(width - r.length).fill("")]);
    }
    const newIndex = new Map<number, number>();
    keptIdx.forEach((orig, pos) => { if (pos >= startAt) newIndex.set(orig, pos + offset); });
    merges = merges.flatMap((m) => {
        const top = newIndex.get(m.r);
        if (top === undefined || top >= rows.length || m.c >= width) return [];
        let bottom = top;
        for (let r = m.r + 1; r < m.r + m.rowSpan; r++) { const n = newIndex.get(r); if (n !== undefined && n < rows.length) bottom = n; }
        const mm = { r: top, c: m.c, rowSpan: bottom - top + 1, colSpan: Math.min(m.colSpan, width - m.c) };
        return mm.rowSpan * mm.colSpan > 1 ? [mm] : [];
    });
    return mergeRepeats(applyMerges(rows, merges, headers?.length ? 1 : 0));
}

/** Workers AI chat models answer in result.response (a string, or already-parsed JSON) or OpenAI-style choices. */
function replyOf(j: any): unknown {
    const r = j?.result;
    const v = r?.response ?? r?.choices?.[0]?.message?.content;
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") return v;
    try { return JSON.parse(cleanJsonText(v)); } catch { return undefined; }
}

/**
 * Reads a table from a photo with Cloudflare Workers AI vision models: { rows, merges } (see normalizeTable).
 * Provider error, network error, timeout or unusable output: next model (no retry on the same model: each call costs neurons).
 * Cloudflare's daily allocation used up (see isCloudflareDailyLimit): TOO_MANY_REQUESTS AI_SHARED_LIMIT at once.
 * Every model refusing the image (a 4xx other than 401/403/404/408/429): BAD_REQUEST AI_BAD_IMAGE (refunded).
 * All models failing otherwise throws Error("AI_INVALID") when a model answered with unusable output, else Error("AI_BUSY").
 * Never logs the image, the reply or cell text (register photos carry farmers' phone numbers): only model, status and error code.
 */
export async function callVisionTable(imageBase64: string, hint: VisionHint | undefined, opts: VisionOpts): Promise<VisionTable> {
    const f = opts.fetch ?? fetch;
    const deadline = Date.now() + Math.min(opts.deadlineMs ?? VISION_TIMING.deadlineMs, VISION_TIMING.deadlineMs);
    const body = (model: string) => ({
        messages: [{
            role: "user",
            content: [
                { type: "text", text: visionPrompt(hint, opts.lang, asksMerges(model)) },
                { type: "image_url", image_url: { url: `data:${opts.mime ?? "image/jpeg"};base64,${imageBase64}` } },
            ],
        }],
        max_tokens: 4096,
        temperature: 0,
        ...extrasFor(model),
    });
    let invalid = false;
    let refused = 0;
    const failures: string[] = [];
    for (const [i, model] of VISION_MODELS.entries()) {
        const left = deadline - Date.now();
        if (left <= 0 || (i > 0 && left < (opts.minFallbackMs ?? VISION_TIMING.minFallbackMs))) { failures.push("deadline"); break; }
        let res: any;
        let j: any;
        try {
            res = await f(`https://api.cloudflare.com/client/v4/accounts/${opts.accountId}/ai/run/${model}`, {
                method: "POST",
                headers: { Authorization: `Bearer ${opts.token}`, "Content-Type": "application/json" },
                body: JSON.stringify(body(model)),
                signal: AbortSignal.timeout(i === 0 ? Math.min(opts.timeoutMs ?? VISION_TIMING.primaryMs, left) : left),
            });
            j = await res.json().catch(() => null);
        } catch (e) {
            failures.push(`${model}: ${(e as any)?.name === "TimeoutError" ? "timeout" : "network"}`);
            continue;
        }
        if (!res.ok || j?.success === false) {
            const code = Number(j?.errors?.[0]?.code) || 0;
            failures.push(`${model}: HTTP ${res.status} code ${code || "-"}`);
            if (isCloudflareDailyLimit(res.status, code)) {
                console.warn("[ai] vision: Cloudflare daily allocation used up:", failures.join("; "));
                throw sharedLimit();
            }
            if (res.status >= 400 && res.status < 500 && !NOT_THE_IMAGE.has(res.status)) refused++;
            continue;
        }
        invalid = true; // the model answered: neurons were spent
        const parsed = replySchema.safeParse(replyOf(j));
        if (parsed.success) return normalizeTable(parsed.data.rows, parseMerges(parsed.data.merges), hint?.headers);
        failures.push(`${model}: unusable output`);
    }
    console.warn("[ai] vision failed:", failures.join("; "));
    if (!invalid && refused === VISION_MODELS.length) throw bad("AI_BAD_IMAGE");
    throw new Error(invalid ? "AI_INVALID" : "AI_BUSY");
}
