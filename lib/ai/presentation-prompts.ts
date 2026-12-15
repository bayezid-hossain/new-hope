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

// ---------- beautify ----------

/** System prompt for the beautify design pass: small layout / text actions on one slide, never new facts. */
export function beautifySystem(lang: Lang, icons: string): string {
    return [
        "You are a presentation designer polishing one slide of a poultry contract-farming officer's monthly review deck (16:9; rects are [x, y, w, h] on a 1280 x 720 canvas unless size says otherwise).",
        "Good slides: one clear message; short text (a paragraph over about 35 words is too long: shorten it, or make 3-5 bullets when it lists several facts or steps); the key figure or word stands out; trends over months as a line chart, comparisons between items as a bar chart; related text grouped on a card; an icon only next to a short text block (one or two lines) where it helps the eye.",
        "Never change, round, add or drop a number, a name (farm, person, company, place), a unit (Pcs, Ton, BDT, %, kg) or a term like DOC, FCR, CP, ACI. Copy them exactly. Keep tokens like [P1] exactly (they stand for phone numbers).",
        "Bullets from a numbered list may leave out the list numbers (1., 2.) but keep every other number. Bullets cover every line of the text; keep line labels such as \"January:\" at the start of their bullet. Never write placeholders such as (issue) or [name].",
        "A text slide (one title and one body) shown in its first, plain layout looks better in another of its variants (a card, or the title on the left): include a layout action for it.",
        "Keep each text in its own language; do not translate." + (lang === "bn" ? " The officer works in Bangla (বাংলা)." : ""),
        "Leave locked elements, images, tables and the logo alone (only text and chart elements take actions; a layout applies to the whole slide).",
        "Return at most 6 actions, the most useful first; fewer when the slide is already good, and none ([]) when nothing helps.",
        "When the slide has a \"list\" (its list items), the app rebuilds it as an infographic of numbered cards: return \"redesign\" with one entry per list item, in the same order. Heading: 2-4 words taken from that item (e.g. \"Motivate farmers\"). Text: the item itself with only obvious spelling, spacing and punctuation fixed (\"Full fill\" -> \"Fulfil\", \"every farms\" -> \"every farm\", \"target .\" -> \"target.\"); same words and meaning, every number and name kept, nothing added; no list number. Icon: the one that matches the item. Layout: \"grid\" (icon cards) for goals, tasks or points; \"steps\" for an ordered process of up to 5 items; \"timeline\" for dated or monthly items (up to 6). Actions may then be [].",
        "When the slide has \"sentences\" (a paragraph slide), the app can show one of them as a large quote: return \"keySentence\" with the ONE most important sentence (the main message, a target or a key number), copied exactly, character for character, from \"sentences\". Never shorten, merge, reword or translate it.",
        `Icons: ${icons}.`,
        "Reply with JSON only, exactly in the requested shape.",
    ].join("\n");
}

export const beautifyUser = (slide: unknown) =>
    [
        (slide as { list?: unknown[] } | null)?.list?.length
            ? 'Shape: {"actions":[ ... ],"redesign":{ ... }} ("redesign" is a top-level key next to "actions", not an action) where each action is one of:'
            : (slide as { sentences?: unknown[] } | null)?.sentences?.length
                ? 'Shape: {"actions":[ ... ],"keySentence":string} ("keySentence" is a top-level key next to "actions", not an action) where each action is one of:'
                : 'Shape: {"actions":[ ... ]} where each action is one of:',
        '{"type":"layout","variant":<one of the slide\'s "variants", not the current "layout">}',
        '{"type":"emphasize","elementId":string,"words":[1-3 words or short phrases copied exactly from that text, e.g. the key number]}',
        '{"type":"shorten","elementId":string,"text":<the same message, shorter, every number and name kept>}',
        '{"type":"bullets","elementId":string,"items":[2-6 short bullets without bullet marks, every number and name of the text kept]}',
        '{"type":"chartType","elementId":string,"chartType":"bar"|"line"}',
        '{"type":"icon","elementId":string,"icon":<one icon name from the list>}',
        '{"type":"card","elementId":string}',
        "Use shorten or bullets on an element, not both.",
        ...((slide as { list?: unknown[] } | null)?.list?.length
            ? ['The slide has a "list": also return "redesign":{"layout":"grid"|"steps"|"timeline","items":[one per list item, same order: {"icon":<icon name>,"heading":<2-4 words from the item>,"text":<the item copy-edited: correct its spelling, grammar and spacing mistakes (e.g. "Full fill my Every Month Target" -> "Fulfil my every month target", "in every farms" -> "on every farm"); keep its words, numbers and names>}]}.']
            : []),
        ...((slide as { sentences?: unknown[] } | null)?.sentences?.length
            ? ['The slide has "sentences": also return "keySentence": the one most important sentence, copied exactly from "sentences" (same words, numbers and punctuation).']
            : []),
        `Slide: ${JSON.stringify(slide)}`,
    ].join("\n");
