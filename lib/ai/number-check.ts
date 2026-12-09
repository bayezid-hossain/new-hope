// Numbers in model output: 1,234 / 1234 / 12.5 / 12.5% (sign ignored).
const NUM = /\d[\d,]*(?:\.\d+)?%?/g;
const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const toAscii = (s: string) => s.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));

type Tok = { value: number; decimals: number };
const parseTok = (raw: string): Tok | null => {
    const clean = raw.replace(/[,%]/g, "");
    const value = Number(clean);
    if (!Number.isFinite(value)) return null;
    return { value, decimals: clean.includes(".") ? clean.split(".")[1].length : 0 };
};

/** All numbers found in a string (Bangla digits included). */
export const numbersIn = (s: string): string[] => toAscii(s).match(NUM) ?? [];

// `v` written with `d` decimals is a fair rounding of `x`.
const roundsTo = (x: number, t: Tok) => Math.abs(x - t.value) <= 0.5 * 10 ** -t.decimals + 1e-9;

function grounded(t: Tok, known: number[]): boolean {
    for (const k of known) {
        if (k === t.value) return true;
        // rounded copy of an input number (1.4567 -> 1.46, 123.85 -> 124), not 1.46 -> 1
        if ((t.decimals > 0 || Math.abs(k) >= 10) && roundsTo(k, t)) return true;
    }
    // derived from two input numbers: a / b as a percentage, change a vs b in percent, or a difference
    for (const a of known) for (const b of known) {
        if (a === b) continue;
        if (b !== 0 && (roundsTo((a / b) * 100, t) || roundsTo(Math.abs((a - b) / b) * 100, t))) return true;
        if (roundsTo(Math.abs(a - b), t)) return true;
    }
    return false;
}

/**
 * Keeps bullets whose every number (in the text and in the model's own `numbers` list) is an input number,
 * a rounding of one, or a simple ratio / percent change / difference of two input numbers.
 */
export function keepGroundedBullets<B extends { text: string; numbers?: string[] }>(bullets: B[], input: { numbers: string[] }): B[] {
    const known = [...new Set(input.numbers.flatMap(numbersIn).map(parseTok).filter((t): t is Tok => !!t).map((t) => t.value))];
    return bullets.filter((b) => {
        const toks = [...numbersIn(b.text), ...(b.numbers ?? []).flatMap(numbersIn)].map(parseTok);
        return toks.every((t) => t !== null && grounded(t, known));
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
