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

// ---------- voice to slide ----------

const VOICE_SHAPES = {
    bullets: 'Shape: {"bullets":string[]} with 2-6 short bullets (about 12 words each).',
    rows: 'Shape: {"rows":string[][]}: the first row is the header row, then one row per item mentioned (a farm, a person, a day...).',
    pairs: 'Shape: {"pairs":[{"problem":string,"solution":string}]}: one pair per problem mentioned, with the solution said for it ("" if none was said).',
} as const;
export type VoiceTarget = keyof typeof VOICE_SHAPES;

export const voiceUser = (target: VoiceTarget, transcript: string, headers?: string[]) =>
    [
        "Turn this spoken note (speech-to-text: it may have filler words, repeats and recognition mistakes) into slide content.",
        "Use only what was said. Never add a fact, name or number that was not said. Write spoken numbers as digits (\"four thousand\" or \"চার হাজার\" -> 4000).",
        KEEP_TOKENS,
        VOICE_SHAPES[target],
        target === "rows" && headers?.length
            ? `Use exactly these columns, in this order, as the header row: ${JSON.stringify(headers)}. Every row has ${headers.length} cells; "" when a value was not said.`
            : "",
        `Transcript: ${JSON.stringify(transcript)}`,
    ].filter(Boolean).join(" ");

// ---------- infographic ----------

/** System prompt for infographics: general poultry guidance, not the officer's data. */
export function infographicSystem(orgName: string, lang: Lang): string {
    return [
        `You make one-slide infographics for a poultry contract-farming officer of ${orgName.trim() || "the company"} in Bangladesh, to show to farmers and managers.`,
        "Content must be practical and correct for broiler and layer farms in Bangladesh (climate, seasons, common breeds, local practice).",
        "No invented statistics: no percentages, prices, survey figures or results. Use a number only when it is commonly accepted guidance (for example brooding temperature by week, vaccination day, stocking density), or when the officer's context gives it.",
        "Short text: headings of 2-4 words, one sentence per body.",
        lang === "bn" ? "Write in Bangla (বাংলা); keep units (°C, %, kg) and names like DOC, FCR, ND, IB, IBD, Gumboro as usually written." : "Write in English.",
        "Reply with JSON only, exactly in the requested shape.",
    ].join("\n");
}
