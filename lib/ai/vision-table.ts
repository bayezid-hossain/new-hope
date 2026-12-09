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

/**
 * rows / cols / cellChars: the most the result carries (longer output is cut, not refused).
 * imageChars: base64 length cap (~1.1 MB of JPEG). The app sends <= 1600 px JPEG at quality 0.7, usually 100-400 KB.
 */
export const VISION_CAPS = { rows: 60, cols: 12, cellChars: 200, imageChars: 1_500_000 };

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
const NOT_THE_IMAGE = new Set([401, 403, 404, 408, 429]);
export type VisionOpts = {
    accountId: string;
    token: string;
    fetch?: typeof fetch;
    /** All models together (default 45 s, under the route's 60 s maxDuration). */
    deadlineMs?: number;
    /** Per request (default 30 s), cut to what is left of the deadline. */
    timeoutMs?: number;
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

export function visionPrompt(hint?: VisionHint, lang?: "en" | "bn"): string {
    const parts = [
        'Read the table in this photo. Reply with only a JSON object {"rows": string[][]}: one array per table row, top to bottom; one string per cell, left to right.',
        "Copy every cell exactly as written: keep the original language and script, digits, commas and units. Empty cell = \"\". Do not translate, summarize, calculate or add rows.",
        lang === "bn" ? "The table is probably in Bangla (বাংলা); copy Bangla text and Bangla digits as they are." : "",
    ];
    if (hint?.headers?.length) {
        parts.push(
            `Put the data into these columns, in this order: ${JSON.stringify(hint.headers)}. The first row must be exactly these headers.`,
            `Every row has exactly ${hint.headers.length} cells: match each column of the photo to the header with the same meaning, use "" for a header the photo does not have, leave out photo columns that match no header.`,
        );
    } else {
        parts.push("The first row is the table's header row.");
    }
    parts.push('If there is no table, reply {"rows": []}. No other text.');
    return parts.filter(Boolean).join(" ");
}

const cell = z.union([z.string(), z.number(), z.boolean(), z.null()]).transform((v) => (v === null ? "" : String(v)));
const replySchema = z.object({ rows: z.array(z.array(cell)) });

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

/** Workers AI chat models answer in result.response (a string, or already-parsed JSON) or OpenAI-style choices. */
function replyOf(j: any): unknown {
    const r = j?.result;
    const v = r?.response ?? r?.choices?.[0]?.message?.content;
    if (v === undefined || v === null) return undefined;
    if (typeof v !== "string") return v;
    try { return JSON.parse(cleanJsonText(v)); } catch { return undefined; }
}

/**
 * Reads a table from a photo with Cloudflare Workers AI vision models.
 * Provider error, network error, timeout or unusable output: next model (no retry on the same model: each call costs neurons).
 * Cloudflare's daily allocation used up (see isCloudflareDailyLimit): TOO_MANY_REQUESTS AI_SHARED_LIMIT at once.
 * Every model refusing the image (a 4xx other than 401/403/404/408/429): BAD_REQUEST AI_BAD_IMAGE (refunded).
 * All models failing otherwise throws Error("AI_INVALID") when a model answered with unusable output, else Error("AI_BUSY").
 * Never logs the image, the reply or cell text (register photos carry farmers' phone numbers): only model, status and error code.
 */
export async function callVisionTable(imageBase64: string, hint: VisionHint | undefined, opts: VisionOpts): Promise<{ rows: string[][] }> {
    const f = opts.fetch ?? fetch;
    const deadline = Date.now() + (opts.deadlineMs ?? 45000);
    const body = (model: string) => ({
        messages: [{
            role: "user",
            content: [
                { type: "text", text: visionPrompt(hint, opts.lang) },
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
    for (const model of VISION_MODELS) {
        const left = deadline - Date.now();
        if (left <= 0) { failures.push("deadline"); break; }
        let res: any;
        let j: any;
        try {
            res = await f(`https://api.cloudflare.com/client/v4/accounts/${opts.accountId}/ai/run/${model}`, {
                method: "POST",
                headers: { Authorization: `Bearer ${opts.token}`, "Content-Type": "application/json" },
                body: JSON.stringify(body(model)),
                signal: AbortSignal.timeout(Math.min(opts.timeoutMs ?? 30000, left)),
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
        if (parsed.success) return { rows: normalizeRows(parsed.data.rows, hint?.headers) };
        failures.push(`${model}: unusable output`);
    }
    console.warn("[ai] vision failed:", failures.join("; "));
    if (!invalid && refused === VISION_MODELS.length) throw bad("AI_BAD_IMAGE");
    throw new Error(invalid ? "AI_INVALID" : "AI_BUSY");
}
