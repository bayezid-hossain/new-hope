export type Lang = "en" | "bn";

/** System prompt for every presentation AI action. The organization name comes from the officer's membership. */
export function systemPrompt(orgName: string, lang: Lang): string {
    return [
        `You write slides for a poultry contract-farming officer of ${orgName.trim() || "the company"} in Bangladesh, for the monthly review.`,
        "Use only the numbers given. Never invent a number. If data is missing, say so in a few words.",
        "Bullets: about 12 words, 2-3 per slide. Keep units (Pcs, Ton, BDT, %). Keep names like CP, ACI, DOC, FCR as written.",
        lang === "bn" ? "Write in Bangla (বাংলা), keeping numbers and the names above in English." : "Write in English.",
        "Reply with JSON only, exactly in the requested shape.",
    ].join("\n");
}

const STYLE = { photo: "realistic photo", illustration: "clean flat illustration", icon: "simple flat icon, plain background" } as const;
export type ImageStyle = keyof typeof STYLE;

export function imagePrompt(desc: string, style: ImageStyle, shape: "slide" | "card"): string {
    return `${desc.trim()}. ${STYLE[style]}, poultry farm, Bangladesh, clean, professional, ${shape === "slide" ? "wide 16:9 composition" : "centered subject"}, no text, no letters, no watermark.`;
}

export const insightsUser = (slides: unknown) =>
    `For each slide write 2-3 insight bullets. In "numbers" list every number the bullet uses, exactly as written in the bullet. Shape: {"slides":[{"slideId":string,"bullets":[{"text":string,"numbers":string[]}]}]}. Slides: ${JSON.stringify(slides)}`;

// Phone numbers are sent as [P1], [P2]... and put back by the server.
const KEEP_TOKENS = "Copy tokens like [P1] or [P2] exactly as written (they stand for phone numbers).";

export const draftUser = (facts: unknown, slides: unknown) =>
    `Draft these slides from the facts. Keep the officer's existing lines and rows, improve them, add what is missing. ${KEEP_TOKENS} Shape: {"slides":[{"slideId":string,"text"?:string,"rows"?:string[][]}]}. Facts: ${JSON.stringify(facts)}. Slides: ${JSON.stringify(slides)}`;

export const rewriteUser = (mode: string, instruction: string | undefined, payload: unknown) =>
    `Rewrite (${mode}${instruction ? `: ${instruction}` : ""}). Keep every number and name unchanged. ${KEEP_TOKENS} Shape: {"text"?:string,"rows"?:string[][]}. Input: ${JSON.stringify(payload)}`;
