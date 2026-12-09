import type Groq from "groq-sdk";
import type { z } from "zod";

// Text models in order of preference (the ones the Groq key can use today).
export const TEXT_MODELS = ["openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b"];

export type Msg = { role: "system" | "user" | "assistant"; content: string };
export type GroqUsage = { model: string; promptTokens: number; completionTokens: number; totalTokens: number };

// gpt-oss reasons by default (tokens count against max_completion_tokens); keep it short.
// qwen3 reasons unless told not to.
const reasoningFor = (model: string) => (model.startsWith("qwen/") ? "none" : "low");

// Models sometimes wrap JSON in fences or leave a <think> block in the content.
const cleanJsonText = (s: string) =>
    s.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/^\s*```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();

/**
 * Calls Groq in JSON mode and validates the reply with `schema`.
 * API error or timeout: next model. Invalid JSON or schema mismatch: one retry on the same model, then next model.
 * All models failing throws Error("AI_BUSY").
 */
export async function callGroqJSON<S extends z.ZodTypeAny>(
    groq: Pick<Groq, "chat">,
    messages: Msg[],
    schema: S,
    opts: { maxTokens?: number; timeoutMs?: number; onUsage?: (u: GroqUsage) => void } = {},
): Promise<z.output<S>> {
    let last: unknown = null;
    for (const model of TEXT_MODELS) {
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const completion = await groq.chat.completions.create(
                    {
                        model,
                        messages,
                        temperature: 0.3,
                        max_completion_tokens: opts.maxTokens ?? 4096,
                        response_format: { type: "json_object" },
                        reasoning_effort: reasoningFor(model),
                        stream: false,
                    },
                    { timeout: opts.timeoutMs ?? 30000, maxRetries: 0 },
                );
                const u = completion.usage;
                if (u) opts.onUsage?.({ model, promptTokens: u.prompt_tokens, completionTokens: u.completion_tokens, totalTokens: u.total_tokens });
                const text = cleanJsonText(completion.choices?.[0]?.message?.content ?? "");
                let parsed: unknown;
                try { parsed = JSON.parse(text); } catch { last = new Error(`invalid JSON from ${model}`); continue; } // retry same model once
                const r = schema.safeParse(parsed);
                if (r.success) return r.data;
                last = r.error; // retry same model once
            } catch (e) {
                last = e;
                break; // API error or timeout: next model
            }
        }
    }
    console.warn("[ai] all models failed:", (last as any)?.message ?? last);
    throw new Error("AI_BUSY");
}
