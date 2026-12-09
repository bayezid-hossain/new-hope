import assert from "node:assert/strict";
import { z } from "zod";
import { callGroqJSON } from "../lib/ai/groq-json";
import { generateFluxImage } from "../lib/ai/flux";
import { VISION_CAPS, VISION_MODELS, callVisionTable, checkVisionImage } from "../lib/ai/vision-table";
import { dhakaDay, refundUse, takeUse, withUse } from "../lib/ai/quota";
import { PHONE_HEAD, createRedactor, dropPhoneColumns } from "../lib/ai/redact";
import { keepGroundedBullets, slideNumbers } from "../lib/ai/number-check";
import { systemPrompt, imagePrompt } from "../lib/ai/presentation-prompts";
import { AI_BUDGET, finishDraft, finishInsights, finishRewrite, prepareDraft, prepareInsights, prepareRewrite } from "../lib/ai/presentation-requests";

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
        assert.deepEqual(AI_BUDGET, { insights: { maxTokens: 2500, promptChars: 12000 }, draft: { maxTokens: 2500, promptChars: 12000 }, rewrite: { maxTokens: 1500, promptChars: 6000 } });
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
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: fenced } }] }))), { rows: [["Farm", "Qty"], ["Karim", "4,000"]] });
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
        // Bangla kept as written, NFC-normalized (ড় may arrive as ড + nukta)
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: { rows: [["এলাকা"], ["ফুলবাড়িয়া"], ["৪,০০০"]] } } }] }))),
            { rows: [["এলাকা"], ["ফুলবাড়িয়া"], ["৪,০০০"]] });

        // the reply may already be parsed JSON, or OpenAI-shaped; <think> blocks stripped
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: { rows: [["A"], ["1"]] } } }] }))), { rows: [["A"], ["1"]] });
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { choices: [{ message: { content: "<think>hmm</think>{\"rows\":[[\"A\"]]}" } }] } }] }))), { rows: [["A"]] });

        // normalized: numbers and nulls to strings, ragged rows padded, empty rows dropped, caps applied
        const messy = { rows: [["Name", "Qty", "Area"], ["Karim", 4000, null], [], ["", " ", ""], ["Rahim"], ["  Salma  ", "x".repeat(250), "c", "extra"]] };
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: messy } }] }))),
            { rows: [["Name", "Qty", "Area", ""], ["Karim", "4000", "", ""], ["Rahim", "", "", ""], ["Salma", "x".repeat(200), "c", "extra"]] });
        const huge = { rows: Array.from({ length: 80 }, (_, i) => Array.from({ length: 15 }, (_, j) => `${i}.${j}`)) };
        const capped = await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: huge } }] })));
        assert.equal(capped.rows.length, VISION_CAPS.rows);
        assert.ok(capped.rows.every((r) => r.length === VISION_CAPS.cols));
        assert.deepEqual(VISION_CAPS, { rows: 60, cols: 12, cellChars: 200, imageChars: 1_500_000 });
        // no table: empty rows, not an error
        assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [{ result: { response: "{\"rows\":[]}" } }] }))), { rows: [] });

        // fallback: provider error, network error or unusable output on the first model -> second model
        for (const first of [{ status: 500 }, { throws: true }, { result: { response: "{\"rows\":[\"a,b\",\"c,d\"]}" } }, { result: { response: "sorry, no JSON" } }] as Reply[]) {
            seen.length = 0;
            assert.deepEqual(await callVisionTable(JPEG, undefined, o(cf({ [m1]: [first], [m2]: [{ result: { response: "{\"rows\":[[\"ok\"]]}" } }] }))), { rows: [["ok"]] });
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

        // hint headers: the model is told the columns; the result has exactly those columns, headers first
        seen.length = 0;
        const headers = ["Farm Name", "Birds", "Generator"];
        const filled = await callVisionTable(JPEG, { headers }, o(cf({ [m1]: [{ result: { response: { rows: [["farm name", "birds", "generator"], ["Jelly", "6,000", "yes", "stray"], ["Akin", "1,400"]] } } }] })));
        assert.deepEqual(filled, { rows: [headers, ["Jelly", "6,000", "yes"], ["Akin", "1,400", ""]] });
        assert.match(seen[0].body.messages.at(-1).content.find((c: any) => c.type === "text").text, /"Farm Name","Birds","Generator"/);
        // model left the header row out: headers are put in front, no data row lost
        assert.deepEqual(await callVisionTable(JPEG, { headers: ["A", "B"] }, o(cf({ [m1]: [{ result: { response: { rows: [["1", "2"]] } } }] }))), { rows: [["A", "B"], ["1", "2"]] });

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
    console.log("ai presentation helpers: all assertions passed");
})().catch((e) => { console.error(e); process.exit(1); });
