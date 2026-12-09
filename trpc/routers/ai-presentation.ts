import { member } from "@/db/schema";
import { callGroqJSON, type Msg } from "@/lib/ai/groq-json";
import { generateFluxImage } from "@/lib/ai/flux";
import { keepGroundedBullets, slideNumbers } from "@/lib/ai/number-check";
import { draftUser, imagePrompt, insightsUser, rewriteUser, systemPrompt, type Lang } from "@/lib/ai/presentation-prompts";
import { refundUse, takeUse, usage, type AiKind } from "@/lib/ai/quota";
import { redactRows, redactText } from "@/lib/ai/redact";
import { TRPCError } from "@trpc/server";
import { and, eq } from "drizzle-orm";
import Groq from "groq-sdk";
import { z } from "zod";
import { createTRPCRouter, proProcedure } from "../init";

const TEXT_LIMIT = Number(process.env.AI_TEXT_DAILY ?? 20);
const IMAGE_LIMIT = Number(process.env.AI_IMAGE_DAILY ?? 5);
const limitOf = (kind: AiKind) => (kind === "text" ? TEXT_LIMIT : IMAGE_LIMIT);

type Ctx = { db: any; user: { id: string } };

/** Takes a daily use, runs `fn`, refunds the use if `fn` fails. Errors: AI_LIMIT (429) or AI_BUSY (503). */
async function withUse<T>(ctx: Ctx, kind: AiKind, fn: () => Promise<T>): Promise<T> {
    if (!(await takeUse(ctx.db, ctx.user.id, kind, limitOf(kind)))) {
        throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "AI_LIMIT" });
    }
    try {
        return await fn();
    } catch (e) {
        await refundUse(ctx.db, ctx.user.id, kind).catch((err) => console.warn("[ai] refund failed:", err?.message ?? err));
        if (!(e instanceof Error && e.message === "AI_BUSY")) console.warn("[ai] presentation call failed:", (e as any)?.message ?? e);
        throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "AI_BUSY" });
    }
}

/** The officer's organization name (active membership first). Never hardcoded. */
async function orgNameOf(ctx: Ctx): Promise<string> {
    const active = await ctx.db.query.member.findFirst({
        where: and(eq(member.userId, ctx.user.id), eq(member.status, "ACTIVE")),
        with: { organization: true },
    });
    const membership = active ?? (await ctx.db.query.member.findFirst({ where: eq(member.userId, ctx.user.id), with: { organization: true } }));
    return membership?.organization?.name ?? "";
}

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

// ---------- helpers ----------

const maskCells = (rows: string[][] | undefined) => rows?.map((r) => r.map(redactText));

// ---------- router ----------

export const aiPresentationRouter = createTRPCRouter({
    quota: proProcedure.query(async ({ ctx }) => {
        const used = await usage(ctx.db, ctx.user.id);
        return {
            text: { used: used.text, limit: TEXT_LIMIT },
            image: { used: used.image, limit: IMAGE_LIMIT },
        };
    }),

    insights: proProcedure
        .input(z.object({ lang, slides: z.array(insightSlide).min(1).max(20) }))
        .mutation(({ ctx, input }) =>
            withUse(ctx, "text", async () => {
                const slides = input.slides.map((s) => ({ ...s, title: redactText(s.title), rows: s.rows ? redactRows(s.rows) : undefined }));
                const out = await callGroqJSON(groq(), await messages(ctx, input.lang, insightsUser(slides)), insightsOut, { maxTokens: 6000 });
                const byId = new Map(slides.map((s) => [s.slideId, s]));
                return {
                    slides: out.slides
                        .filter((s) => byId.has(s.slideId))
                        .map((s) => ({
                            slideId: s.slideId,
                            bullets: keepGroundedBullets(s.bullets, { numbers: slideNumbers(byId.get(s.slideId)!) })
                                .slice(0, 3)
                                .map((b) => ({ text: b.text.trim(), numbers: b.numbers ?? [] })),
                        })),
                };
            }),
        ),

    draft: proProcedure
        .input(z.object({
            lang,
            facts: z.record(z.string(), z.any()).refine((f) => JSON.stringify(f).length <= 8000, "facts too large"),
            slides: z.array(draftSlide).min(1).max(6),
        }))
        .mutation(({ ctx, input }) =>
            withUse(ctx, "text", async () => {
                const facts = JSON.parse(redactText(JSON.stringify(input.facts)));
                const slides = input.slides.map((s) => ({ ...s, text: s.text === undefined ? undefined : redactText(s.text), rows: maskCells(s.rows) }));
                const out = await callGroqJSON(groq(), await messages(ctx, input.lang, draftUser(facts, slides)), draftOut, { maxTokens: 6000 });
                const ids = new Set(slides.map((s) => s.slideId));
                return { slides: out.slides.filter((s) => ids.has(s.slideId)) };
            }),
        ),

    rewrite: proProcedure
        .input(z.object({
            lang,
            mode: z.enum(["shorter", "professional", "grammar", "translate", "custom"]),
            instruction: z.string().max(200).optional(),
            text: z.string().max(3000).optional(),
            rows: z.array(z.array(z.string().max(200)).max(12)).max(31).optional(),
        }).refine((i) => i.text !== undefined || i.rows !== undefined, "text or rows required"))
        .mutation(({ ctx, input }) =>
            withUse(ctx, "text", async () => {
                const payload = { text: input.text === undefined ? undefined : redactText(input.text), rows: maskCells(input.rows) };
                const out = await callGroqJSON(groq(), await messages(ctx, input.lang, rewriteUser(input.mode, input.instruction, payload)), rewriteOut, { maxTokens: 3000 });
                return { text: input.text === undefined ? undefined : out.text, rows: input.rows === undefined ? undefined : out.rows };
            }),
        ),

    generateImage: proProcedure
        .input(z.object({
            prompt: z.string().trim().min(3).max(300),
            style: z.enum(["photo", "illustration", "icon"]),
            shape: z.enum(["slide", "card"]),
        }))
        .mutation(({ ctx, input }) =>
            withUse(ctx, "image", async () => {
                const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
                const token = process.env.CLOUDFLARE_AI_TOKEN;
                if (!accountId || !token) throw new Error("Cloudflare AI is not configured");
                const jpegBase64 = await generateFluxImage(imagePrompt(redactText(input.prompt), input.style, input.shape), { accountId, token });
                return { jpegBase64 };
            }),
        ),
});
