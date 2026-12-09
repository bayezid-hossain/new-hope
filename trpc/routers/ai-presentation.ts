import { member } from "@/db/schema";
import { callGroqJSON, type Msg } from "@/lib/ai/groq-json";
import { generateFluxImage } from "@/lib/ai/flux";
import { callVisionTable, checkVisionImage } from "@/lib/ai/vision-table";
import { imagePrompt, systemPrompt, type Lang } from "@/lib/ai/presentation-prompts";
import { AI_BUDGET, finishDraft, finishInsights, finishRewrite, prepareDraft, prepareInsights, prepareRewrite } from "@/lib/ai/presentation-requests";
import { dhakaDay, usage, withUse as withQuota, type UseKind } from "@/lib/ai/quota";
import { createRedactor } from "@/lib/ai/redact";
import { and, eq } from "drizzle-orm";
import Groq from "groq-sdk";
import { z } from "zod";
import { createTRPCRouter, proProcedure } from "../init";

const TEXT_LIMIT = Number(process.env.AI_TEXT_DAILY ?? 20);
const IMAGE_LIMIT = Number(process.env.AI_IMAGE_DAILY ?? 5);
const VISION_LIMIT = Number(process.env.AI_VISION_DAILY ?? 10);
const LIMITS: Record<UseKind, number> = { text: TEXT_LIMIT, image: IMAGE_LIMIT, vision: VISION_LIMIT };

type Ctx = { db: any; user: { id: string } };

/** Takes an attempt and a daily use, runs `fn`; see withUse in lib/ai/quota. Errors: AI_LIMIT (429) or AI_BUSY (503). */
const withUse = <T>(ctx: Ctx, kind: UseKind, fn: () => Promise<T>) => withQuota(ctx.db, ctx.user.id, kind, LIMITS[kind], fn);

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
            imageBase64: z.string().min(16).max(4_000_000), // the real cap (1.5 MB of base64) is AI_TOO_LARGE below
            lang,
            hint: z.object({ headers: z.array(z.string().trim().max(60)).min(1).max(12).optional() }).optional(),
        }))
        .mutation(({ ctx, input }) => {
            const img = checkVisionImage(input.imageBase64);
            return withUse(ctx, "vision", () => callVisionTable(img.base64, input.hint, { ...cloudflare(), lang: input.lang, mime: img.mime }));
        }),
});
