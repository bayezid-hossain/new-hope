// Numbers in model output: 1,234 / 1234 / 12.5 / 12.5% / 33x (sign ignored). [P1]-style phone tokens are not numbers.
const NUM = /\d[\d,]*(?:\.\d+)?(?:%|x(?![\p{L}\p{N}]))?/giu;
const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const toAscii = (s: string) => s.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));

type Unit = "" | "%" | "x";
type Tok = { value: number; decimals: number; unit: Unit };
const parseTok = (raw: string): Tok | null => {
    const last = raw.slice(-1).toLowerCase();
    const unit: Unit = last === "%" ? "%" : last === "x" ? "x" : "";
    const clean = raw.replace(/[,%xX]/g, "");
    const value = Number(clean);
    if (!Number.isFinite(value)) return null;
    return { value, decimals: clean.includes(".") ? clean.split(".")[1].length : 0, unit };
};

/** All numbers found in a string (Bangla digits included). */
export const numbersIn = (s: string): string[] => toAscii(s).replace(/\[P\d+\]/g, " ").match(NUM) ?? [];

// `x` written with t's decimals reads as t (1.4567 -> 1.46, 123.85 -> 124).
const roundsTo = (x: number, t: Tok) => Math.abs(x - t.value) <= 0.5 * 10 ** -t.decimals + 1e-9;
// Plain numbers: rounding to fewer decimals only for values >= 10 (123.85 -> 124). Small values (FCR, weight) must
// match to 2 decimals (1.4567 -> 1.46 or 1.457, but never 1.46 -> 1.5). Percentages and multipliers round normally.
const near = (x: number, t: Tok) => (t.unit !== "" || Math.abs(x) >= 10 ? roundsTo(x, t) : Math.abs(x - t.value) <= 0.005 + 1e-9);

type Known = { value: number; decimals: number }[];
const MAX_DERIVED_DECIMALS = 2;

function grounded(t: Tok, known: Known, extra: { years: number[]; maxInt: number }): boolean {
    // 1. an input number, or a rounding of one
    if (known.some((k) => near(k.value, t))) return true;
    // 2. 100, the deck's years and small counts (Top 5, 12 months) — as plain numbers only, never as "7%"
    if (t.decimals === 0 && t.value === 100 && t.unit !== "x") return true;
    if (t.unit === "" && t.decimals === 0 && (extra.years.includes(t.value) || (t.value >= 1 && t.value <= extra.maxInt))) return true;
    // 3. derived from input numbers, shown with at most 2 decimals
    if (t.decimals > MAX_DERIVED_DECIMALS) return false;
    if (t.unit === "%") {
        // complement of a percentage (survival 95.12 -> mortality 4.88), no more decimals than the input
        if (known.some((p) => p.value >= 0 && p.value <= 100 && t.decimals <= Math.max(p.decimals, 0) && roundsTo(100 - p.value, t))) return true;
    }
    for (const a of known) for (const b of known) {
        if (a === b || a.value === b.value) continue;
        if (t.unit === "%" && b.value !== 0) {
            // share (1200 of 40000 = 3%) or change (40000 -> 50000 = 25%)
            if (roundsTo((a.value / b.value) * 100, t) || roundsTo(Math.abs((a.value - b.value) / b.value) * 100, t)) return true;
        } else if (t.unit === "x" && b.value !== 0) {
            if (roundsTo(a.value / b.value, t)) return true; // 40000 / 1200 = 33x
        } else if (t.unit === "") {
            // a difference that is a real gap (>= 1% of the larger number), no more decimals than its inputs
            const d = Math.abs(a.value - b.value);
            if (d >= 0.01 * Math.max(Math.abs(a.value), Math.abs(b.value)) && t.decimals <= Math.max(a.decimals, b.decimals) && near(d, t)) return true;
        }
    }
    return false;
}

export type GroundingInput = {
    /** Every number the slide gave the model (see slideNumbers). */
    numbers: string[];
    /** Years a bullet may name without them being in the data (the deck / request year and the one before). */
    years?: number[];
    /** Rows or categories on the slide: plain integers 1..max(12, count) are allowed ("Top 5", "12 months"). */
    count?: number;
};

/**
 * Keeps bullets whose every number (in the text and in the model's own `numbers` list) is an input number,
 * a rounding of one, 100, a year, a small count, or a simple derivation of input numbers:
 * share or percent change (only for "%" numbers), ratio (only for "x" multipliers), difference (plain numbers,
 * at least 1% of the larger operand) and 100 - p (percentages).
 */
export function keepGroundedBullets<B extends { text: string; numbers?: string[] }>(bullets: B[], input: GroundingInput): B[] {
    const byValue = new Map<number, number>();
    for (const t of input.numbers.flatMap(numbersIn).map(parseTok)) {
        if (t) byValue.set(t.value, Math.max(byValue.get(t.value) ?? 0, t.decimals));
    }
    const known: Known = [...byValue].map(([value, decimals]) => ({ value, decimals }));
    const extra = { years: input.years ?? [], maxInt: Math.max(12, input.count ?? 0) };
    return bullets.filter((b) => {
        const textToks = numbersIn(b.text).map(parseTok);
        // the model's list may repeat a text number without its unit ("3" for "3%"): those are checked via the text
        const listToks = (b.numbers ?? []).flatMap(numbersIn).map(parseTok)
            .filter((t) => !(t && textToks.some((x) => x && x.value === t.value)));
        return [...textToks, ...listToks].every((t) => t !== null && grounded(t, known, extra));
    });
}

const cellNumber = (c: string): number | null => {
    const t = toAscii(c).replace(/[,\s%৳]|BDT|Pcs|Ton/gi, "");
    return /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : null;
};
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

export type InsightSlideData = {
    title: string;
    categories?: string[];
    series?: { name: string; values: (number | null)[] }[];
    rows?: string[][];
};

/** Every number a slide gives the model, plus series and column totals and averages (models often quote them). */
export function slideNumbers(s: InsightSlideData): string[] {
    const out: string[] = [...numbersIn(s.title), ...(s.categories ?? []).flatMap(numbersIn)];
    const addStats = (xs: number[]) => {
        if (xs.length < 2) return;
        out.push(String(sum(xs)), String(sum(xs) / xs.length));
    };
    for (const se of s.series ?? []) {
        const vals = se.values.filter((v): v is number => v !== null);
        out.push(...numbersIn(se.name), ...vals.map(String));
        addStats(vals);
    }
    const rows = s.rows ?? [];
    for (const r of rows) for (const c of r) out.push(...numbersIn(c));
    const cols = Math.max(0, ...rows.map((r) => r.length));
    for (let j = 0; j < cols; j++) {
        addStats(rows.slice(1).map((r) => cellNumber(r[j] ?? "")).filter((v): v is number => v !== null));
    }
    return out;
}
