import { member } from "@/db/schema";
import { callGroqJSON, type Msg } from "@/lib/ai/groq-json";
import { generateFluxImage } from "@/lib/ai/flux";
import { BEAUTIFY_BUDGET, BEAUTIFY_ICON_LIST, beautifyOutSchema, beautifySlideSchema, finishBeautify, prepareBeautify } from "@/lib/ai/beautify";
import { callVisionTable, checkVisionImage, visionHintSchema } from "@/lib/ai/vision-table";
import { INFOGRAPHIC_LAYOUTS, infographicSchemaFor } from "@/lib/ai/infographic";
import { beautifySystem, beautifyUser, imagePrompt, infographicSystem, systemPrompt, type Lang } from "@/lib/ai/presentation-prompts";
import {
    AI_BUDGET, VOICE_BUDGET, finishDraft, finishInfographic, finishInsights, finishRewrite, finishVoice, mediaBase64,
    prepareDraft, prepareInfographic, prepareInsights, prepareRewrite, prepareVoice, voiceOutSchema,
} from "@/lib/ai/presentation-requests";
import { dhakaDay, usage, withUse as withQuota, type UseKind } from "@/lib/ai/quota";
import { createRedactor } from "@/lib/ai/redact";
import { checkAudio, resolveLang, transcribeAudio } from "@/lib/ai/voice";
import { and, eq } from "drizzle-orm";
import Groq from "groq-sdk";
import { z } from "zod";
import { createTRPCRouter, proProcedure } from "../init";

const TEXT_LIMIT = Number(process.env.AI_TEXT_DAILY ?? 20);
const IMAGE_LIMIT = Number(process.env.AI_IMAGE_DAILY ?? 5);
const VISION_LIMIT = Number(process.env.AI_VISION_DAILY ?? 10);
const VOICE_LIMIT = Number(process.env.AI_VOICE_DAILY ?? 8);
const LIMITS: Record<UseKind, number> = { text: TEXT_LIMIT, image: IMAGE_LIMIT, vision: VISION_LIMIT, voice: VOICE_LIMIT };

/**
 * Account-wide daily caps (all users together) for the kinds that run on the one shared Cloudflare account, whose free
 * allocation (10,000 neurons a day) resets at 00:00 UTC: counted per UTC day in ai_global_usage. Reached: AI_SHARED_LIMIT.
 */
const GLOBAL_LIMITS: Partial<Record<UseKind, number>> = {
    vision: Number(process.env.AI_GLOBAL_VISION_DAILY ?? 40),
    image: Number(process.env.AI_GLOBAL_IMAGE_DAILY ?? 60),
};

type Ctx = { db: any; user: { id: string } };

/**
 * Takes an attempt, a daily use and (vision, image) a shared use, runs `fn`; see withUse in lib/ai/quota.
 * Errors: AI_LIMIT / AI_SHARED_LIMIT (429), BAD_REQUEST from the provider, or AI_BUSY (503).
 */
const withUse = <T>(ctx: Ctx, kind: UseKind, fn: () => Promise<T>) =>
    withQuota(ctx.db, ctx.user.id, kind, LIMITS[kind], fn, { globalLimit: GLOBAL_LIMITS[kind] });

const cloudflare = () => {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const token = process.env.CLOUDFLARE_AI_TOKEN;
    if (!accountId || !token) throw new Error("Cloudflare AI is not configured");
    return { accountId, token };
};

/** The officer's organization name, from an ACTIVE membership only (else none). Never hardcoded. */
async function orgNameOf(ctx: Ctx): Promise<string> {
    const active = await ctx.db.query.member.findFirst({
        where: and(eq(member.userId, ctx.user.id), eq(member.status, "ACTIVE")),
        with: { organization: true },
    });
    return active?.organization?.name ?? "";
}

/** Years a bullet may name: this Dhaka year and the one before (a December deck often compares with last year). */
const deckYears = () => {
    const y = Number(dhakaDay().slice(0, 4));
    return [y, y - 1];
};

const groq = () => new Groq({ apiKey: process.env.GROQ_API_KEY });
const messages = async (ctx: Ctx, lang: Lang, user: string): Promise<Msg[]> => [
    { role: "system", content: systemPrompt(await orgNameOf(ctx), lang) },
    { role: "user", content: user },
];

// ---------- inputs ----------

const lang = z.enum(["en", "bn"]);
const voiceLang = z.enum(["en", "bn", "auto"]);

const insightSlide = z.object({
    slideId: z.string().max(40),
    title: z.string().max(200),
    kind: z.enum(["chart", "table"]),
    categories: z.array(z.string().max(40)).max(40).optional(),
    series: z.array(z.object({ name: z.string().max(60), values: z.array(z.number().nullable()).max(40) })).max(8).optional(),
    rows: z.array(z.array(z.string().max(120)).max(12)).max(31).optional(),
});

const draftSlide = z.object({
    slideId: z.string().max(40),
    kind: z.enum(["targets", "workPlan", "problemsByMonth", "problemsSolution"]),
    text: z.string().max(3000).optional(),
    rows: z.array(z.array(z.string().max(300)).max(4)).max(30).optional(),
});

// ---------- model outputs ----------

const str = z.union([z.string(), z.number()]).transform(String);
const insightsOut = z.object({
    slides: z.array(z.object({
        slideId: str,
        bullets: z.array(z.object({ text: z.string(), numbers: z.array(str).optional() })),
    })),
});
const draftOut = z.object({
    slides: z.array(z.object({ slideId: str, text: z.string().optional(), rows: z.array(z.array(str)).optional() })),
});
const rewriteOut = z.object({ text: z.string().optional(), rows: z.array(z.array(str)).optional() });

// ---------- router ----------

export const aiPresentationRouter = createTRPCRouter({
    quota: proProcedure.query(async ({ ctx }) => {
        const used = await usage(ctx.db, ctx.user.id);
        return {
            text: { used: used.text, limit: TEXT_LIMIT },
            image: { used: used.image, limit: IMAGE_LIMIT },
            vision: { used: used.vision, limit: VISION_LIMIT },
            voice: { used: used.voice, limit: VOICE_LIMIT },
        };
    }),

    // Inputs are redacted and size-checked (AI_TOO_LARGE, no quota taken) before a use is taken.
    insights: proProcedure
        .input(z.object({ lang, slides: z.array(insightSlide).min(1).max(20) }))
        .mutation(({ ctx, input }) => {
            const p = prepareInsights(input.slides);
            return withUse(ctx, "text", async () => {
                const out = await callGroqJSON(groq(), await messages(ctx, input.lang, p.user), insightsOut, { maxTokens: AI_BUDGET.insights.maxTokens });
                return finishInsights(out, p, { years: deckYears() });
            });
        }),

    draft: proProcedure
        .input(z.object({
            lang,
            facts: z.record(z.string(), z.any()).refine((f) => JSON.stringify(f).length <= 8000, "facts too large"),
            slides: z.array(draftSlide).min(1).max(6),
        }))
        .mutation(({ ctx, input }) => {
            const p = prepareDraft(input.facts, input.slides);
            return withUse(ctx, "text", async () => {
                const out = await callGroqJSON(groq(), await messages(ctx, input.lang, p.user), draftOut, { maxTokens: AI_BUDGET.draft.maxTokens });
                return finishDraft(out, p);
            });
        }),

    rewrite: proProcedure
        .input(z.object({
            lang,
            mode: z.enum(["shorter", "professional", "grammar", "translate", "custom"]),
            instruction: z.string().max(200).optional(),
            text: z.string().max(3000).optional(),
            rows: z.array(z.array(z.string().max(200)).max(12)).max(31).optional(),
        }).refine((i) => i.text !== undefined || i.rows !== undefined, "text or rows required"))
        .mutation(({ ctx, input }) => {
            const p = prepareRewrite(input.mode, input.instruction, input.text, input.rows);
            return withUse(ctx, "text", async () => {
                const out = await callGroqJSON(groq(), await messages(ctx, input.lang, p.user), rewriteOut, { maxTokens: AI_BUDGET.rewrite.maxTokens });
                return finishRewrite(out, p);
            });
        }),

    generateImage: proProcedure
        .input(z.object({
            prompt: z.string().trim().min(3).max(300),
            style: z.enum(["photo", "illustration", "icon"]),
            shape: z.enum(["slide", "card"]),
        }))
        .mutation(({ ctx, input }) =>
            withUse(ctx, "image", async () => {
                const jpegBase64 = await generateFluxImage(imagePrompt(createRedactor().text(input.prompt), input.style, input.shape), cloudflare());
                return { jpegBase64 };
            }),
        ),

    // Table from a photo (e.g. a farm register). The image goes to Cloudflare as is: the officer's own data comes back
    // unmasked (phone numbers included) and nothing from the image or the reply is logged.
    // Size and type are checked (BAD_REQUEST AI_TOO_LARGE / AI_BAD_IMAGE) before a use is taken.
    tableFromPhoto: proProcedure
        .input(z.object({
            imageBase64: mediaBase64("AI_BAD_IMAGE"), // over 4 M chars: AI_TOO_LARGE; the real cap (1.5 M) is checked below
            lang,
            hint: visionHintSchema.optional(),
        }))
        .mutation(({ ctx, input }) => {
            const img = checkVisionImage(input.imageBase64);
            return withUse(ctx, "vision", () => callVisionTable(img.base64, input.hint, { ...cloudflare(), lang: input.lang, mime: img.mime }));
        }),

    // Voice to slide, step 1: a recording (<= 60 s) to text with Groq Whisper. Size, type and length are checked
    // (BAD_REQUEST AI_TOO_LARGE / AI_BAD_AUDIO) before a use is taken. Neither the audio nor the text is logged.
    transcribe: proProcedure
        .input(z.object({
            audioBase64: mediaBase64("AI_BAD_AUDIO"), // over 4 M chars: AI_TOO_LARGE; the real caps (3 M WAV, 1.2 M else) below
            mime: z.string().max(100), // a hint only: the container is read from the bytes
            lang: voiceLang,
            durationMs: z.number().int().min(0).max(3_600_000).optional(), // the recorder's length; checked as well
        }))
        .mutation(({ ctx, input }) => {
            const audio = checkAudio(input.audioBase64, input.durationMs);
            return withUse(ctx, "voice", () => transcribeAudio(groq(), audio, input.lang));
        }),

    // Voice to slide, step 2: the (edited) transcript to bullets, table rows or problem/solution pairs. A "text" use.
    // Phone numbers are masked as [P1]... and put back.
    voiceToContent: proProcedure
        .input(z.object({
            transcript: z.string().trim().min(1).max(4000),
            target: z.enum(["bullets", "rows", "pairs"]),
            headers: z.array(z.string().trim().min(1).max(60)).min(1).max(12).optional(),
            lang: voiceLang,
        }))
        .mutation(({ ctx, input }) => {
            const p = prepareVoice(input.target, input.transcript, input.target === "rows" ? input.headers : undefined);
            return withUse(ctx, "text", async () => {
                const l = resolveLang(input.lang, input.transcript);
                const out = await callGroqJSON(groq(), await messages(ctx, l, p.user), voiceOutSchema[input.target], { maxTokens: VOICE_BUDGET.maxTokens[input.target] });
                return finishVoice(out, p);
            });
        }),

    // An infographic slide (cycle, steps, timeline, comparison or table + cards) on a poultry topic. A "text" use.
    infographic: proProcedure
        .input(z.object({
            topic: z.string().trim().min(3).max(200),
            lang,
            context: z.string().trim().max(1500).optional(),
            layout: z.enum(INFOGRAPHIC_LAYOUTS).optional(), // the model picks when not given
        }))
        .mutation(({ ctx, input }) => {
            const p = prepareInfographic(input.topic, input.context || undefined, input.layout);
            return withUse(ctx, "text", async () => {
                const sys = infographicSystem(await orgNameOf(ctx), input.lang);
                const out = await callGroqJSON(groq(), [{ role: "system", content: sys }, { role: "user", content: p.user }], infographicSchemaFor(input.layout), { maxTokens: AI_BUDGET.infographic.maxTokens });
                return finishInfographic(out, p);
            });
        }),

    // Beautify one slide: a few design actions (layout, emphasize, shorten, bullets, chartType, icon, card) for the app to
    // apply, and for a list slide (input `list`) a `redesign` (per item: icon, short heading, lightly copy-edited text).
    // A "text" use. Invalid actions are dropped; shorten / bullets / redesign texts must keep the numbers and names.
    // Size is checked (AI_TOO_LARGE) before a use is taken; phone numbers are masked as [P1]... and put back.
    beautify: proProcedure
        .input(z.object({ lang, slide: beautifySlideSchema }))
        .mutation(({ ctx, input }) => {
            const p = prepareBeautify(input.slide, beautifyUser);
            return withUse(ctx, "text", async () => {
                const msgs: Msg[] = [{ role: "system", content: beautifySystem(input.lang, BEAUTIFY_ICON_LIST) }, { role: "user", content: p.user }];
                const out = await callGroqJSON(groq(), msgs, beautifyOutSchema, { maxTokens: BEAUTIFY_BUDGET.maxTokens });
                return finishBeautify(out, p);
            });
        }),
});
