import { z } from "zod";

/**
 * Icons an infographic may use. Every name is a lucide-react-native icon (checked against 0.574): the app renders them
 * by name. alert-triangle and check-circle are lucide's long-standing aliases (exports AlertTriangle, CheckCircle) of
 * triangle-alert and circle-check-big.
 */
export const INFOGRAPHIC_ICONS = [
    "thermometer", "fan", "droplets", "wheat", "shield-check", "stethoscope", "bug", "sun", "cloud-rain", "snowflake",
    "warehouse", "truck", "clipboard-list", "calendar", "trending-up", "trending-down", "users", "egg", "bird",
    "heart-pulse", "syringe", "spray-can", "lightbulb", "alert-triangle", "check-circle",
] as const;
export type InfographicIcon = (typeof INFOGRAPHIC_ICONS)[number];
export const INFOGRAPHIC_LAYOUTS = ["cycle", "steps", "tableCards", "comparison", "timeline"] as const;
export type InfographicLayout = (typeof INFOGRAPHIC_LAYOUTS)[number];

/** Text caps (chars). Longer model text is cut at a word boundary, not refused. */
export const INFOGRAPHIC_CAPS = { title: 80, subtitle: 120, centre: 30, footer: 160, heading: 40, body: 120, point: 80, cell: 60, tableRows: 8, tableCols: 4 };

// Names the model tends to use instead of the listed ones.
const ICON_ALIASES: Record<string, InfographicIcon> = {
    "triangle-alert": "alert-triangle", warning: "alert-triangle", alert: "alert-triangle", "circle-check": "check-circle",
    "circle-check-big": "check-circle", check: "check-circle", temperature: "thermometer", water: "droplets", droplet: "droplets",
    feed: "wheat", vaccine: "syringe", vaccination: "syringe", disinfect: "spray-can", spray: "spray-can", chicken: "bird",
    hen: "bird", chick: "bird", heat: "sun", cold: "snowflake", winter: "snowflake", rain: "cloud-rain", shed: "warehouse",
    house: "warehouse", health: "heart-pulse", doctor: "stethoscope", vet: "stethoscope", record: "clipboard-list",
    records: "clipboard-list", date: "calendar", growth: "trending-up", people: "users", idea: "lightbulb", tip: "lightbulb",
    biosecurity: "shield-check", ventilation: "fan",
};
const ICON_SET = new Set<string>(INFOGRAPHIC_ICONS);

/** Any icon outside the list becomes a listed one (an alias, else lightbulb): the app only ever gets listed names. */
export function normalizeIcon(v: unknown): InfographicIcon {
    const s = String(v ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/^lucide-/, "").replace(/-icon$/, "");
    if (ICON_SET.has(s)) return s as InfographicIcon;
    return ICON_ALIASES[s] ?? "lightbulb";
}

/** Trims, joins whitespace, cuts at a word boundary within `max` chars. */
export function clipText(s: string, max: number): string {
    const t = s.normalize("NFC").replace(/\s+/g, " ").trim();
    if (t.length <= max) return t;
    const cut = t.slice(0, max);
    const at = cut.lastIndexOf(" ");
    return (at > max * 0.5 ? cut.slice(0, at) : cut).replace(/[\s,;:–-]+$/, "").trim();
}

// ---------- model output: lenient on length and icon names, strict on shape and counts ----------

const text = (max: number) => z.union([z.string(), z.number()]).transform((v) => clipText(String(v), max)).pipe(z.string().min(1));
const optText = (max: number) =>
    z.union([z.string(), z.number(), z.null()]).optional().transform((v) => (v === null || v === undefined ? undefined : clipText(String(v), max) || undefined));
const icon = z.unknown().transform(normalizeIcon);
const item = z.object({ heading: text(INFOGRAPHIC_CAPS.heading), body: text(INFOGRAPHIC_CAPS.body), icon });
const column = z.object({
    heading: text(INFOGRAPHIC_CAPS.heading),
    body: optText(INFOGRAPHIC_CAPS.body),
    icon,
    points: z.array(text(INFOGRAPHIC_CAPS.point)).min(1).transform((a) => a.slice(0, 5)),
});
/** Between min and max items: fewer fails (the model is asked again), more are cut. */
const items = <T extends z.ZodTypeAny>(of: T, min: number, max: number) => z.array(of).min(min).transform((a) => a.slice(0, max));
const cell = z.union([z.string(), z.number(), z.null()]).transform((v) => clipText(v === null ? "" : String(v), INFOGRAPHIC_CAPS.cell));
const table = z
    .array(z.array(cell))
    .transform((rows) => {
        const r = rows.map((x) => x.slice(0, INFOGRAPHIC_CAPS.tableCols)).filter((x) => x.some((c) => c !== "")).slice(0, INFOGRAPHIC_CAPS.tableRows);
        const w = Math.max(0, ...r.map((x) => x.length));
        return r.map((x) => [...x, ...Array(w - x.length).fill("")]);
    })
    .pipe(z.array(z.array(z.string())).min(2).refine((r) => r[0].length >= 2, "at least 2 columns"));

const head = {
    title: text(INFOGRAPHIC_CAPS.title),
    subtitle: optText(INFOGRAPHIC_CAPS.subtitle),
    footer: optText(INFOGRAPHIC_CAPS.footer),
};

/** One schema per layout. cycle: exactly 5 items around a centre; steps: 3-5; timeline: 3-6; comparison: 2-3 columns of 1-5 points; tableCards: 2-4 cards and a 2-8 row, 2-4 column table (header row first). */
export const LAYOUT_SCHEMAS = {
    cycle: z.object({ layout: z.literal("cycle"), ...head, centre: optText(INFOGRAPHIC_CAPS.centre), items: items(item, 5, 5) }),
    steps: z.object({ layout: z.literal("steps"), ...head, items: items(item, 3, 5) }),
    timeline: z.object({ layout: z.literal("timeline"), ...head, items: items(item, 3, 6) }),
    comparison: z.object({ layout: z.literal("comparison"), ...head, items: items(column, 2, 3) }),
    tableCards: z.object({ layout: z.literal("tableCards"), ...head, items: items(item, 2, 4), table }),
};

export const infographicSchema = z.discriminatedUnion("layout", [
    LAYOUT_SCHEMAS.cycle, LAYOUT_SCHEMAS.steps, LAYOUT_SCHEMAS.timeline, LAYOUT_SCHEMAS.comparison, LAYOUT_SCHEMAS.tableCards,
]);
export type Infographic = z.output<typeof infographicSchema>;

/** The schema the reply must match: the requested layout only, or any layout. */
export const infographicSchemaFor = (layout?: InfographicLayout) => (layout ? LAYOUT_SCHEMAS[layout] : infographicSchema);

const SHAPES: Record<InfographicLayout, string> = {
    cycle: '{"layout":"cycle","title":string,"subtitle"?:string,"centre":string (1-3 words in the middle of the cycle),"items":[exactly 5 x {"heading":string,"body":string,"icon":Icon}],"footer"?:string}',
    steps: '{"layout":"steps","title":string,"subtitle"?:string,"items":[3-5 x {"heading":string,"body":string,"icon":Icon}] in order,"footer"?:string}',
    timeline: '{"layout":"timeline","title":string,"subtitle"?:string,"items":[3-6 x {"heading":string (the time, e.g. "Day 1-7" or "Week 2"),"body":string,"icon":Icon}],"footer"?:string}',
    comparison: '{"layout":"comparison","title":string,"subtitle"?:string,"items":[2-3 columns x {"heading":string,"icon":Icon,"points":[1-5 short strings]}],"footer"?:string}',
    tableCards: '{"layout":"tableCards","title":string,"subtitle"?:string,"items":[2-4 x {"heading":string,"body":string,"icon":Icon}],"table":string[][] (header row first, at most 8 rows and 4 columns),"footer"?:string}',
};

export function infographicUser(topic: string, context: string | undefined, layout?: InfographicLayout): string {
    return [
        `Make an infographic about: ${JSON.stringify(topic)}.`,
        context ? `Officer's context (use it; it may name the season, month or the company's practice): ${JSON.stringify(context)}.` : "",
        layout
            ? `Layout: ${layout}. Shape: ${SHAPES[layout]}`
            : `Pick the layout that fits the topic best: cycle (a repeating routine), steps (a procedure in order), timeline (by day/week/month), comparison (2-3 options or do/don't), tableCards (key figures in a small table plus cards). Shapes: ${INFOGRAPHIC_LAYOUTS.map((l) => SHAPES[l]).join(" | ")}`,
        `Icon is one of: ${INFOGRAPHIC_ICONS.join(", ")}. Pick the icon that matches each item.`,
        `Headings at most ${INFOGRAPHIC_CAPS.heading} chars, bodies at most ${INFOGRAPHIC_CAPS.body} chars.`,
        "Phone numbers in the context appear as tokens like [P1]. Use one only where a phone number belongs, and copy the token exactly (e.g. [P1]); never change, translate or invent one.",
    ].filter(Boolean).join(" ");
}
