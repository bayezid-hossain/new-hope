// Pure Money info maths. No DB, no dates beyond comparison. All amounts are numbers (taka).
export type Purpose = "broiler_sale" | "security_money" | "deposit";

export type LedgerSale = { saleEventId: string; saleDate: Date; kg: number; amount: number; saleType: string };

export type LedgerEntry = {
    id: string;
    purpose: Purpose;
    entryDate: Date;
    status: "active" | "reverted";
    amount: number | null;          // security_money and deposit
    sales: LedgerSale[];            // broiler_sale only
    orderNo: string | null;
    bankCode: string | null;        // null on broiler_sale entries made after the redesign
    fromBankCode: string | null;
    bankNote: string | null;
    bankCharge: number | null;
    branchName: string | null;
    note: string | null;
    revertReason: string | null;
    revertedAmount: number | null;
    createdAt: Date;
};

type Num = string | number | null | undefined;
const n = (v: Num) => (v === null || v === undefined || v === "" ? 0 : Number(v));

/** kg and amount of a sale: its selected report if any, else the sale event's own totals. */
export function saleValue(event: { totalWeight: Num; totalAmount: Num }, selectedReport: { totalWeight: Num; totalAmount: Num } | null) {
    const src = selectedReport ?? event;
    return { kg: n(src.totalWeight), amount: n(src.totalAmount) };
}

/** Display amount (always positive). Reverted entries show their frozen amount. */
export function entryAmount(e: LedgerEntry): number {
    if (e.status === "reverted") return e.revertedAmount ?? 0;
    if (e.purpose === "broiler_sale") return e.sales.reduce((s, x) => s + x.amount, 0);
    return e.amount ?? 0;
}

/** Effect on the balance: broiler +, security and deposit −, reverted 0. */
export function signedAmount(e: LedgerEntry): number {
    if (e.status === "reverted") return 0;
    const a = entryAmount(e);
    return e.purpose === "broiler_sale" ? a : -a;
}

const chrono = (a: LedgerEntry, b: LedgerEntry) =>
    a.entryDate.getTime() - b.entryDate.getTime() || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

/** Balance plus each entry's balance-after, rows newest first. */
export function computeLedger(openingBalance: number, entries: LedgerEntry[]) {
    let bal = openingBalance;
    const asc = [...entries].sort(chrono).map((entry) => {
        bal += signedAmount(entry);
        return { entry, amount: entryAmount(entry), balanceAfter: bal };
    });
    return { balance: bal, rows: asc.reverse() };
}

/** DOC the farmer can still ask for: |balance| ÷ DOC price, only when in advance. */
export function canAskDoc(balance: number, docPrice: number | null | undefined): number | null {
    if (balance >= 0 || !docPrice || docPrice <= 0) return null;
    return Math.floor(-balance / docPrice);
}

export type StatementRow = {
    date: Date;
    type: "Invoice" | "Receipt";
    orderNo: string | null;
    description: string | null;     // Invoice: sale type (unused by the app). Receipt: null. App builds both from bank codes
    bankCode: string | null;
    fromBankCode: string | null;
    kg: number | null;
    amount: number;                 // Invoice +, Receipt −
    balance: number;
};

/** Officers are in Asia/Dhaka (UTC+6, no DST): statement periods are Dhaka calendar days. */
const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const dhakaParts = (d: Date) => { const x = new Date(d.getTime() + DHAKA_OFFSET_MS); return [x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate()] as const; };
const dhakaDayStart = (d: Date) => { const [y, m, day] = dhakaParts(d); return new Date(Date.UTC(y, m, day) - DHAKA_OFFSET_MS); };
const dhakaDayEnd = (d: Date) => { const [y, m, day] = dhakaParts(d); return new Date(Date.UTC(y, m, day, 23, 59, 59, 999) - DHAKA_OFFSET_MS); };

/** Statement for [from, to]: opening roll-up, one Invoice per sale, one Receipt per security or deposit entry. Reverted excluded. */
export function buildStatement(input: { openingBalance: number; entries: LedgerEntry[]; from: Date; to: Date }) {
    const from = dhakaDayStart(input.from);
    const to = dhakaDayEnd(input.to);
    const active = input.entries.filter((e) => e.status === "active").sort(chrono);
    let opening = input.openingBalance;
    for (const e of active) if (e.entryDate < from) opening += signedAmount(e);
    let bal = opening;
    let totalKg = 0;
    const rows: StatementRow[] = [];
    for (const e of active) {
        if (e.entryDate < from || e.entryDate > to) continue;
        if (e.purpose === "broiler_sale") {
            for (const s of e.sales) {
                bal += s.amount;
                totalKg += s.kg;
                rows.push({ date: e.entryDate, type: "Invoice", orderNo: e.orderNo, description: s.saleType, bankCode: e.bankCode, fromBankCode: e.fromBankCode, kg: s.kg, amount: s.amount, balance: bal });
            }
        } else {
            const a = e.amount ?? 0;
            bal -= a;
            rows.push({ date: e.entryDate, type: "Receipt", orderNo: null, description: null, bankCode: e.bankCode, fromBankCode: e.fromBankCode, kg: null, amount: -a, balance: bal });
        }
    }
    return { opening, rows, totalKg, closing: bal };
}
