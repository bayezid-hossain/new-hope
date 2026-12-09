import assert from "node:assert/strict";
import { z } from "zod";
import { callGroqJSON } from "../lib/ai/groq-json";
import { generateFluxImage } from "../lib/ai/flux";
import { dhakaDay, takeUse } from "../lib/ai/quota";
import { redactRows } from "../lib/ai/redact";
import { keepGroundedBullets } from "../lib/ai/number-check";
import { systemPrompt, imagePrompt } from "../lib/ai/presentation-prompts";

(async () => {
    // groq-json: falls back to the next model on error, retries once on invalid JSON
    const calls: string[] = [];
    const fake = (replies: Record<string, (string | Error)[]>) => ({
        chat: { completions: { create: async ({ model }: any) => {
            calls.push(model);
            const r = replies[model].shift()!;
            if (r instanceof Error) throw r;
            return { choices: [{ message: { content: r } }], usage: { total_tokens: 10 } };
        } } },
    });
    const schema = z.object({ ok: z.boolean() });
    const out = await callGroqJSON(fake({ "openai/gpt-oss-120b": [new Error("429")], "qwen/qwen3.8-27b": ["not json", '{"ok":true}'] }) as any, [], schema);
    assert.deepEqual(out, { ok: true });
    assert.deepEqual(calls, ["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "qwen/qwen3.8-27b"]);
    await assert.rejects(callGroqJSON(fake({ "openai/gpt-oss-120b": [new Error("x")], "qwen/qwen3.8-27b": [new Error("x")], "openai/gpt-oss-20b": [new Error("x")] }) as any, [], schema), /AI_BUSY/);

    // flux: posts to the right URL with the token, returns base64
    let seen: any = null;
    const img = await generateFluxImage("a farm", { accountId: "acc", token: "tok", fetch: (async (url: string, init: any) => { seen = { url, init }; return { ok: true, json: async () => ({ success: true, result: { image: "QUJD" } }) }; }) as any });
    assert.equal(img, "QUJD");
    assert.equal(seen.url, "https://api.cloudflare.com/client/v4/accounts/acc/ai/run/@cf/black-forest-labs/flux-1-schnell");
    assert.equal(seen.init.headers.Authorization, "Bearer tok");
    assert.equal(JSON.parse(seen.init.body).steps, 4);

    // quota day is the Asia/Dhaka date
    assert.equal(dhakaDay(new Date("2026-12-08T19:30:00Z")), "2026-12-09");
    assert.equal(dhakaDay(new Date("2026-12-08T17:59:00Z")), "2026-12-08");

    // redact: phone columns removed, long digit runs masked
    assert.deepEqual(redactRows([["Name", "Mobile", "Qty"], ["Karim", "01712345678", "4000"], ["Note 8801712385996", "x", "1"]]),
        [["Name", "Qty"], ["Karim", "4000"], ["Note [number]", "1"]]);

    // number check: a bullet with a number not in the input is dropped
    const kept = keepGroundedBullets([{ text: "DOC 49,540 vs 40000 target (124%)", numbers: ["49540", "40000", "124%"] }, { text: "FCR 1.21", numbers: ["1.21"] }],
        { numbers: ["49540", "40000", "124", "1.46"] });
    assert.equal(kept.length, 1);

    // takeUse reads the neon QueryResult ({ rows }) and plain arrays; a 0 limit never takes a use
    assert.equal(await takeUse({ execute: async () => ({ rows: [{ count: 1 }] }) }, "u", "text", 20), true);
    assert.equal(await takeUse({ execute: async () => ({ rows: [] }) }, "u", "text", 20), false);
    assert.equal(await takeUse({ execute: async () => [] }, "u", "text", 20), false);
    assert.equal(await takeUse({ execute: async () => { throw new Error("no db call expected"); } }, "u", "text", 0), false);

    // groq-json: fenced JSON is accepted
    calls.length = 0;
    assert.deepEqual(await callGroqJSON(fake({ "openai/gpt-oss-120b": ["```json\n{\"ok\":false}\n```"] }) as any, [], schema), { ok: false });

    // number check: roundings and simple derivations kept, invented numbers dropped
    const k2 = keepGroundedBullets([
        { text: "Average FCR 1.46, mortality 3.2%", numbers: ["1.46", "3.2%"] },   // 1.4567 rounded, 3.2 given
        { text: "Sales up 25% from 40,000 to 50,000", numbers: [] },               // percent change
        { text: "Shortfall of 10,000 Pcs", numbers: ["10,000"] },                  // difference
        { text: "Mortality fell to 2.1%", numbers: ["2.1%"] },                      // invented
    ], { numbers: ["1.4567", "3.2", "40000", "50000"] });
    assert.deepEqual(k2.map((b) => b.text.slice(0, 5)), ["Avera", "Sales", "Short"]);

    // prompts: org name used, never hardcoded
    assert.match(systemPrompt("Acme Feeds", "en"), /Acme Feeds/);
    assert.doesNotMatch(systemPrompt("Acme Feeds", "en"), /New Hope/);
    assert.match(systemPrompt("Acme Feeds", "bn"), /Bangla|বাংলা/);
    assert.match(imagePrompt("broiler shed", "photo", "card"), /no text/);
    console.log("ai presentation helpers: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
