// Headers that look like a phone-number column.
const PHONE_HEAD = /mobile|phone|contact|cell|ফোন|মোবাইল/i;
// 10 or more digits, optionally separated by single spaces or hyphens (phone numbers, account numbers).
const LONG_DIGITS = /\+?\d(?:[\s-]?\d){9,}/g;

export const redactText = (s: string) => s.replace(LONG_DIGITS, "[number]");

/** Removes phone-number columns (by header row) and masks long digit runs in every cell. */
export function redactRows(rows: string[][]): string[][] {
    if (!rows.length) return rows;
    const drop = new Set(rows[0].map((h, i) => (PHONE_HEAD.test(h) ? i : -1)).filter((i) => i >= 0));
    return rows.map((r) => r.filter((_, i) => !drop.has(i)).map(redactText));
}
