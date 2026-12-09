import { isCloudflareDailyLimit, sharedLimit } from "./vision-table";

const FLUX_MODEL = "@cf/black-forest-labs/flux-1-schnell";

/**
 * Cloudflare Workers AI FLUX.1 schnell. Returns the base64 JPEG. Cloudflare's daily allocation used up throws
 * TOO_MANY_REQUESTS AI_SHARED_LIMIT; any other failure throws Error("AI_BUSY").
 */
export async function generateFluxImage(
    prompt: string,
    o: { accountId: string; token: string; fetch?: typeof fetch; steps?: number; timeoutMs?: number },
): Promise<string> {
    const f = o.fetch ?? fetch;
    let res: any;
    try {
        res = await f(`https://api.cloudflare.com/client/v4/accounts/${o.accountId}/ai/run/${FLUX_MODEL}`, {
            method: "POST",
            headers: { Authorization: `Bearer ${o.token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ prompt, steps: o.steps ?? 4 }),
            signal: AbortSignal.timeout(o.timeoutMs ?? 30000),
        });
    } catch (e) {
        console.warn("[ai] flux request failed:", (e as any)?.message ?? e);
        throw new Error("AI_BUSY");
    }
    const j = await res.json().catch(() => null);
    if (!res.ok || !j?.success || !j?.result?.image) {
        console.warn("[ai] flux error:", res.status, JSON.stringify(j?.errors ?? null));
        if (!res.ok && isCloudflareDailyLimit(res.status, Number(j?.errors?.[0]?.code) || 0)) throw sharedLimit();
        throw new Error("AI_BUSY");
    }
    return j.result.image as string;
}
