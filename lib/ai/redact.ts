// Headers that name a phone-number column. Word-bounded so "Excellent", "Cancelled" or "Contact farming" stay.
export const PHONE_HEAD = /\b(mobile|phone|cell(\s*no)?|contact\s*(no|number))\b|ফোন|মোবাইল/i;

// Bangladesh phone numbers: optional +88 / 88 / 0088 prefix, then 01[3-9] and 8 more digits, with optional single
// space or hyphen separators (01712345678, +880 1712-345678, 017-1234-5678); or any unbroken run of 11+ digits.
// Matched on a copy with Bangla digits turned into ASCII (same length, so indexes line up with the original).
// Never inside a longer number or after a decimal point, so ranges (10000-20000), lists (1000 2000 3000), dates
// and long decimals (135.3333333333) are left alone.
const PHONE = /(?<![\d.])(?:(?:\+?88|0088)[ -]?)?0[ -]?1[3-9](?:[ -]?\d){8}(?![\d])|(?<![\d.])\+?\d{11,}(?![\d.])/g;
const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const toAscii = (s: string) => s.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));
const TOKEN = /\[P(\d+)\]/g;

export type Redactor = {
    /** Masks every phone number with an indexed token [P1], [P2]... (the same number always gets the same token). */
    text: (s: string) => string;
    rows: (rows: string[][]) => string[][];
    /** Masks every string inside a JSON-like value. Numbers, booleans and keys are left as they are. */
    deep: <T>(v: T) => T;
    /** Puts the original numbers back in place of their tokens. Unknown tokens are left as written. */
    restore: (s: string) => string;
    restoreRows: (rows: string[][]) => string[][];
};

export function createRedactor(): Redactor {
    const byNumber = new Map<string, string>();
    const byToken = new Map<string, string>();
    const text = (s: string) => {
        const ascii = toAscii(s);
        let out = "";
        let at = 0;
        for (const m of ascii.matchAll(PHONE)) {
            const original = s.slice(m.index!, m.index! + m[0].length);
            let token = byNumber.get(original);
            if (!token) {
                token = `[P${byNumber.size + 1}]`;
                byNumber.set(original, token);
                byToken.set(token, original);
            }
            out += s.slice(at, m.index!) + token;
            at = m.index! + m[0].length;
        }
        return out + s.slice(at);
    };
    const deep = <T>(v: T): T => {
        if (typeof v === "string") return text(v) as T;
        if (Array.isArray(v)) return v.map(deep) as T;
        if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) as T;
        return v;
    };
    const restore = (s: string) => s.replace(TOKEN, (t) => byToken.get(t) ?? t);
    return {
        text,
        rows: (rows) => rows.map((r) => r.map(text)),
        deep,
        restore,
        restoreRows: (rows) => rows.map((r) => r.map(restore)),
    };
}

/** Removes phone-number columns, found by the header row. */
export function dropPhoneColumns(rows: string[][]): string[][] {
    if (!rows.length) return rows;
    const drop = new Set(rows[0].map((h, i) => (PHONE_HEAD.test(h) ? i : -1)).filter((i) => i >= 0));
    return drop.size ? rows.map((r) => r.filter((_, i) => !drop.has(i))) : rows;
}
