import assert from "node:assert/strict";
import { z } from "zod";
import { callGroqJSON } from "../lib/ai/groq-json";
import { generateFluxImage } from "../lib/ai/flux";
import { VISION_CAPS, VISION_MODELS, VISION_TIMING, applyMerges, callVisionTable, checkVisionImage, mergeRepeats, normalizeTable, visionHintSchema } from "../lib/ai/vision-table";
import { dhakaDay, refundUse, takeGlobalUse, takeUse, utcDay, withUse } from "../lib/ai/quota";
import { PHONE_HEAD, createRedactor, dropPhoneColumns } from "../lib/ai/redact";
import { keepGroundedBullets, slideNumbers } from "../lib/ai/number-check";
import { systemPrompt, imagePrompt } from "../lib/ai/presentation-prompts";
import {
    AI_BUDGET, VOICE_BUDGET, finishDraft, finishInfographic, finishInsights, finishRewrite, finishVoice,
    mediaBase64, prepareDraft, prepareInfographic, prepareInsights, prepareRewrite, prepareVoice, voiceOutSchema,
} from "../lib/ai/presentation-requests";
import { VOICE_CAPS, WHISPER_MODELS, checkAudio, resolveLang, sniffAudio, transcribeAudio } from "../lib/ai/voice";
import { INFOGRAPHIC_ICONS, LAYOUT_SCHEMAS, clipText, infographicSchema, infographicSchemaFor, infographicUser, normalizeIcon } from "../lib/ai/infographic";
import { infographicSystem } from "../lib/ai/presentation-prompts";
import { beautifySystem, beautifyUser } from "../lib/ai/presentation-prompts";
import { BEAUTIFY_ICON_LIST, beautifyOutSchema, beautifySlideSchema, finishBeautify, finishKeySentence, finishRedesign, headingFrom, keepsFacts, lightEdit, namesIn, prepareBeautify } from "../lib/ai/beautify";
import Groq from "groq-sdk";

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

    // redact: phone columns removed, phone numbers masked with indexed placeholders
    {
        const r = createRedactor();
        assert.deepEqual(r.rows(dropPhoneColumns([["Name", "Mobile", "Qty"], ["Karim", "01712345678", "4000"], ["Note 8801712385996", "x", "1"]])),
            [["Name", "Qty"], ["Karim", "4000"], ["Note [P1]", "1"]]);
        assert.equal(r.restore("Call [P1]"), "Call 8801712385996");
    }

    // number check: a bullet with a number not in the input is dropped
    const kept = keepGroundedBullets([{ text: "DOC 49,540 vs 40000 target (124%)", numbers: ["49540", "40000", "124%"] }, { text: "FCR 1.21", numbers: ["1.21"] }],
        { numbers: ["49540", "40000", "124", "1.46"] });
    assert.equal(kept.length, 1);

    // takeUse reads the neon QueryResult ({ rows }) and plain arrays, returns the day it counted on; a 0 limit never takes a use
    assert.equal(await takeUse({ execute: async () => ({ rows: [{ count: 1 }] }) }, "u", "text", 20), dhakaDay());
    assert.equal(await takeUse({ execute: async () => ({ rows: [] }) }, "u", "text", 20), null);
    assert.equal(await takeUse({ execute: async () => [] }, "u", "text", 20), null);
    assert.equal(await takeUse({ execute: async () => { throw new Error("no db call expected"); } }, "u", "text", 0), null);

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
    // ---------- review fixes ----------

    // 1. draft facts: string leaves redacted, numbers untouched (long floats used to break JSON)
    {
        const p = prepareDraft({ price: 135.3333333333, fcr: [1.6666666666667], farmer: { name: "Karim", phone: "Call 01712345678 or 01712345678" }, note: "+880 1712-345678" },
            [{ slideId: "s1", kind: "workPlan", text: "Visit Karim (01812345678)", rows: [["Rahim", "017-1234-5678"]] }]);
        assert.match(p.user, /135\.3333333333/);
        assert.match(p.user, /1\.6666666666667/);
        assert.doesNotMatch(p.user, /01712345678|1712-345678|01812345678|1234-5678/);
        assert.match(p.user, /\[P1\]/);
        assert.match(p.user, /\[P#\]|\[P1\]-style|like \[P1\]/); // model told to keep the tokens
        const facts = JSON.parse(p.user.match(/Facts: (\{.*\})\. Slides:/)![1]);
        assert.equal(facts.price, 135.3333333333);
        assert.equal(facts.farmer.phone, "Call [P1] or [P1]"); // same number, same token
        const done = finishDraft({ slides: [{ slideId: "s1", text: "Call Karim on [P1], Rahim on [P4]", rows: [["Rahim", "[P4]"]] }, { slideId: "zz", text: "x" }] }, p);
        assert.deepEqual(done, { slides: [{ slideId: "s1", text: "Call Karim on 01712345678, Rahim on 017-1234-5678", rows: [["Rahim", "017-1234-5678"]] }] });
    }

    // 2. phone masking only hits Bangladesh phone shapes and long digit runs
    {
        const r = createRedactor();
        for (const keep of ["10000-20000", "Qty 1000 2000 3000", "Range 10000-20000", "2026-12-09", "37,300", "1712345678", "135.3333333333", "Acct 1234567890"]) {
            assert.equal(r.text(keep), keep, keep);
        }
        const masked = ["01712345678", "+8801712345678", "+880 1712-345678", "017-1234-5678", "0171 234 5678", "০১৭১২৩৪৫৬৭৮", "+৮৮০১৭১২৩৪৫৬৭৮", "8801712385996", "12/09/2026 01912345678", "Acct 123456789012"];
        for (const m of masked) {
            const out = r.text(m);
            assert.doesNotMatch(out.replace(/\[P\d+\]/g, ""), /\d{5}|[০-৯]{5}/, m);
            assert.match(out, /\[P\d+\]/, m);
            assert.equal(r.restore(out), m, "restore " + m);
        }
        const r2 = createRedactor();
        assert.equal(r2.text("A 01712345678, B 01812345678, A again 01712345678"), "A [P1], B [P2], A again [P1]");
        for (const h of ["Mobile", "Phone", "Phone Number", "Cell", "Cell No", "Contact No.", "Contact Number", "ফোন", "মোবাইল নম্বর", "Mobile No"]) assert.ok(PHONE_HEAD.test(h), h);
        for (const h of ["Excellent", "Cancelled", "Contact farming", "Farmer", "Cellar", "Survival %"]) assert.ok(!PHONE_HEAD.test(h), h);
        // rewrite restores tokens in text and rows
        const pr = prepareRewrite("shorter", undefined, "Call 01712345678 for 10000-20000 birds", [["Karim", "01812345678"]]);
        assert.doesNotMatch(pr.user, /01712345678|01812345678/);
        assert.match(pr.user, /10000-20000/);
        assert.deepEqual(finishRewrite({ text: "Call [P1] for 10000-20000 birds.", rows: [["Karim", "[P2]"]] }, pr), { text: "Call 01712345678 for 10000-20000 birds.", rows: [["Karim", "01812345678"]] });
        // insights drop phone columns
        const pi = prepareInsights([{ slideId: "t", title: "Farms", kind: "table", rows: [["Farmer", "Contact No.", "Excellent"], ["Karim", "01712345678", "5"]] }]);
        assert.deepEqual(pi.slides[0].rows, [["Farmer", "Excellent"], ["Karim", "5"]]);
    }

    // 3. token budget: completion caps and a prompt-size cap that rejects before any quota is taken
    {
        assert.deepEqual(AI_BUDGET, { insights: { maxTokens: 2500, promptChars: 12000 }, draft: { maxTokens: 2500, promptChars: 12000 }, rewrite: { maxTokens: 1500, promptChars: 6000 }, infographic: { maxTokens: 3000, promptChars: 3500 } });
        const big = Array.from({ length: 20 }, (_, i) => ({ slideId: "s" + i, title: "Production", kind: "table" as const, rows: Array.from({ length: 31 }, () => Array.from({ length: 12 }, () => "1234.5678")) }));
        assert.throws(() => prepareInsights(big), (e: any) => e?.code === "BAD_REQUEST" && e.message === "AI_TOO_LARGE");
        assert.throws(() => prepareDraft({ notes: "x".repeat(12500) }, [{ slideId: "s", kind: "targets" }]), (e: any) => e?.code === "BAD_REQUEST" && e.message === "AI_TOO_LARGE");
        assert.throws(() => prepareRewrite("shorter", undefined, undefined, Array.from({ length: 31 }, () => Array.from({ length: 12 }, () => "abcdefghijklmnopqrst"))), (e: any) => e?.message === "AI_TOO_LARGE");
        prepareRewrite("shorter", undefined, "short text", undefined); // fine
    }

    // 4. grounding
    {
        const years = [2026, 2025];
        const keep = (s: any, text: string) => keepGroundedBullets([{ text, numbers: [] }], { numbers: slideNumbers(s), years, count: Math.max(s.categories?.length ?? 0, (s.rows?.length ?? 1) - 1) }).length === 1;
        const tva = { title: "Monthly Target and Achievement", categories: ["Target", "Doc In"], series: [{ name: "DOC", values: [40000, 1200] }] };
        assert.ok(keep(tva, "Only 3% of the 40,000 Pcs target placed in Nov 2026"));
        assert.ok(keep(tva, "Placement must rise 33x to meet target"));
        assert.ok(keep(tva, "Shortfall of 38,800 Pcs this month"));
        assert.ok(!keep(tva, "Mortality reached 12%"));
        assert.ok(!keep(tva, "Revenue BDT 3.2 crore"));
        const prod = { title: "This Month Production Record", rows: [["Farmer", "DOC", "Survival %", "Avg Wt", "FCR", "Age"], ...Array.from({ length: 5 }, (_, i) => [`Farm ${i + 1}`, String(1000 + i * 100), "95.12", "1.912", "1.46", "32"])] };
        assert.ok(keep(prod, "Mortality 4.88% on average"));
        assert.ok(keep(prod, "Top 5 farms by DOC"));
        assert.ok(keep(prod, "FCR 1.46 and avg weight 1.91 kg"));
        assert.ok(!keep(prod, "FCR improved to 1.5"));
        assert.ok(!keep(prod, "Weight 2.5 kg"));
        assert.ok(!keep(prod, "Revenue BDT 3.2 crore"));
        assert.ok(keep({ ...prod, rows: [prod.rows[0], ...Array.from({ length: 15 }, () => prod.rows[1])] }, "Top 15 farms by DOC")); // 15 rows
        assert.ok(!keep(prod, "Top 15 farms by DOC")); // only 5 rows
        const doc = { title: "Month-wise DOC placement 2026", categories: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
            series: [{ name: "DOC", values: [40000, 40400, 40800, 41000, 40600, 40200, 40000, 40300, 40700, 40900, 40500, 40100] }] };
        assert.ok(!keep(doc, "Mortality rose to 7%"));
        assert.ok(keep(doc, "Placement peaked at 41,000 Pcs in Apr 2026"));
        assert.ok(keep(doc, "All 12 months at or above 40,000 Pcs"));
        // the model's "numbers" list may drop the % sign of a grounded text number
        assert.equal(keepGroundedBullets([{ text: "Only 3% of target", numbers: ["3"] }], { numbers: slideNumbers(tva), years }).length, 1);
    }

    // 5. refunds: provider errors refunded, invalid model output not; attempts capped at 3x the daily limit, never refunded
    {
        const log: string[] = [];
        const dump = (q: any) => q.queryChunks.map((c: any) => (c && typeof c === "object" && Array.isArray(c.value) ? c.value.join("") : JSON.stringify(c))).join("");
        const db = { execute: async (q: any) => { log.push(dump(q)); return { rows: [{ count: 1 }] }; } };
        await assert.rejects(withUse(db, "u", "text", 20, async () => { throw new Error("AI_BUSY"); }), (e: any) => e.message === "AI_BUSY" && e.code === "SERVICE_UNAVAILABLE");
        assert.equal(log.length, 3);
        assert.match(log[0], /"text_try"/); assert.match(log[0], /60/);
        assert.match(log[1], /"text"/);
        assert.match(log[2], /UPDATE ai_usage/); assert.match(log[2], /"text"/); assert.doesNotMatch(log[2], /_try/);
        log.length = 0;
        await assert.rejects(withUse(db, "u", "text", 20, async () => { throw new Error("AI_INVALID"); }), (e: any) => e.message === "AI_BUSY");
        assert.equal(log.length, 2); // no refund
        log.length = 0;
        assert.equal(await withUse(db, "u", "image", 5, async () => 7), 7);
        assert.match(log[0], /"image_try"/); assert.match(log[0], /15/);
        // attempts cap reached: AI_LIMIT, main use untouched
        const capped = { execute: async (q: any) => { log.push(dump(q)); return { rows: [] }; } };
        log.length = 0;
        await assert.rejects(withUse(capped, "u", "text", 20, async () => 1), (e: any) => e.message === "AI_LIMIT" && e.code === "TOO_MANY_REQUESTS");
        assert.equal(log.length, 1);
        // refundUse uses the day the use was taken on
        log.length = 0;
        await refundUse(db, "u", "text", "2026-12-08");
        assert.match(log[0], /"2026-12-08"/);
        // callGroqJSON: invalid output on every model -> AI_INVALID; only API errors -> AI_BUSY
        await assert.rejects(callGroqJSON(fake({ "openai/gpt-oss-120b": ["{}", "nope"], "qwen/qwen3.8-27b": [new Error("429")], "openai/gpt-oss-20b": ["{}", "{}"] }) as any, [], schema), /AI_INVALID/);
        await assert.rejects(callGroqJSON(fake({ "openai/gpt-oss-120b": [new Error("x")], "qwen/qwen3.8-27b": [new Error("x")], "openai/gpt-oss-20b": [new Error("x")] }) as any, [], schema), /AI_BUSY/);
    }

    // 6. overall deadline across models and attempts
    {
        const timeouts: number[] = [];
        let n = 0;
        const slow = { chat: { completions: { create: async (_: any, o: any) => { n++; timeouts.push(o.timeout); await new Promise((r) => setTimeout(r, 60)); throw new Error("timeout"); } } } };
        const t0 = Date.now();
        await assert.rejects(callGroqJSON(slow as any, [], schema, { deadlineMs: 100 }), /AI_BUSY/);
        assert.equal(n, 2);
        assert.ok(timeouts.every((t) => t <= 100), JSON.stringify(timeouts));
        assert.ok(Date.now() - t0 < 200);
    }

    // 7. insight bullets capped at 160 chars, placeholders restored
    {
        const pi = prepareInsights([{ slideId: "a", title: "Target 40000", kind: "chart", categories: ["Nov"], series: [{ name: "DOC", values: [1200] }] }]);
        const long = "Placed 1,200 Pcs against 40,000 " + "very ".repeat(60) + "end";
        const res = finishInsights({ slides: [{ slideId: "a", bullets: [{ text: long, numbers: ["1,200", "40,000"] }, { text: "Invented 999", numbers: [] }] }, { slideId: "b", bullets: [] }] }, pi, { years: [2026, 2025] });
        assert.equal(res.slides.length, 1);
        assert.equal(res.slides[0].bullets.length, 1);
        assert.ok(res.slides[0].bullets[0].text.length <= 160);
    }
    // 8. table from photo (Cloudflare vision)
    {
        const JPEG = "/9j/" + "A".repeat(200);
        type Reply = { status?: number; result?: any; throws?: boolean; delayMs?: number };
        const seen: { url: string; body: any }[] = [];
        const cf = (replies: Record<string, Reply[]>) => (async (url: string, init: any) => {
            const model = url.split("/ai/run/")[1];
            seen.push({ url, body: JSON.parse(init.body), ...{ auth: init.headers.Authorization } } as any);
            const r = replies[model]?.shift() ?? { status: 500 };
            if (r.delayMs) await new Promise((res, rej) => { const t = setTimeout(res, r.delayMs); init.signal?.addEventListener("abort", () => { clearTimeout(t); rej(new Error("aborted")); }); });
            if (r.throws) throw new Error("network");
            const status = r.status ?? 200;
            return { ok: status < 300, status, json: async () => ({ success: status < 300, result: r.result ?? {}, errors: status < 300 ? [] : [{ code: 3040, message: "Capacity" }] }) };
        }) as any;
        const [m1, m2] = VISION_MODELS;
        const o = (f: any, extra: any = {}) => ({ accountId: "acc", token: "tok", fetch: f, ...extra });

        // request shape: first model, bearer token, chat messages with the image as a data URI
        seen.length = 0;
        const fenced = "```json\n{\"rows\":[[\"Farm\",\"Qty\"],[\"Karim\",\"4,000\"]]}\n```";
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: fenced } }] }))), { rows: [["Farm", "Qty"], ["Karim", "4,000"]], merges: [] });
        assert.equal(seen[0].url, `https://api.cloudflare.com/client/v4/accounts/acc/ai/run/${m1}`);
        assert.equal((seen[0] as any).auth, "Bearer tok");
        const content = seen[0].body.messages.at(-1).content;
        assert.equal(content.find((c: any) => c.type === "image_url").image_url.url, "data:image/jpeg;base64," + JPEG);
        assert.match(content.find((c: any) => c.type === "text").text, /"rows"/);
        assert.equal(seen[0].body.temperature, 0);
        assert.deepEqual(VISION_MODELS, ["@cf/qwen/qwen3.8-27b", "@cf/meta/llama-4-scout-17b-16e-instruct"]);
        assert.deepEqual(seen[0].body.chat_template_kwargs, { enable_thinking: false }); // qwen: no reasoning
        seen.length = 0;
        await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ status: 500 }], [m2]: [{ result: { response: "{\"rows\":[[\"A\"]]}" } }] })));
        assert.equal(seen[1].body.chat_template_kwargs, undefined);
        // qwen is asked for merged cells; llama (worse when asked) gets the rows-only prompt
        const promptOf = (i: number) => seen[i].body.messages.at(-1).content.find((c: any) => c.type === "text").text;
        assert.match(promptOf(0), /merges/);
        assert.doesNotMatch(promptOf(1), /merges/);
        // Bangla kept as written, NFC-normalized (ড় may arrive as ড + nukta)
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: { rows: [["এলাকা"], ["ফুলবাড়িয়া"], ["৪,০০০"]] } } }] }))),
            { rows: [["এলাকা"], ["ফুলবাড়িয়া"], ["৪,০০০"]], merges: [] });

        // the reply may already be parsed JSON, or OpenAI-shaped; <think> blocks stripped
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: { rows: [["A"], ["1"]] } } }] }))), { rows: [["A"], ["1"]], merges: [] });
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { choices: [{ message: { content: "<think>hmm</think>{\"rows\":[[\"A\"]]}" } }] } }] }))), { rows: [["A"]], merges: [] });

        // normalized: numbers and nulls to strings, ragged rows padded, empty rows dropped, caps applied
        const messy = { rows: [["Name", "Qty", "Area"], ["Karim", 4000, null], [], ["", " ", ""], ["Rahim"], ["  Salma  ", "x".repeat(250), "c", "extra"]] };
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: messy } }] }))),
            { rows: [["Name", "Qty", "Area", ""], ["Karim", "4000", "", ""], ["Rahim", "", "", ""], ["Salma", "x".repeat(200), "c", "extra"]], merges: [] });
        const huge = { rows: Array.from({ length: 80 }, (_, i) => Array.from({ length: 15 }, (_, j) => `${i}.${j}`)) };
        const capped = await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: huge } }] })));
        assert.equal(capped.rows.length, VISION_CAPS.rows);
        assert.ok(capped.rows.every((r) => r.length === VISION_CAPS.cols));
        assert.deepEqual(VISION_CAPS, { rows: 60, cols: 12, cellChars: 200, imageChars: 1_500_000, merges: 200 });
        // no table: empty rows, not an error
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: "{\"rows\":[]}" } }] }))), { rows: [], merges: [] });

        // fallback: provider error, network error or unusable output on the first model -> second model
        for (const first of [{ status: 500 }, { throws: true }, { result: { response: "{\"rows\":[\"a,b\",\"c,d\"]}" } }, { result: { response: "sorry, no JSON" } }] as Reply[]) {
            seen.length = 0;
            assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [first], [m2]: [{ result: { response: "{\"rows\":[[\"ok\"]]}" } }] }))), { rows: [["ok"]], merges: [] });
            assert.deepEqual(seen.map((s) => s.url.split("/ai/run/")[1]), [m1, m2]);
        }
        await assert.rejects(callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ status: 403 }], [m2]: [{ throws: true }] }))), /AI_BUSY/);
        await assert.rejects(callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: "nope" } }], [m2]: [{ status: 500 }] }))), /AI_INVALID/);

        // overall deadline: a hung model is cut off, the fallback gets what is left
        {
            const t0 = Date.now();
            await assert.rejects(callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ delayMs: 5000 }], [m2]: [{ delayMs: 5000 }] }), { deadlineMs: 150 })), /AI_BUSY/);
            assert.ok(Date.now() - t0 < 1000, "deadline");
        }

        // timing: qwen gets up to 40 s, the fallback what is left of a 52 s deadline, and is skipped under 8 s
        {
            assert.deepEqual(VISION_TIMING, { deadlineMs: 52_000, primaryMs: 40_000, minFallbackMs: 8_000 });
            const realNow = Date.now, realTimeout = AbortSignal.timeout;
            let now = 1_000_000;
            const timeouts: number[] = [];
            const clocked = (m1Takes: number) => (async (url: string) => {
                const model = url.split("/ai/run/")[1];
                if (model === m1) { now += m1Takes; return { ok: false, status: 500, json: async () => ({ success: false, errors: [{ code: 3040 }] }) }; }
                return { ok: true, status: 200, json: async () => ({ success: true, result: { response: { rows: [["ok"]] } } }) };
            }) as any;
            Date.now = () => now;
            AbortSignal.timeout = ((ms: number) => { timeouts.push(ms); return realTimeout.call(AbortSignal, 60_000); }) as any;
            try {
                // qwen failed after 41 s: llama gets the 11 s left
                assert.deepEqual(await callVisionTable(JPEG, undefined, o(clocked(41_000))), { rows: [["ok"]], merges: [] });
                assert.deepEqual(timeouts, [40_000, 11_000]);
                // a longer deadline asked for is capped at 52 s
                timeouts.length = 0;
                await callVisionTable(JPEG, undefined, o(clocked(41_000), { deadlineMs: 90_000 }));
                assert.deepEqual(timeouts, [40_000, 11_000]);
                // under 8 s left: the fallback is skipped, AI_BUSY
                timeouts.length = 0;
                await assert.rejects(callVisionTable(JPEG, undefined, o(clocked(45_000))), /AI_BUSY/);
                assert.deepEqual(timeouts, [40_000]);
            } finally { Date.now = realNow; AbortSignal.timeout = realTimeout; }
            // real timers: a hung qwen is cut at its own timeout, and the fallback is not held to it
            seen.length = 0;
            const t0 = Date.now();
            assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ delayMs: 5000 }], [m2]: [{ delayMs: 300, result: { response: { rows: [["late"]] } } }] }), { deadlineMs: 700, timeoutMs: 200, minFallbackMs: 150 })),
                { rows: [["late"]], merges: [] });
            assert.ok(Date.now() - t0 < 1000);
            seen.length = 0;
            await assert.rejects(callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ delayMs: 5000 }], [m2]: [{ result: { response: { rows: [["x"]] } } }] }), { deadlineMs: 300, timeoutMs: 250, minFallbackMs: 150 })), /AI_BUSY/);
            assert.deepEqual(seen.map((x) => x.url.split("/ai/run/")[1]), [m1]);
        }

        // hint headers: the model is told the columns; the result has exactly those columns, headers first
        seen.length = 0;
        const headers = ["Farm Name", "Birds", "Generator"];
        const filled = await callVisionTable(JPEG, { headers }, o(cf({ [m1]: [{ result: { response: { rows: [["farm name", "birds", "generator"], ["Jelly", "6,000", "yes", "stray"], ["Akin", "1,400"]] } } }] })));
        assert.deepEqual(filled, { rows: [headers, ["Jelly", "6,000", "yes"], ["Akin", "1,400", ""]], merges: [] });
        assert.match(seen[0].body.messages.at(-1).content.find((c: any) => c.type === "text").text, /"Farm Name","Birds","Generator"/);
        // model left the header row out: headers are put in front, no data row lost
        assert.deepEqual(await callVisionTable(JPEG, { headers: ["A", "B"] }, o(cf({ [m1]: [{ result: { response: { rows: [["1", "2"]] } } }] }))), { rows: [["A", "B"], ["1", "2"]], merges: [] });

        // merged cells: the model's merges are kept, covered cells blanked, bad merges dropped
        {
            const reply = {
                rows: [["Farmer", "DOC", "Age", "Stock"], ["MAIMUNA", "1200", "1", "186.00"], ["x", "1200", "16", "y"], ["", "1480", "30", ""], ["RABBY", "1200", "4", "10.00"]],
                merges: [
                    { r: 1, c: 0, rowSpan: 3, colSpan: 1 }, { r: "1", c: 3, rowSpan: 3 }, // string numbers coerced, colSpan defaults to 1
                    { r: 2, c: 0, rowSpan: 2, colSpan: 2 }, // overlaps the first: dropped
                    { r: 4, c: 0, rowSpan: 2, colSpan: 1 }, // past the last row: dropped
                    { r: 0, c: 3, rowSpan: 1, colSpan: 2 }, // past the last column: dropped
                    { r: 4, c: 1 }, { r: 4, c: 2, rowSpan: 0, colSpan: 2 }, { r: -1, c: 0, rowSpan: 2 }, "junk", null, // 1x1, zero span, negative, junk
                ],
            };
            seen.length = 0;
            const got = await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: reply } }] })));
            assert.deepEqual(got, {
                rows: [["Farmer", "DOC", "Age", "Stock"], ["MAIMUNA", "1200", "1", "186.00"], ["", "1200", "16", ""], ["", "1480", "30", ""], ["RABBY", "1200", "4", "10.00"]],
                merges: [{ r: 1, c: 0, rowSpan: 3, colSpan: 1 }, { r: 1, c: 3, rowSpan: 3, colSpan: 1 }],
            });
            const prompt = seen[0].body.messages.at(-1).content.find((c: any) => c.type === "text").text;
            assert.match(prompt, /"merges"/); assert.match(prompt, /Do NOT repeat/);
            // merges missing or not an array: rows still used
            assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: { rows: [["A"], ["1"]], merges: "none" } } }] }))), { rows: [["A"], ["1"]], merges: [] });

            // applyMerges: overlap, bounds, cap, covered cells blanked, minRow, input untouched
            const grid = [["a", "b", "c"], ["d", "e", "f"], ["g", "h", "i"]];
            const am = applyMerges(grid, [{ r: 0, c: 0, rowSpan: 2, colSpan: 2 }, { r: 1, c: 1, rowSpan: 2, colSpan: 1 }, { r: 1, c: 2, rowSpan: 2, colSpan: 1 }, { r: 2, c: 0, rowSpan: 1, colSpan: 4 }]);
            assert.deepEqual(am, { rows: [["a", "", "c"], ["", "", "f"], ["g", "h", ""]], merges: [{ r: 0, c: 0, rowSpan: 2, colSpan: 2 }, { r: 1, c: 2, rowSpan: 2, colSpan: 1 }] });
            assert.equal(grid[0][1], "b");
            assert.deepEqual(applyMerges(grid, [{ r: 0, c: 0, rowSpan: 2, colSpan: 1 }], 1).merges, []);
            const tall = Array.from({ length: 60 }, () => Array(12).fill("v"));
            const many = Array.from({ length: 30 }, (_, i) => Array.from({ length: 12 }, (_, j) => ({ r: i * 2, c: j, rowSpan: 2, colSpan: 1 }))).flat();
            assert.equal(applyMerges(tall, many).merges.length, 200);

            // header hint: merges follow the header columns; ones past them or on the header row are dropped;
            // the model's header row present or not, the row index follows
            const hh = ["Farmer", "DOC"];
            assert.deepEqual(normalizeTable([["Farmer", "DOC", "Extra"], ["K", "1", "z"], ["", "2", ""]], [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }, { r: 1, c: 2, rowSpan: 2, colSpan: 1 }, { r: 0, c: 0, rowSpan: 1, colSpan: 2 }, { r: 1, c: 1, rowSpan: 1, colSpan: 2 }], hh),
                { rows: [hh, ["K", "1"], ["", "2"]], merges: [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }] }); // c 1 colSpan 2 cut to the 2 columns: 1x1, dropped
            assert.deepEqual(normalizeTable([["K", "1"], ["", "2"]], [{ r: 0, c: 0, rowSpan: 2, colSpan: 1 }], hh),
                { rows: [hh, ["K", "1"], ["", "2"]], merges: [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }] });
            // dropped empty rows: spans shrink; a short row (covered cells left out) gets "" at the covered column
            assert.deepEqual(normalizeTable([["Farmer", "DOC", "Age"], ["K", "1", "5"], ["", "", ""], ["2", "6"], ["L", "3", "7"]], [{ r: 1, c: 0, rowSpan: 3, colSpan: 1 }]),
                { rows: [["Farmer", "DOC", "Age"], ["K", "1", "5"], ["", "2", "6"], ["L", "3", "7"]], merges: [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }] });
            // row cap: a merge cut by the cap is shortened; one starting past it dropped
            const capRows = [["Name", "n"], ...Array.from({ length: 70 }, (_, i) => [`F${i}`, String(i)])];
            const capped2 = normalizeTable(capRows, [{ r: 58, c: 0, rowSpan: 5, colSpan: 1 }, { r: 65, c: 0, rowSpan: 2, colSpan: 1 }]);
            assert.deepEqual(capped2.merges, [{ r: 58, c: 0, rowSpan: 2, colSpan: 1 }]);

            // safety net: a repeated farmer name in consecutive rows becomes one merge; numeric columns untouched
            const repeated = { rows: [["Farmer", "DOC", "Stock", "Updated"], ["MAIMUNA", "1200", "186.00", "29/11/2026"], ["MAIMUNA", "1200", "186.00", "29/11/2026"], ["MAIMUNA", "1480", "186.00", "29/11/2026"], ["ADIB", "1000", "117.00", "30/11/2026"], ["RABBY", "1200", "10.00", "26/11/2026"], ["RABBY", "1500", "10.00", "26/11/2026"]] };
            assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: repeated } }] }))), {
                rows: [["Farmer", "DOC", "Stock", "Updated"], ["MAIMUNA", "1200", "186.00", "29/11/2026"], ["", "1200", "186.00", "29/11/2026"], ["", "1480", "186.00", "29/11/2026"], ["ADIB", "1000", "117.00", "30/11/2026"], ["RABBY", "1200", "10.00", "26/11/2026"], ["", "1500", "10.00", "26/11/2026"]],
                merges: [{ r: 1, c: 0, rowSpan: 3, colSpan: 1 }, { r: 5, c: 0, rowSpan: 2, colSpan: 1 }],
            });
            // an existing merge is extended over the repeats below it; a non-adjacent repeat is not merged
            assert.deepEqual(mergeRepeats({ rows: [["Farm", "n"], ["K", "1"], ["", "2"], ["K", "3"], ["L", "4"], ["K", "5"]], merges: [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }] }),
                { rows: [["Farm", "n"], ["K", "1"], ["", "2"], ["", "3"], ["L", "4"], ["K", "5"]], merges: [{ r: 1, c: 0, rowSpan: 3, colSpan: 1 }] });
            // blank cells under a name (the merge not reported) join it; a blank first data row does not start one
            assert.deepEqual(mergeRepeats({ rows: [["Farmer", "DOC", "Stock"], ["", "9", "1.00"], ["K", "1", "186.00"], ["", "2", ""], ["", "3", ""], ["L", "4", "5.00"]], merges: [] }),
                { rows: [["Farmer", "DOC", "Stock"], ["", "9", "1.00"], ["K", "1", "186.00"], ["", "2", ""], ["", "3", ""], ["L", "4", "5.00"]], merges: [{ r: 2, c: 0, rowSpan: 3, colSpan: 1 }] });
            // ...but not into a cell already in another merge
            assert.deepEqual(mergeRepeats({ rows: [["Farmer", "n"], ["K", "1"], ["L", "2"], ["", "3"]], merges: [{ r: 2, c: 0, rowSpan: 2, colSpan: 1 }] }).merges, [{ r: 2, c: 0, rowSpan: 2, colSpan: 1 }]);
            // no blank continuation into a total/summary row (any column), or a row whose numeric columns are all empty
            for (const word of ["Total", " grand total ", "Sub Total", "SUBTOTAL", "sum", "মোট", "সর্বমোট", "সাব টোটাল"]) {
                assert.deepEqual(mergeRepeats({ rows: [["Farmer", "Note", "DOC"], ["K", "", "1"], ["", "", "2"], ["", word, "3"]], merges: [] }).merges, [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }], word);
            }
            assert.deepEqual(mergeRepeats({ rows: [["Farmer", "Note", "DOC", "Age"], ["K", "a", "1", "5"], ["", "b", "2", ""], ["", "c", "", ""]], merges: [] }).merges, [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }]);
            // "Total" inside a longer cell is not a summary row; a repeated name still merges into a row with no numbers
            assert.deepEqual(mergeRepeats({ rows: [["Farmer", "Note", "DOC"], ["K", "", "1"], ["", "Total feed ok", "2"]], merges: [] }).merges, [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }]);
            assert.deepEqual(mergeRepeats({ rows: [["Farmer", "DOC"], ["K", "1"], ["K", ""]], merges: [] }).merges, [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }]);
            // identity column found by header (Bangla too), column 0 is a numeric serial: left alone
            assert.deepEqual(mergeRepeats({ rows: [["ক্রম", "খামারির নাম", "মুরগি"], ["১", "করিম", "৫০০"], ["১", "করিম", "৫০০"]], merges: [] }),
                { rows: [["ক্রম", "খামারির নাম", "মুরগি"], ["১", "করিম", "৫০০"], ["১", "", "৫০০"]], merges: [{ r: 1, c: 1, rowSpan: 2, colSpan: 1 }] });
            // no identity header: column 0 only, and not when it is numeric
            assert.deepEqual(mergeRepeats({ rows: [["Month", "Area"], ["Jan", "X"], ["Jan", "X"]], merges: [] }).merges, [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }]);
            assert.deepEqual(mergeRepeats({ rows: [["Qty", "Area"], ["10", "X"], ["10", "X"]], merges: [] }).merges, []);
            // second identity column: runs stay inside the first column's groups
            assert.deepEqual(mergeRepeats({ rows: [["Farmer", "Farm name", "n"], ["K", "Shed A", "1"], ["K", "Shed A", "2"], ["L", "Shed A", "3"]], merges: [] }),
                { rows: [["Farmer", "Farm name", "n"], ["K", "Shed A", "1"], ["", "", "2"], ["L", "Shed A", "3"]], merges: [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }, { r: 1, c: 1, rowSpan: 2, colSpan: 1 }] });
            // the header row is never merged into, and a header-only table is unchanged
            assert.deepEqual(mergeRepeats({ rows: [["Farmer"], ["Farmer"], ["Farmer"]], merges: [] }).merges, [{ r: 1, c: 0, rowSpan: 2, colSpan: 1 }]);
            assert.deepEqual(mergeRepeats({ rows: [["Farmer"]], merges: [] }), { rows: [["Farmer"]], merges: [] });
        }

        // nothing from the photo or the reply is logged (register photos carry farmers' phone numbers)
        {
            const logged: string[] = [];
            const orig = { warn: console.warn, log: console.log, error: console.error };
            console.warn = console.log = console.error = (...a: any[]) => { logged.push(a.map(String).join(" ")); };
            try {
                await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: "Karim 01712345678 not json" } }], [m2]: [{ result: { response: { rows: "01812345678" } } }] }))).catch(() => {});
            } finally { Object.assign(console, orig); }
            assert.ok(logged.length > 0);
            assert.ok(logged.every((l) => !/0171|0181|Karim|\/9j\//.test(l)), logged.join("\n"));
        }

        // image checks before any quota: size cap, data URI prefix, image type
        assert.deepEqual(checkVisionImage("data:image/png;base64,iVBORw0KGgo" + "A".repeat(50)), { base64: "iVBORw0KGgo" + "A".repeat(50), mime: "image/png" });
        assert.equal(checkVisionImage(JPEG).mime, "image/jpeg");
        assert.equal(checkVisionImage("UklGR" + "A".repeat(50)).mime, "image/webp");
        assert.throws(() => checkVisionImage("/9j/" + "A".repeat(1_500_001)), (e: any) => e?.code === "BAD_REQUEST" && e.message === "AI_TOO_LARGE");
        assert.throws(() => checkVisionImage("JVBERi0xLjQK" + "A".repeat(50)), (e: any) => e?.code === "BAD_REQUEST" && e.message === "AI_BAD_IMAGE"); // a PDF
        assert.throws(() => checkVisionImage("/9j/ not base64 !!"), (e: any) => e?.message === "AI_BAD_IMAGE");

        // quota kind "vision": attempts capped at 3x the daily limit
        const log: string[] = [];
        const dump = (q: any) => q.queryChunks.map((c: any) => (c && typeof c === "object" && Array.isArray(c.value) ? c.value.join("") : JSON.stringify(c))).join("");
        assert.equal(await withUse({ execute: async (q: any) => { log.push(dump(q)); return { rows: [{ count: 1 }] }; } }, "u", "vision", 10, async () => 1), 1);
        assert.match(log[0], /"vision_try"/); assert.match(log[0], /30/);
        assert.match(log[1], /"vision"/);
    }
    // 9. voice to slide
    {
        const b64 = (b: Uint8Array | number[]) => Buffer.from(Uint8Array.from(b as any)).toString("base64");
        const le32 = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, (n >>> 24) & 255];
        const be32 = (n: number) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
        const str = (t: string) => [...t].map((c) => c.charCodeAt(0));
        // 16 kHz mono 16-bit WAV of `ms` (byte rate 32,000)
        const wav = (ms: number) => {
            const n = Math.round((ms / 1000) * 32000);
            return [...str("RIFF"), ...le32(36 + n), ...str("WAVE"), ...str("fmt "), ...le32(16), 1, 0, 1, 0, ...le32(16000), ...le32(32000), 2, 0, 16, 0, ...str("data"), ...le32(n), ...new Array(n).fill(0)];
        };
        // M4A: ftyp + moov/mvhd (version 0, timescale 1000)
        const m4a = (ms: number) => [...be32(16), ...str("ftypM4A "), 0, 0, 0, 0, ...be32(8 + 108), ...str("moov"), ...be32(108), ...str("mvhd"), 0, 0, 0, 0, ...be32(0), ...be32(0), ...be32(1000), ...be32(ms), ...new Array(80).fill(0)];
        // MP3: ID3v2 tag + MPEG-1 layer III 128 kbps frames (16,000 bytes a second)
        const mp3 = (ms: number) => [...str("ID3"), 4, 0, 0, 0, 0, 0, 0, 0xff, 0xfb, 0x90, 0x00, ...new Array(Math.round(ms * 16) - 4).fill(0)];
        // WebM: EBML magic + Segment Info Duration (float64, ms)
        const webm = (ms: number | null) => {
            const d = Buffer.alloc(8); d.writeDoubleBE(ms ?? 0);
            return [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, ...(ms === null ? [] : [0x2a, 0xd7, 0xb1, 0x83, 0x0f, 0x42, 0x40, 0x44, 0x89, 0x88, ...d]), ...new Array(64).fill(0)];
        };

        // containers sniffed from bytes; length read from the file
        assert.deepEqual([checkAudio(b64(wav(2000))).format, checkAudio(b64(wav(2000))).durationMs], ["wav", 2000]);
        assert.deepEqual([checkAudio(b64(m4a(30000))).format, checkAudio(b64(m4a(30000))).durationMs, checkAudio(b64(m4a(30000))).mime], ["m4a", 30000, "audio/mp4"]);
        assert.equal(checkAudio(b64(mp3(1000))).format, "mp3");
        assert.ok(Math.abs(checkAudio(b64(mp3(1000))).durationMs! - 1000) < 5);
        assert.deepEqual([checkAudio(b64(webm(12345))).format, checkAudio(b64(webm(12345))).durationMs], ["webm", 12345]);
        assert.equal(checkAudio("data:audio/wav;base64," + b64(wav(100))).format, "wav");
        assert.equal(sniffAudio(Uint8Array.from([...str("OggS"), ...new Array(20).fill(0)])), "ogg");
        assert.equal(sniffAudio(Uint8Array.from([0xff, 0xf1, 0x50, 0x80, ...new Array(20).fill(0)])), null); // raw ADTS AAC: Groq refuses it
        // AI_TOO_LARGE / AI_BAD_AUDIO before any quota
        const tooLarge = (e: any) => e?.code === "BAD_REQUEST" && e.message === "AI_TOO_LARGE";
        const badAudio = (e: any) => e?.code === "BAD_REQUEST" && e.message === "AI_BAD_AUDIO";
        assert.equal(VOICE_CAPS.audioChars, 3_000_000);
        assert.throws(() => checkAudio("A".repeat(3_000_004)), tooLarge);
        assert.throws(() => checkAudio(b64(wav(70000))), tooLarge); // 70 s WAV (2.24 MB) is under the byte cap
        assert.throws(() => checkAudio(b64(m4a(90000))), tooLarge);
        assert.throws(() => checkAudio(b64(webm(65000))), tooLarge);
        assert.throws(() => checkAudio(b64(m4a(5000)), 75000), tooLarge); // the recorder's length counts too
        checkAudio(b64(m4a(60000)), 60500); // a minute is fine
        assert.throws(() => checkAudio(b64([...webm(null), ...new Array(1_000_001).fill(0)])), tooLarge); // length unknown: <= 1 MB
        checkAudio(b64([...webm(null), ...new Array(500_000).fill(0)]));
        assert.throws(() => checkAudio(b64(str("%PDF-1.4 not audio at all"))), badAudio);
        assert.throws(() => checkAudio("not base64 !!"), badAudio);
        assert.throws(() => checkAudio(b64([0xff, 0xf1, 0x50, 0x80, ...new Array(100).fill(0)])), badAudio);

        // Whisper request shape: turbo first, a named file of the right type, json, temperature 0, language + prompt when given
        type W = { status?: number; text?: string; delayMs?: number; duration?: number };
        const wseen: { body: any; opts: any }[] = [];
        const whisper = (replies: Record<string, W[]>) => ({ audio: { transcriptions: { create: async (body: any, opts: any) => {
            wseen.push({ body, opts });
            const r = replies[body.model]?.shift() ?? { status: 500 };
            if (r.delayMs) await new Promise((res) => setTimeout(res, r.delayMs));
            if (r.status) throw Object.assign(new Error(`${r.status} provider says: Karim 01712345678`), { status: r.status });
            return { text: r.text, ...(r.duration !== undefined && { duration: r.duration }) };
        } } } }) as any;
        const audio = checkAudio(b64(m4a(3000)));
        assert.deepEqual(WHISPER_MODELS, ["whisper-large-v3-turbo", "whisper-large-v3"]);
        assert.deepEqual(await transcribeAudio(whisper({ "whisper-large-v3-turbo": [{ text: "  Karim   has 4,000 birds " }] }), audio, "en"), { text: "Karim has 4,000 birds" });
        const req = wseen[0];
        assert.equal(req.body.model, "whisper-large-v3-turbo");
        assert.equal(req.body.response_format, "verbose_json");
        assert.equal(req.body.temperature, 0);
        assert.equal(req.body.language, "en");
        assert.match(req.body.prompt, /DOC/);
        assert.equal(req.body.file.name, "voice.m4a");
        assert.equal(req.body.file.type, "audio/mp4");
        assert.equal(req.body.file.size, audio.bytes.length);
        assert.equal(req.opts.maxRetries, 0);
        assert.ok(req.opts.timeout <= 30000);
        wseen.length = 0;
        await transcribeAudio(whisper({ "whisper-large-v3-turbo": [{ text: "x" }] }), audio, "auto");
        assert.equal(wseen[0].body.language, undefined);
        assert.equal(wseen[0].body.prompt, undefined);
        wseen.length = 0;
        await transcribeAudio(whisper({ "whisper-large-v3-turbo": [{ text: "x" }] }), audio, "bn");
        assert.equal(wseen[0].body.language, "bn");
        assert.match(wseen[0].body.prompt, /[ঀ-৿]/);
        // fallback to large-v3 on a provider error or rate limit; a refused file (4xx) does not fall back
        for (const status of [500, 503, 429]) {
            wseen.length = 0;
            assert.deepEqual(await transcribeAudio(whisper({ "whisper-large-v3-turbo": [{ status }], "whisper-large-v3": [{ text: "ok" }] }), audio, "en"), { text: "ok" });
            assert.deepEqual(wseen.map((w) => w.body.model), WHISPER_MODELS);
        }
        wseen.length = 0;
        await assert.rejects(transcribeAudio(whisper({ "whisper-large-v3-turbo": [{ status: 400 }], "whisper-large-v3": [{ text: "ok" }] }), audio, "en"), (e: any) => e?.code === "BAD_REQUEST" && e.message === "AI_BAD_AUDIO");
        assert.equal(wseen.length, 1);
        await assert.rejects(transcribeAudio(whisper({ "whisper-large-v3-turbo": [{ status: 500 }], "whisper-large-v3": [{ status: 502 }] }), audio, "en"), /AI_BUSY/);
        // transcript capped at 4,000 chars
        assert.equal((await transcribeAudio(whisper({ "whisper-large-v3-turbo": [{ text: "a ".repeat(5000) }] }), audio, "en")).text.length, 4000);
        // overall deadline across both models
        {
            wseen.length = 0;
            const t0 = Date.now();
            await assert.rejects(transcribeAudio(whisper({ "whisper-large-v3-turbo": [{ delayMs: 80, status: 504 }], "whisper-large-v3": [{ delayMs: 80, status: 504 }] }), audio, "en", { deadlineMs: 100 }), /AI_BUSY/);
            assert.ok(wseen.every((w) => w.opts.timeout <= 100));
            assert.ok(Date.now() - t0 < 400);
        }
        // nothing from the audio, the transcript or the provider's message is logged
        {
            const logged: string[] = [];
            const orig = console.warn;
            console.warn = (...a: any[]) => { logged.push(a.map(String).join(" ")); };
            try { await transcribeAudio(whisper({ "whisper-large-v3-turbo": [{ status: 500 }], "whisper-large-v3": [{ status: 500 }] }), audio, "en").catch(() => {}); }
            finally { console.warn = orig; }
            assert.ok(logged.length > 0 && logged.every((l) => !/0171|Karim/.test(l)), logged.join("\n"));
        }
        // quota kind "voice": 3x attempt cap; the voice use is refunded on a provider error
        {
            const log: string[] = [];
            const dump = (q: any) => q.queryChunks.map((c: any) => (c && typeof c === "object" && Array.isArray(c.value) ? c.value.join("") : JSON.stringify(c))).join("");
            const db = { execute: async (q: any) => { log.push(dump(q)); return { rows: [{ count: 1 }] }; } };
            await assert.rejects(withUse(db, "u", "voice", 10, () => transcribeAudio(whisper({}), audio, "en")), (e: any) => e.message === "AI_BUSY");
            assert.match(log[0], /"voice_try"/); assert.match(log[0], /30/);
            assert.match(log[1], /"voice"/);
            assert.match(log[2], /UPDATE ai_usage/); assert.match(log[2], /"voice"/);
            // AI_TOO_LARGE is thrown by checkAudio, before withUse is reached: no db call at all
            log.length = 0;
            assert.throws(() => checkAudio(b64(wav(70000))), tooLarge);
            assert.equal(log.length, 0);
        }

        // voiceToContent: phone numbers masked as [P#] and put back; rows mapped to the given headers
        assert.equal(resolveLang("auto", "করিম ৪০০০ পিস"), "bn");
        assert.equal(resolveLang("auto", "Karim 4000"), "en");
        assert.equal(resolveLang("en", "করিম"), "en");
        const pv = prepareVoice("rows", "Karim Poultry 4000 birds Fulbaria, call 01712345678. Rahim 2500 Trishal 017-1234-5678", ["Farm Name", "Quantity", "Location"]);
        assert.doesNotMatch(pv.user, /01712345678|1234-5678/);
        assert.match(pv.user, /\[P1\]/);
        assert.match(pv.user, /"Farm Name","Quantity","Location"/);
        assert.match(pv.user, /like \[P1\]/);
        assert.deepEqual(finishVoice({ rows: [["farm name", "quantity", "location"], ["Karim Poultry", "4000", "Fulbaria [P1]", "extra"], ["Rahim", "2500"]] }, pv),
            { rows: [["Farm Name", "Quantity", "Location"], ["Karim Poultry", "4000", "Fulbaria 01712345678"], ["Rahim", "2500", ""]] });
        // the model left the header row out: the headers go first
        assert.deepEqual(finishVoice({ rows: [["Karim", "4000", "[P2]"]] }, pv), { rows: [["Farm Name", "Quantity", "Location"], ["Karim", "4000", "017-1234-5678"]] });
        // no headers: the model's header row kept, rows capped at 30 + header
        const pn = prepareVoice("rows", "many farms", undefined);
        const many = finishVoice({ rows: [["Farm", "Qty"], ...Array.from({ length: 40 }, (_, i) => [`F${i}`, String(i)])] }, pn) as { rows: string[][] };
        assert.equal(many.rows.length, VOICE_BUDGET.rows + 1);
        assert.deepEqual(many.rows[0], ["Farm", "Qty"]);
        // bullets: "• " lines, existing markers stripped, at most 6, placeholders restored
        const pb = prepareVoice("bullets", "Visited Karim, 01712345678, 4000 birds", undefined);
        assert.deepEqual(finishVoice({ bullets: ["- Visited Karim ([P1])", "2) 4000 birds", "", ...Array(10).fill("more")] }, pb),
            { text: ["• Visited Karim (01712345678)", "• 4000 birds", "• more", "• more", "• more", "• more"].join("\n") });
        // pairs: [problem, solution] rows, no header
        const pp = prepareVoice("pairs", "Water leak, call 01812345678. Late feed, no fix yet.", undefined);
        assert.match(pp.user, /"problem"/);
        assert.deepEqual(finishVoice({ pairs: [{ problem: "Water leak", solution: "Call [P1]" }, { problem: "Late feed", solution: "" }, { problem: "", solution: "x" }] }, pp),
            { rows: [["Water leak", "Call 01812345678"], ["Late feed", ""]] });
        // reply schemas: an empty answer makes callGroqJSON ask again
        assert.ok(!voiceOutSchema.bullets.safeParse({ bullets: [] }).success);
        assert.ok(!voiceOutSchema.pairs.safeParse({ pairs: [] }).success);
        assert.deepEqual(voiceOutSchema.rows.parse({ rows: [["A", 4000, null]] }), { rows: [["A", "4000", ""]] });
        assert.deepEqual(voiceOutSchema.pairs.parse({ pairs: [{ problem: "p" }] }), { pairs: [{ problem: "p", solution: "" }] });
        // end to end through a fake Groq: [P#] tokens restored in rows
        calls.length = 0;
        const rowsOut = await callGroqJSON(fake({ "openai/gpt-oss-120b": ['{"rows":[["Farm Name","Quantity","Location"],["Karim Poultry","4000","[P1]"]]}'] }) as any, [], voiceOutSchema.rows);
        assert.deepEqual(finishVoice(rowsOut, pv), { rows: [["Farm Name", "Quantity", "Location"], ["Karim Poultry", "4000", "01712345678"]] });
        // budget: AI_TOO_LARGE before quota
        assert.deepEqual(VOICE_BUDGET, { maxTokens: { bullets: 1500, rows: 2500, pairs: 1500 }, promptChars: 6000, bullets: 6, rows: 30, cols: 12, cellChars: 200, pairs: 10, pairChars: 300 });
        assert.throws(() => prepareVoice("bullets", "x".repeat(6500), undefined), tooLarge);
    }

    // 10. infographics
    {
        assert.equal(INFOGRAPHIC_ICONS.length, 25);
        for (const i of ["thermometer", "fan", "droplets", "wheat", "shield-check", "stethoscope", "bug", "sun", "cloud-rain", "snowflake", "warehouse", "truck", "clipboard-list", "calendar", "trending-up", "trending-down", "users", "egg", "bird", "heart-pulse", "syringe", "spray-can", "lightbulb", "alert-triangle", "check-circle"]) {
            assert.ok((INFOGRAPHIC_ICONS as readonly string[]).includes(i), i);
        }
        // icon whitelist enforced: aliases mapped, anything else -> lightbulb
        assert.equal(normalizeIcon("Thermometer"), "thermometer");
        assert.equal(normalizeIcon("triangle-alert"), "alert-triangle");
        assert.equal(normalizeIcon("CircleCheck"), "lightbulb"); // PascalCase is not a kebab name
        assert.equal(normalizeIcon("circle_check"), "check-circle");
        assert.equal(normalizeIcon("vaccine"), "syringe");
        assert.equal(normalizeIcon("rocket"), "lightbulb");
        assert.equal(normalizeIcon(undefined), "lightbulb");
        assert.equal(clipText("one two three four five", 12), "one two");
        assert.equal(clipText("  a\n b  ", 10), "a b");

        const it = (h: string, icon = "sun") => ({ heading: h, body: `About ${h}.`, icon });
        const all = (v: unknown, pred: (s: string) => boolean): boolean => (typeof v === "string" ? pred(v) : Array.isArray(v) ? v.every((x) => all(x, pred)) : v && typeof v === "object" ? Object.values(v).every((x) => all(x, pred)) : true);
        // cycle: exactly 5 (6 cut to 5, 4 refused); centre kept; long text cut; unknown icons replaced
        const cyc = infographicSchema.parse({ layout: "cycle", title: "Biosecurity", centre: "Clean farm", items: [it("Foot dip"), it("Hand wash", "rocket"), it("x".repeat(60)), it("Visitors"), it("Records", "clipboard-list"), it("Extra")] });
        assert.equal(cyc.layout, "cycle");
        assert.equal(cyc.items.length, 5);
        assert.equal((cyc as any).centre, "Clean farm");
        assert.equal(cyc.items[1].icon, "lightbulb");
        assert.ok(cyc.items[2].heading.length <= 40);
        assert.ok(!infographicSchema.safeParse({ layout: "cycle", title: "t", items: [it("a"), it("b"), it("c"), it("d")] }).success);
        // steps 3-5, timeline 3-6
        assert.ok(!infographicSchema.safeParse({ layout: "steps", title: "t", items: [it("a"), it("b")] }).success);
        assert.equal(infographicSchema.parse({ layout: "steps", title: "t", items: Array.from({ length: 7 }, (_, i) => it("s" + i)) }).items.length, 5);
        assert.equal(infographicSchema.parse({ layout: "timeline", title: "t", items: Array.from({ length: 8 }, (_, i) => it("Week " + i)) }).items.length, 6);
        // comparison: 2-3 columns of 1-5 points
        const cmp = infographicSchema.parse({ layout: "comparison", title: "Open vs closed", items: [
            { heading: "Open", icon: "sun", points: ["a", "b", "c", "d", "e", "f"] }, { heading: "Closed", icon: "fan", points: ["x"] },
            { heading: "Hybrid", icon: "warehouse", points: ["y"] }, { heading: "Fourth", icon: "bug", points: ["z"] }] }) as any;
        assert.equal(cmp.items.length, 3);
        assert.equal(cmp.items[0].points.length, 5);
        assert.ok(!infographicSchema.safeParse({ layout: "comparison", title: "t", items: [{ heading: "Only one", icon: "sun", points: ["a"] }] }).success);
        assert.ok(!infographicSchema.safeParse({ layout: "comparison", title: "t", items: [{ heading: "A", icon: "sun", points: [] }, { heading: "B", icon: "sun", points: ["b"] }] }).success);
        // tableCards: 2-4 cards and a table of at most 8 rows x 4 columns (padded, numbers to strings); table required
        const tc = infographicSchema.parse({ layout: "tableCards", title: "Brooding temperature", items: [it("Week 1"), it("Week 2")],
            table: [["Week", "Temp °C", "Note", "More", "Too many"], [1, "32-35"], ...Array.from({ length: 10 }, (_, i) => [String(i + 2), "30", null])] }) as any;
        assert.equal(tc.table.length, 8);
        assert.ok(tc.table.every((r: string[]) => r.length === 4));
        assert.deepEqual(tc.table[1], ["1", "32-35", "", ""]);
        assert.ok(!infographicSchema.safeParse({ layout: "tableCards", title: "t", items: [it("a"), it("b")] }).success);
        assert.ok(!infographicSchema.safeParse({ layout: "tableCards", title: "t", items: [it("a"), it("b")], table: [["only header"]] }).success);
        // other layouts carry no table; unknown layout refused; the requested layout is enforced
        assert.equal((infographicSchema.parse({ layout: "steps", title: "t", items: [it("a"), it("b"), it("c")], table: [["a", "b"], ["1", "2"]] }) as any).table, undefined);
        assert.ok(!infographicSchema.safeParse({ layout: "pyramid", title: "t", items: [it("a"), it("b"), it("c")] }).success);
        assert.ok(!infographicSchemaFor("cycle").safeParse({ layout: "steps", title: "t", items: [it("a"), it("b"), it("c")] }).success);
        assert.deepEqual(Object.keys(LAYOUT_SCHEMAS).sort(), ["comparison", "cycle", "steps", "tableCards", "timeline"]);
        // every icon in any parsed result is on the list
        for (const r of [cyc, cmp, tc]) assert.ok(r.items.every((x: any) => (INFOGRAPHIC_ICONS as readonly string[]).includes(x.icon)));
        // prompts: org name from membership, language, no invented statistics, icon list given
        const sys = infographicSystem("Acme Feeds", "bn");
        assert.match(sys, /Acme Feeds/);
        assert.match(sys, /বাংলা/);
        assert.match(sys, /No invented statistics/);
        assert.match(infographicSystem("", "en"), /the company/);
        assert.match(infographicUser("Winter brooding", undefined), /alert-triangle/);
        assert.match(infographicUser("Winter brooding", undefined, "cycle"), /exactly 5/);
        // phone numbers in topic/context masked, put back if echoed
        const pi = prepareInfographic("Biosecurity", "Our vet Dr. Rahman 01712345678 visits monthly");
        assert.doesNotMatch(pi.user, /01712345678/);
        assert.deepEqual(finishInfographic({ title: "t", footer: "Vet: [P1]", items: [{ heading: "h", body: "b", icon: "sun" }] }, pi), { title: "t", footer: "Vet: 01712345678", items: [{ heading: "h", body: "b", icon: "sun" }] });
        // end to end through a fake Groq: an unlisted icon is replaced, a wrong item count retried
        calls.length = 0;
        const good = { layout: "steps", title: "Shed prep", items: [it("Clean", "broom"), it("Disinfect", "spray-can"), it("Litter", "wheat")] };
        const done = await callGroqJSON(fake({ "openai/gpt-oss-120b": [JSON.stringify({ layout: "steps", title: "x", items: [it("only")] }), JSON.stringify(good)] }) as any, [], infographicSchemaFor(undefined));
        assert.equal(calls.length, 2);
        assert.deepEqual(done.items.map((x: any) => x.icon), ["lightbulb", "spray-can", "wheat"]);
        assert.ok(all(done, (s) => !/\[P\d+\]/.test(s)));
        assert.equal(AI_BUDGET.infographic.maxTokens, 3000);
    }
    // 11. review fixes: voice duration, shared Cloudflare caps, safer limits
    {
        const b64 = (b: Uint8Array | number[]) => Buffer.from(Uint8Array.from(b as any)).toString("base64");
        const be32 = (n: number) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
        const str = (t: string) => [...t].map((c) => c.charCodeAt(0));
        const m4a = (ms: number, pad = 80) => [...be32(16), ...str("ftypM4A "), 0, 0, 0, 0, ...be32(8 + 108), ...str("moov"), ...be32(108), ...str("mvhd"), 0, 0, 0, 0, ...be32(0), ...be32(0), ...be32(1000), ...be32(ms), ...new Array(pad).fill(0)];
        const tooLarge = (e: any) => e?.code === "BAD_REQUEST" && e.message === "AI_TOO_LARGE";
        const dump = (q: any) => q.queryChunks.map((c: any) => (c && typeof c === "object" && Array.isArray(c.value) ? c.value.join("") : JSON.stringify(c))).join("");

        // 1. Whisper's reported duration is checked: over 61 s is AI_TOO_LARGE, not refunded (the seconds were billed)
        const whisper = (reply: { text?: string; duration?: number; status?: number }) => ({ audio: { transcriptions: { create: async () => {
            if (reply.status) throw Object.assign(new Error("refused"), { status: reply.status });
            return { text: reply.text, duration: reply.duration };
        } } } }) as any;
        const audio = checkAudio(b64(m4a(3000)));
        assert.deepEqual(await transcribeAudio(whisper({ text: "ok", duration: 60.9 }), audio, "en"), { text: "ok" });
        await assert.rejects(transcribeAudio(whisper({ text: "long", duration: 75.2 }), audio, "en"), tooLarge);
        {
            const log: string[] = [];
            const db = { execute: async (q: any) => { log.push(dump(q)); return { rows: [{ count: 1 }] }; } };
            await assert.rejects(withUse(db, "u", "voice", 8, () => transcribeAudio(whisper({ text: "long", duration: 75 }), audio, "en")), tooLarge);
            assert.ok(log.every((l) => !/UPDATE ai_usage/.test(l)), "AI_TOO_LARGE from the provider is not refunded");
            // 4. a refused file (provider 4xx) is a refunded BAD_REQUEST AI_BAD_AUDIO
            log.length = 0;
            await assert.rejects(withUse(db, "u", "voice", 8, () => transcribeAudio(whisper({ status: 400 }), audio, "en")), (e: any) => e?.code === "BAD_REQUEST" && e.message === "AI_BAD_AUDIO");
            assert.ok(log.some((l) => /UPDATE ai_usage/.test(l) && /"voice"/.test(l)), "AI_BAD_AUDIO is refunded");
        }
        // byte caps: compressed formats <= 1,200,000 base64 chars, WAV <= 3,000,000
        assert.equal(VOICE_CAPS.compressedChars, 1_200_000);
        assert.throws(() => checkAudio(b64(m4a(30000, 950_000))), tooLarge); // ~1.27 M chars of m4a with a 30 s header
        checkAudio(b64(m4a(30000, 850_000)));
        // 3. a truncated version-1 mvhd reads as no length (null), not NaN
        {
            const v1 = [...be32(16), ...str("ftypM4A "), 0, 0, 0, 0, ...be32(8), ...str("mvhd"), 1, 0, 0, 0, ...new Array(16).fill(0), ...be32(1000), ...be32(0)];
            assert.equal(checkAudio(b64(v1)).durationMs, null);
        }

        // 2. shared (account-wide) daily caps on the UTC day; per-user use refunded when the shared cap is reached
        assert.equal(utcDay(new Date("2026-12-08T23:30:00Z")), "2026-12-08");
        assert.equal(utcDay(new Date("2026-12-09T00:00:00Z")), "2026-12-09");
        {
            const log: string[] = [];
            const db = (globalFull: boolean) => ({ execute: async (q: any) => { const t = dump(q); log.push(t); return { rows: globalFull && /ai_global_usage/.test(t) ? [] : [{ count: 1 }] }; } });
            assert.equal(await takeGlobalUse(db(false), "vision", 40), utcDay());
            assert.match(log[0], /INSERT INTO ai_global_usage/); assert.match(log[0], /"vision"/); assert.match(log[0], /40/);
            assert.equal(await takeGlobalUse(db(true), "vision", 40), null);
            assert.equal(await takeGlobalUse(db(false), "vision", 0), null);
            log.length = 0;
            assert.equal(await withUse(db(false), "u", "vision", 10, async () => 1, { globalLimit: 40 }), 1);
            assert.deepEqual(log.map((l) => (/ai_global_usage/.test(l) ? "global" : /"vision_try"/.test(l) ? "try" : "use")), ["try", "use", "global"]);
            log.length = 0;
            let ran = false;
            await assert.rejects(withUse(db(true), "u", "image", 5, async () => { ran = true; return 1; }, { globalLimit: 60 }), (e: any) => e?.code === "TOO_MANY_REQUESTS" && e.message === "AI_SHARED_LIMIT");
            assert.equal(ran, false);
            assert.match(log.at(-1)!, /UPDATE ai_usage/); assert.match(log.at(-1)!, /"image"/);
            // Cloudflare's daily allocation (HTTP 429 or code 4006): AI_SHARED_LIMIT, per-user use refunded, shared count kept
            const [m1, m2] = VISION_MODELS;
            const cfFail = (status: number, code: number) => (async () => ({ ok: false, status, json: async () => ({ success: false, errors: [{ code, message: "daily" }] }) })) as any;
            for (const [status, code] of [[429, 4006], [400, 4006], [429, 3036]]) {
                log.length = 0;
                await assert.rejects(withUse(db(false), "u", "vision", 10, () => callVisionTable("/9j/AAAA", undefined, { accountId: "a", token: "t", fetch: cfFail(status, code) }), { globalLimit: 40 }),
                    (e: any) => e?.code === "TOO_MANY_REQUESTS" && e.message === "AI_SHARED_LIMIT");
                assert.ok(log.some((l) => /UPDATE ai_usage/.test(l)));
                assert.ok(!log.some((l) => /UPDATE ai_global_usage/.test(l)));
            }
            log.length = 0;
            await assert.rejects(withUse(db(false), "u", "image", 5, () => generateFluxImage("farm", { accountId: "a", token: "t", fetch: cfFail(429, 4006) }), { globalLimit: 60 }),
                (e: any) => e?.message === "AI_SHARED_LIMIT");
            assert.ok(log.some((l) => /UPDATE ai_usage/.test(l)));
            // 4. a refused image (4xx on every model) is a refunded AI_BAD_IMAGE; capacity (429 code 3040) still falls back
            const per = (replies: Record<string, { status: number; code?: number; rows?: string[][] }>) => (async (url: string) => {
                const r = replies[url.split("/ai/run/")[1]];
                return { ok: r.status < 300, status: r.status, json: async () => (r.status < 300 ? { success: true, result: { response: { rows: r.rows } } } : { success: false, errors: [{ code: r.code ?? 5006 }] }) };
            }) as any;
            log.length = 0;
            await assert.rejects(withUse(db(false), "u", "vision", 10, () => callVisionTable("/9j/AAAA", undefined, { accountId: "a", token: "t", fetch: per({ [m1]: { status: 400 }, [m2]: { status: 400 } }) })),
                (e: any) => e?.code === "BAD_REQUEST" && e.message === "AI_BAD_IMAGE");
            assert.ok(log.some((l) => /UPDATE ai_usage/.test(l)));
            assert.deepEqual(await callVisionTable("/9j/AAAA", undefined, { accountId: "a", token: "t", fetch: per({ [m1]: { status: 429, code: 3040 }, [m2]: { status: 200, rows: [["A"]] } }) }), { rows: [["A"]], merges: [] });
        }

        // 5. zod size errors read AI_TOO_LARGE (the error formatter joins field messages)
        {
            const inp = z.object({ audioBase64: mediaBase64("AI_BAD_AUDIO") });
            const r = inp.safeParse({ audioBase64: "A".repeat(4_000_001) });
            assert.ok(!r.success);
            assert.deepEqual(Object.values(r.error.flatten().fieldErrors).flat(), ["AI_TOO_LARGE"]);
            const s = inp.safeParse({ audioBase64: "AAAA" });
            assert.deepEqual(Object.values(s.error!.flatten().fieldErrors).flat(), ["AI_BAD_AUDIO"]);
        }
        // 9. hint headers must not be empty
        assert.ok(!visionHintSchema.safeParse({ headers: ["Farm", "  "] }).success);
        assert.ok(visionHintSchema.safeParse({ headers: ["Farm", "Qty"] }).success);

        // 7. infographic budget: raw topic + context length (3,500), not JSON-escaped length
        prepareInfographic("Biosecurity", '"'.repeat(1500) + "\n".repeat(1500));
        assert.throws(() => prepareInfographic("t".repeat(200), "c".repeat(3400)), tooLarge);
        // 10. the model is told to keep [P#] tokens exactly (finishInfographic puts them back)
        assert.match(infographicUser("Vet visits", "Dr. Rahman [P1]"), /\[P1\].*exactly/);
        assert.doesNotMatch(infographicUser("Vet visits", "x"), /leave them out/);

        // 8. finishVoice restores [P#] before cutting cells (a token at the edge is not cut in half)
        {
            const p = prepareVoice("rows", "x 01712345678", undefined);
            const cell = "y".repeat(190) + " [P1]";
            const out = finishVoice({ rows: [["Note"], [cell]] }, p) as { rows: string[][] };
            assert.equal(out.rows[1][0].length, 200);
            assert.ok(out.rows[1][0].startsWith("y".repeat(190) + " 01712"));
            assert.doesNotMatch(out.rows[1][0], /\[P/);
            const pb = prepareVoice("bullets", "x 01712345678", undefined);
            assert.doesNotMatch((finishVoice({ bullets: ["z".repeat(157) + " [P1]"] }, pb) as { text: string }).text, /\[P/);
        }
    }
    // ---------- beautify ----------
    {
        const slide = beautifySlideSchema.parse({
            type: "text", layout: "textOnly", variants: ["textOnly", "textImage", "twoColumn"],
            elements: [
                { id: "t1", kind: "text", role: "title", x: 40.4, y: 30, w: 1200, h: 80, text: "November Review" },
                { id: "b1", kind: "text", role: "body", x: 40, y: 140, w: 1200, h: 400, text: "This month we placed 49,540 DOC at 12 farms in Bhaluka, against a target of 40000. Mortality was 3.2% and FCR 1.46. Karim's farm in Trishal had the best FCR. Call 01712345678 for the schedule." },
                { id: "c1", kind: "chart", x: 40, y: 560, w: 600, h: 140, chartType: "bar", series: 1, categories: 12 },
                { id: "lk", kind: "text", x: 700, y: 560, w: 200, h: 60, text: "Locked note", locked: true },
                { id: "lg", kind: "image", role: "logo", x: 1180, y: 20, w: 80, h: 40 },
            ],
        });
        assert.equal(slide.elements[0].x, 40); // rects rounded
        const p = prepareBeautify(slide, beautifyUser);
        assert.match(p.user, /\[P1\]/);                 // phone masked in the prompt
        assert.doesNotMatch(p.user, /01712345678/);
        assert.match(beautifySystem("bn", BEAUTIFY_ICON_LIST), /thermometer/);

        // names and facts
        assert.deepEqual(namesIn("Placed 49,540 DOC in Bhaluka. Karim did well."), ["DOC", "Bhaluka"]);
        assert.ok(keepsFacts("DOC 49,540 vs 40000 at Bhaluka", "49540 DOC in Bhaluka vs 40,000"));
        assert.ok(!keepsFacts("DOC 49,540 vs 40000 at Bhaluka", "49540 DOC in Bhaluka"));              // a number dropped
        assert.ok(!keepsFacts("DOC 49,540 at Bhaluka", "DOC 49,540 (124%) at Bhaluka"));              // a number added
        assert.ok(!keepsFacts("DOC 49,540 at Bhaluka", "DOC 49,540 at the farm"));                    // a name dropped
        assert.ok(!keepsFacts("FCR 1.46", "FCR 1.5"));                                                 // rounded

        const body = slide.elements[1].text!;
        const raw = [
            { type: "layout", variant: "twoColumn" },
            { type: "layout", variant: "textImage" },                                     // second layout: dropped
            { type: "emphasize", elementId: "b1", words: ["49,540 DOC", "not there", "FCR 1.46"] },
            { type: "shorten", elementId: "b1", text: "Placed 49,540 DOC at 12 farms in Bhaluka (target 40000)." }, // drops numbers
            { type: "bullets", elementId: "b1", items: ["• 49,540 DOC at 12 farms in Bhaluka; target 40000", "Mortality 3.2%, FCR 1.46", "Best FCR: Karim's farm, Trishal", "Schedule: [P1]"] },
            { type: "shorten", elementId: "b1", text: "x" },                                // shorten after bullets on b1: dropped
            { type: "chartType", elementId: "c1", chartType: "line" },
            { type: "chartType", elementId: "b1", chartType: "line" },                     // not a chart
            { type: "icon", elementId: "t1", icon: "vaccine" },                            // alias -> syringe
            { type: "card", elementId: "lk" },                                              // locked
            { type: "card", elementId: "lg" },                                              // image / logo
            { type: "card", elementId: "zz" },                                              // unknown element
            { type: "explode", elementId: "b1" },                                           // unknown type
            "garbage",
            { type: "card", elementId: "b1" },
            { type: "card", elementId: "t1" },                                              // 7th valid: over the cap
        ];
        const out = finishBeautify(beautifyOutSchema.parse({ actions: raw }), p);
        assert.deepEqual(out.actions.map((a) => a.type), ["layout", "emphasize", "bullets", "chartType", "icon", "card"]);
        assert.deepEqual(out.actions[1], { type: "emphasize", elementId: "b1", words: ["49,540 DOC", "FCR 1.46"] });
        assert.deepEqual((out.actions[2] as any).items[0], "49,540 DOC at 12 farms in Bhaluka; target 40000"); // marker stripped
        assert.equal((out.actions[2] as any).items[3], "Schedule: 01712345678");                               // phone restored
        assert.deepEqual(out.actions[4], { type: "icon", elementId: "t1", icon: "syringe" });
        // a grounded shorten is kept; the current layout and the current chart type are dropped
        const out2 = finishBeautify({ actions: [
            { type: "layout", variant: "textOnly" },
            { type: "emphasize", elementId: "b1", words: ["the schedule", "FCR 1.46"] }, // "the schedule" is not in the shortened text
            { type: "chartType", elementId: "c1", chartType: "bar" },
            { type: "chartType", elementId: "c1", chartType: "pie" },
            { type: "shorten", elementId: "b1", text: "49,540 DOC at 12 Bhaluka farms (target 40000); mortality 3.2%, FCR 1.46; best: Karim, Trishal. Call [P1]." },
        ] }, p);
        assert.deepEqual(out2.actions.map((a) => a.type), ["emphasize", "shorten"]);
        assert.deepEqual((out2.actions[0] as any).words, ["FCR 1.46"]);
        assert.ok((out2.actions[1] as any).text.length < body.length);
        assert.deepEqual(finishBeautify({ actions: [] }, p), { actions: [], textCap: 600 });

        // numbered lists: bullets may drop the list numbers (1. 2. ...), not the other numbers
        const lines = (...l: string[]) => l.join("\n");
        const targets = lines("1. Keep mortality under 5%", "2. Achieve FCR under 1.55", "3. Ensure 100% farmer brooding training.");
        assert.ok(keepsFacts(targets, lines("Keep mortality under 5%", "Achieve FCR under 1.55", "Ensure 100% farmer brooding training")), "list numbers are not facts");
        assert.ok(!keepsFacts(targets, lines("Keep mortality low", "Achieve FCR under 1.55", "Ensure 100% farmer brooding training")), "5% still a fact");
        // line labels kept, no made-up placeholders
        const months = lines("January: Gumboro", "February: ", "March: Cold stress");
        assert.ok(!keepsFacts(months, lines("January: Gumboro", "March: Cold stress")), "a month label dropped");
        assert.ok(!keepsFacts(months, lines("January: Gumboro", "February: (issue)", "March: Cold stress")), "placeholder made up");
        assert.ok(keepsFacts(months, lines("January: Gumboro", "February: none", "March: Cold stress")));
        assert.ok(keepsFacts("Placed 4000 against a target of 4200", "Placed 4000 (target 4200)"), "a bracket with a number is not a placeholder");
        const tp = prepareBeautify(beautifySlideSchema.parse({ type: "text", layout: "text", variants: ["text", "textCard"], elements: [{ id: "b", kind: "text", role: "body", x: 64, y: 140, w: 1152, h: 540, text: targets }] }), beautifyUser);
        const tb = finishBeautify({ actions: [{ type: "bullets", elementId: "b", items: ["Keep mortality under 5%", "Achieve FCR under 1.55", "Ensure 100% farmer brooding training"] }, { type: "layout", variant: "textCard" }] }, tp);
        assert.deepEqual(tb.actions.map((a) => a.type), ["bullets", "layout"], "numbered list to bullets kept");
        const mp = prepareBeautify(beautifySlideSchema.parse({ type: "text", variants: [], elements: [{ id: "b", kind: "text", x: 0, y: 0, w: 10, h: 10, text: months }] }), beautifyUser);
        assert.deepEqual(finishBeautify({ actions: [{ type: "bullets", elementId: "b", items: ["January: (issue)", "February: (issue)"] }] }, mp).actions, [], "the made-up month bullets of a live reply are dropped");

        // budget: a slide over it with 600-char texts is tried with 300; still too large is refused before a use
        const mid = beautifySlideSchema.parse({ type: "text", elements: Array.from({ length: 16 }, (_, i) => ({ id: `e${i}`, kind: "text", x: 0, y: 0, w: 10, h: 10, text: "word ".repeat(200) })) });
        assert.equal(mid.elements[0].text!.length, 600); // long text cut to the 600-char excerpt
        const midP = prepareBeautify(mid, beautifyUser);
        assert.equal(midP.textCap, 300);
        assert.equal(midP.byId.get("e0")!.text!.length, 300, "grounding uses what the model read");
        assert.equal(prepareBeautify(slide, beautifyUser).textCap, 600);
        const big = beautifySlideSchema.parse({ type: "text", elements: Array.from({ length: 40 }, (_, i) => ({ id: `e${i}`, kind: "text", x: 0, y: 0, w: 10, h: 10, text: "word ".repeat(80) })) });
        assert.throws(() => prepareBeautify(big, beautifyUser), (e: any) => e?.message === "AI_TOO_LARGE" && e.code === "BAD_REQUEST");
        assert.ok(!beautifySlideSchema.safeParse({ type: "text", elements: Array.from({ length: 41 }, (_, i) => ({ id: `e${i}`, kind: "text", x: 0, y: 0, w: 1, h: 1 })) }).success);

        // list slides: a redesign (icon, heading from the item, light copy-edit) checked item by item
        const goals = [
            "Search and develop new farmers to expand the business.", "Motivate farmers to do business with us.",
            "Ensure proper biosecurity in every farms.", "Visit every farm regularly and collect data.",
            "Increase feed sale by 20% from last year.", "Reduce mortality under 5%.", "Full fill my Every Month Target. Call 01712345678",
        ];
        const listSlide = beautifySlideSchema.parse({
            type: "custom", layout: "imported", variants: [],
            elements: [{ id: "t", kind: "text", x: 80, y: 30, w: 900, h: 70, text: "Continue……" }, ...goals.map((g, i) => ({ id: `g${i}`, kind: "text", x: 228, y: 138 + i * 80, w: 830, h: 50, text: `${i + 1}.${g}` }))],
            list: goals,
        });
        const lp = prepareBeautify(listSlide, beautifyUser);
        assert.deepEqual(lp.list, goals);
        assert.match(lp.user, /"list":\["Search and develop/);
        assert.match(lp.user, /"redesign"/, "the prompt asks for a redesign");
        assert.doesNotMatch(lp.user, /01712345678/, "phone masked in the list too");
        assert.doesNotMatch(prepareBeautify(slide, beautifyUser).user, /"redesign"/, "no list: no redesign asked");
        assert.match(beautifySystem("en", BEAUTIFY_ICON_LIST), /redesign/);
        assert.ok(!beautifySlideSchema.safeParse({ type: "text", elements: [], list: Array.from({ length: 9 }, () => "x") }).success, "at most 8 items");
        // a fake model reply (JSON as Groq returns it)
        const modelReply = beautifyOutSchema.parse(JSON.parse(JSON.stringify({
            actions: [],
            redesign: {
                layout: "grid",
                items: [
                    { icon: "users", heading: "Develop new farmers", text: "Search and develop new farmers to expand the business." },
                    { icon: "people", heading: "Motivate farmers", text: "2. Motivate farmers to do business with us." },      // alias icon, list number
                    { icon: "shield-check", heading: "Farm biosecurity", text: "Ensure proper biosecurity on every farm." },
                    { icon: "truck", heading: "Excellent profit growth", text: "Visit every farm regularly and collect data." }, // heading not from the item
                    { icon: "trending-up", heading: "Grow feed sale", text: "Increase feed sale by 25% from last year." },   // number changed
                    { icon: "alert-triangle", heading: "Low mortality", text: "Keep mortality really low, under 5%, in every shed of every farm this year." }, // a rewrite
                    { icon: "check-circle", heading: "Monthly target", text: "Fulfil my every month target. Call [P1]" },
                ],
            },
        })));
        const lr = finishBeautify(modelReply, lp);
        assert.deepEqual(lr.actions, []);
        assert.equal(lr.redesign!.layout, "grid");
        const its = lr.redesign!.items;
        assert.equal(its.length, 7);
        assert.equal(its[0].heading, "Develop new farmers");
        assert.equal(its[1].text, "Motivate farmers to do business with us.", "list number stripped");
        assert.ok(INFOGRAPHIC_ICONS.includes(its[1].icon as any), "icon mapped onto the list");
        assert.equal(its[2].text, "Ensure proper biosecurity on every farm.", "typo fix kept");
        assert.equal(its[3].heading, "", "a heading not from the item is refused");
        assert.equal(its[4].text, "", "a changed number is refused");
        assert.equal(its[4].heading, "Grow feed sale");
        assert.equal(its[5].text, "", "a rewrite is refused");
        assert.equal(its[6].text, "Fulfil my every month target. Call 01712345678", "capitals fixed, phone restored");
        // fewer items, garbage, no list
        assert.deepEqual(finishBeautify(beautifyOutSchema.parse({ actions: [], redesign: { items: [{ heading: "Search farmers", text: 5 }] } }), lp).redesign!.items.slice(0, 2).map((i) => [i.heading, i.text]), [["Search farmers", ""], ["", ""]]);
        assert.equal(finishBeautify(beautifyOutSchema.parse({ actions: [], redesign: "nope" }), lp).redesign, undefined);
        assert.equal(finishBeautify(beautifyOutSchema.parse({ actions: [] }), lp).redesign, undefined, "an old-style reply: no redesign");
        // sent as an action instead (a live reply did): taken all the same, not counted as an action
        const asAction = finishBeautify(beautifyOutSchema.parse({ actions: [{ type: "redesign", layout: "steps", items: [{ icon: "users", heading: "New farmers", text: goals[0] }] }] }), lp);
        assert.deepEqual(asAction.actions, []);
        assert.equal(asAction.redesign!.layout, "steps");
        assert.equal(asAction.redesign!.items[0].heading, "New farmers");
        assert.equal(finishRedesign({ items: [{ heading: "x" }] }, p), undefined, "a slide without a list gets none");
        assert.equal(finishBeautify(beautifyOutSchema.parse({ actions: [], redesign: { layout: "spiral", items: [{}] } }), lp).redesign!.layout, undefined);
        // the checks
        assert.ok(keepsFacts("Full fill my Every Month Target.", "Fulfil my every month target.", { anyCase: true }));
        assert.ok(!keepsFacts("Full fill my Every Month Target.", "Fulfil my every month target."), "names keep their capitals by default");
        assert.ok(lightEdit("Ensure proper biosecurity in every farms.", "Ensure proper biosecurity on every farm."));
        assert.ok(!lightEdit("Reduce mortality under 5%.", "Bring the death rate of birds down below 5% across all farms."));
        assert.ok(headingFrom("Increase feed sale by 20% from last year.", "Feed sale +20%"));
        assert.ok(!headingFrom("Increase feed sale by 20% from last year.", "Feed sale 25%"));
        assert.ok(!headingFrom("Visit every farm regularly.", "Excellent profit growth"));

        // paragraph slides: one key sentence, verbatim, from the sentences the app sent
        const sentences = [
            "This year our team worked with 42 farmers across Gazipur.",
            "Feed sale increased by 18% compared to last year, the best result in five years.",
            "Mortality stayed under 4% even in the hot months of May and June.",
            "Next year we plan to reach 60 farmers. Call 01712345678 for details.",
        ];
        const paraSlide = beautifySlideSchema.parse({
            type: "custom", layout: "imported", variants: [],
            elements: [{ id: "t", kind: "text", x: 80, y: 30, w: 900, h: 70, text: "Overview" }, { id: "b", kind: "text", x: 80, y: 140, w: 1100, h: 500, text: sentences.join(" ") }],
            sentences,
        });
        const pp2 = prepareBeautify(paraSlide, beautifyUser);
        assert.deepEqual(pp2.sentences, sentences);
        assert.match(pp2.user, /"keySentence"/, "the prompt asks for a key sentence");
        assert.match(pp2.user, /"sentences":\["This year our team/);
        assert.doesNotMatch(pp2.user, /01712345678/, "phone masked in the sentences too");
        assert.doesNotMatch(lp.user, /"keySentence"/, "a list slide: no key sentence asked");
        assert.doesNotMatch(prepareBeautify(slide, beautifyUser).user, /"keySentence"/, "no sentences: no key sentence asked");
        assert.match(beautifySystem("en", BEAUTIFY_ICON_LIST), /keySentence/);
        // a fake model reply (JSON as Groq returns it): spacing / final stop differences are fine, the app's copy comes back
        const keyReply = beautifyOutSchema.parse(JSON.parse(JSON.stringify({ actions: [{ type: "layout", variant: "nope" }], keySentence: "  Feed sale increased by 18% compared to last year,  the best result in five years" })));
        const kr = finishBeautify(keyReply, pp2);
        assert.equal(kr.keySentence, sentences[1], "verbatim sentence accepted, returned as sent");
        assert.deepEqual(kr.actions, []);
        // reworded, a changed number, merged sentences, made up, not a string: refused
        for (const bad of ["Feed sales grew 18% compared to last year, the best result in five years.", "Feed sale increased by 20% compared to last year, the best result in five years.",
            `${sentences[0]} ${sentences[1]}`, "Our team is the best in Bangladesh.", 2, { text: sentences[1] }, ""]) {
            assert.equal(finishBeautify(beautifyOutSchema.parse({ actions: [], keySentence: bad }), pp2).keySentence, undefined, `refused: ${JSON.stringify(bad)}`);
        }
        // masked phone restored before the check
        assert.equal(finishKeySentence("Next year we plan to reach 60 farmers. Call [P1] for details.", pp2), sentences[3]);
        // sent as an action instead: taken all the same
        assert.equal(finishBeautify(beautifyOutSchema.parse({ actions: [{ type: "keySentence", text: sentences[2] }] }), pp2).keySentence, sentences[2]);
        // no sentences sent (an older app): never a key sentence, the old reply shape still works
        assert.equal(finishBeautify(beautifyOutSchema.parse({ actions: [], keySentence: sentences[1] }), p).keySentence, undefined);
        assert.equal(finishBeautify(beautifyOutSchema.parse({ actions: [] }), pp2).keySentence, undefined);
        assert.ok(!beautifySlideSchema.safeParse({ type: "text", elements: [], sentences: Array.from({ length: 13 }, () => "x") }).success, "at most 12 sentences");
        assert.equal(beautifySlideSchema.parse({ type: "text", elements: [], sentences: ["y".repeat(500)] }).sentences![0].length, 240, "long sentence cut");

        // live smoke (no DB): npx tsx scripts/verify-ai-presentation.ts --live [--list]
        if (process.argv.includes("--live")) {
            require("dotenv/config");
            const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
            const chartSlide = beautifySlideSchema.parse({
                type: "chart", layout: "chartFull", variants: ["chartFull", "chartNotes"],
                elements: [
                    { id: "t", kind: "text", role: "title", x: 48, y: 32, w: 1184, h: 72, text: "Monthly Feed Sale (Ton)" },
                    { id: "c", kind: "chart", x: 48, y: 120, w: 1184, h: 480, chartType: "bar", series: 1, categories: 12 },
                    { id: "n", kind: "text", role: "body", x: 48, y: 616, w: 1184, h: 72, text: "Feed sale rose from 120 Ton in January to 397 Ton in November, the best month of the year." },
                ],
            });
            // --list: only the list slide (one call)
            const live = ([["text slide", slide], ["chart slide", chartSlide], ["list slide", listSlide], ["paragraph slide", paraSlide]] as const).filter(([n]) => !process.argv.includes("--list") || n === "list slide");
            for (const [name, s] of live) {
                const pp = prepareBeautify(s, beautifyUser);
                const t0 = Date.now();
                const reply = await callGroqJSON(groq, [{ role: "system", content: beautifySystem("en", BEAUTIFY_ICON_LIST) }, { role: "user", content: pp.user }], beautifyOutSchema, { maxTokens: 1500 });
                const done = finishBeautify(reply, pp);
                console.log(`live beautify (${name}, ${Date.now() - t0} ms): model ${reply.actions.length} actions, kept ${done.actions.length}`);
                console.log(JSON.stringify(done.actions, null, 1));
                if (done.redesign) console.log(JSON.stringify(done.redesign, null, 1));
                if (pp.sentences) console.log(`key sentence: model ${JSON.stringify(reply.keySentence)} -> kept ${JSON.stringify(done.keySentence)}`);
            }
        }
    }
    console.log("ai presentation helpers: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
