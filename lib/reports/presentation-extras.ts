import { sql } from "drizzle-orm";
import { z } from "zod";

/**
 * Data for the presentation builder's automatic slides (spec 2026-12-14 "auto-fill and beautify", part 1), for one officer:
 * the farmers whose `officer_id` is the officer (as the other officer reports), visits they wrote (`created_by`).
 *
 * Months are Asia/Dhaka calendar months (UTC+6, no DST), like the AI quota day. Every by-month list has 12 entries (1..12).
 *
 * Feed delivered: stock_logs of type RESTOCK (older rows) and STOCK_ADDED (every current delivery path: manual and bulk
 * restock, bulk import, confirmed feed orders), positive amounts, by the log's created_at. Left out: opening balances
 * ("Initial Stock Assignment", type INITIAL), transfers between farms (feed moved, not sold), cycle close / reopen and
 * corrections. ADJUSTMENT rows that point at a delivery log (revert, amount fix) are netted into that delivery's month.
 * feed_orders is not used: it only covers deliveries made through an order (a confirmed order writes STOCK_ADDED rows,
 * which are counted here; un-confirming deletes them).
 */

type Db = { execute: (q: any) => Promise<any> };
const rowsOf = (r: any): any[] => (Array.isArray(r) ? r : r?.rows ?? []);

export const BAG_KG = 50;
export const EXTRAS_CAPS = { farmers: 1000, emptyFarmers: 300, problemsPerMonth: 4, problemChars: 60, farmersPerMonth: 100, customers: 20, text: 120, diseaseRows: 5000 };

const DHAKA_OFFSET_MS = 6 * 3600 * 1000;
/** The UTC instant at which a Dhaka calendar month starts (month 1-12; 13 = January of the next year). */
export const dhakaMonthStart = (year: number, month: number) => new Date(Date.UTC(year, month - 1, 1) - DHAKA_OFFSET_MS);
export const bagsToTons = (bags: number) => round((bags * BAG_KG) / 1000, 2);
const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
const clip = (s: unknown, n = EXTRAS_CAPS.text) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** A deleted farmer's name gets `_` + the first 4 chars of its id (upper case) to free the name; this takes it off. */
export const originalFarmerName = (name: string, id: string) => {
    const suffix = `_${id.slice(0, 4).toUpperCase()}`;
    return name.endsWith(suffix) ? name.slice(0, -suffix.length) : name;
};

// Words that mean "no problem" in a disease field.
const NO_PROBLEM = new Set(["none", "no", "nil", "n/a", "na", "no disease", "nothing", "normal", "ok", "good", "-", "--", "না", "নেই", "নাই", "কোনো রোগ নেই", "কোন রোগ নেই", "স্বাভাবিক"]);

/**
 * Problems of a month from the visits' disease text: split on commas (and ; / newline / Bangla danda), trimmed, de-duplicated
 * case-insensitively (the most used spelling kept), "none"-like entries dropped, most frequent first (ties: first seen), top 4.
 */
export function topProblems(texts: string[], max = EXTRAS_CAPS.problemsPerMonth): string[] {
    const byKey = new Map<string, { count: number; first: number; spellings: Map<string, number> }>();
    let i = 0;
    for (const t of texts) {
        for (const part of t.split(/[,;\n\r،।|]+/)) {
            const item = part.normalize("NFC").replace(/\s+/g, " ").replace(/^[\s\-•*.:]+|[\s.:;!-]+$/g, "").trim();
            if (!item) continue;
            const key = item.toLowerCase();
            if (NO_PROBLEM.has(key)) continue;
            const e = byKey.get(key) ?? { count: 0, first: i++, spellings: new Map() };
            e.count++;
            e.spellings.set(item, (e.spellings.get(item) ?? 0) + 1);
            byKey.set(key, e);
        }
    }
    return [...byKey.values()]
        .sort((a, b) => b.count - a.count || a.first - b.first)
        .slice(0, max)
        .map((e) => clip([...e.spellings].sort((a, b) => b[1] - a[1])[0][0], EXTRAS_CAPS.problemChars));
}

// ---------- output ----------

const month = z.number().int().min(1).max(12);
const nonneg = z.number().finite().min(0);
const farmerCap = z.object({ name: z.string().max(EXTRAS_CAPS.text), capacity: z.number().int().min(0) });

export const presentationExtrasSchema = z.object({
    feedSalesByMonth: z.array(z.object({ month, bags: nonneg, tons: nonneg })).length(12),
    farmCapacity: z.array(z.object({ farmerId: z.string(), capacity: z.number().int().min(0) })).max(EXTRAS_CAPS.farmers),
    emptyFarmers: z.array(z.object({
        farmerId: z.string(),
        name: z.string().max(EXTRAS_CAPS.text),
        location: z.string().max(EXTRAS_CAPS.text),
        capacity: z.number().int().min(0),
        lastCycleEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(), // Dhaka date; null: never had a cycle
        feedLeftTons: z.number().finite(),
        daysEmpty: z.number().int().min(0), // since lastCycleEnd, or since the farmer was added when null
    })).max(EXTRAS_CAPS.emptyFarmers),
    visitsByMonth: z.array(z.object({ month, visits: z.number().int().min(0), visitDays: z.number().int().min(0), avgPerDay: nonneg })).length(12),
    problemsByMonth: z.array(z.object({ month, items: z.array(z.string().max(EXTRAS_CAPS.problemChars)).max(EXTRAS_CAPS.problemsPerMonth) })).length(12),
    additions: z.array(z.object({ month, farmers: z.array(farmerCap).max(EXTRAS_CAPS.farmersPerMonth) })).length(12),
    cancellations: z.array(z.object({ month, farmers: z.array(farmerCap).max(EXTRAS_CAPS.farmersPerMonth) })).length(12),
    customers: z.array(z.object({
        party: z.string().max(EXTRAS_CAPS.text),
        location: z.string().max(EXTRAS_CAPS.text),
        birds: z.number().int().min(0),
        saleDays: z.number().int().min(1),
        perDay: z.number().int().min(0),
    })).max(EXTRAS_CAPS.customers),
});
export type PresentationExtras = z.infer<typeof presentationExtrasSchema>;
export const presentationExtrasInput = z.object({ year: z.number().int().min(2000).max(2100), month });

const months = () => Array.from({ length: 12 }, (_, i) => i + 1);

// ---------- queries ----------

/** Feed delivered per Dhaka month of `year`, in bags (deliveries net of their adjustments). */
export async function feedDeliveredByMonth(db: Db, officerId: string, year: number): Promise<Map<number, number>> {
    const from = dhakaMonthStart(year, 1).toISOString();
    const to = dhakaMonthStart(year, 13).toISOString();
    const r = rowsOf(await db.execute(sql`
        with base as (
            select l.id, l.amount::numeric as amt, l.created_at
            from stock_logs l
            join farmer f on f.id = l.farmer_id
            where f.officer_id = ${officerId}
              and l.type in ('RESTOCK', 'STOCK_ADDED')
              and coalesce(l.note, '') <> 'Initial Stock Assignment'
              and l.created_at >= ${from}::timestamptz and l.created_at < ${to}::timestamptz
        ), adj as (
            select a.reference_id, sum(a.amount::numeric) as amt
            from stock_logs a
            where a.type = 'ADJUSTMENT' and a.reference_id in (select id from base)
            group by a.reference_id
        )
        select extract(month from b.created_at at time zone 'Asia/Dhaka')::int as m,
               sum(b.amt + coalesce(adj.amt, 0))::float8 as bags
        from base b left join adj on adj.reference_id = b.id
        group by 1`));
    return new Map(r.map((x) => [Number(x.m), Math.max(0, Number(x.bags) || 0)]));
}

type FarmerRow = {
    id: string; name: string; location: string | null; status: string; main_stock: number; capacity: number;
    active_cycles: number; last_end: string | null; days_since_end: number | null; days_since_created: number;
    created_m: number | null; cancelled_m: number | null;
};

/** Every farmer of the officer with capacity, active-cycle count, last cycle end and add / delete month in `year`. */
async function farmersOf(db: Db, officerId: string, year: number, now: Date): Promise<FarmerRow[]> {
    const from = dhakaMonthStart(year, 1).toISOString();
    const to = dhakaMonthStart(year, 13).toISOString();
    const nowIso = now.toISOString();
    const r = rowsOf(await db.execute(sql`
        with mine as (select * from farmer where officer_id = ${officerId}),
        docs as (
            select farmer_id, doc, status from cycles where farmer_id in (select id from mine)
            union all
            select farmer_id, doc, status from cycle_history where farmer_id in (select id from mine)
        ),
        cap as (
            -- deleted cycles only count when the farmer has no other (a deleted farmer's history is marked deleted)
            select farmer_id, coalesce(max(doc) filter (where status <> 'deleted'), max(doc))::int as capacity
            from docs group by farmer_id
        ),
        act as (select farmer_id, count(*)::int as n from cycles where status = 'active' and farmer_id in (select id from mine) group by farmer_id),
        hist as (select farmer_id, max(end_date) as last_end from cycle_history where status <> 'deleted' and farmer_id in (select id from mine) group by farmer_id)
        select m.id, m.name, m.location, m.status, m.main_stock::float8 as main_stock,
               coalesce(cap.capacity, 0) as capacity,
               coalesce(act.n, 0) as active_cycles,
               to_char(hist.last_end at time zone 'Asia/Dhaka', 'YYYY-MM-DD') as last_end,
               ((${nowIso}::timestamptz at time zone 'Asia/Dhaka')::date - (hist.last_end at time zone 'Asia/Dhaka')::date) as days_since_end,
               ((${nowIso}::timestamptz at time zone 'Asia/Dhaka')::date - (m.created_at at time zone 'Asia/Dhaka')::date) as days_since_created,
               case when m.created_at >= ${from}::timestamptz and m.created_at < ${to}::timestamptz
                    then extract(month from m.created_at at time zone 'Asia/Dhaka')::int end as created_m,
               case when m.status = 'deleted'
                     and coalesce(m.deleted_at, m.updated_at) >= ${from}::timestamptz and coalesce(m.deleted_at, m.updated_at) < ${to}::timestamptz
                    then extract(month from coalesce(m.deleted_at, m.updated_at) at time zone 'Asia/Dhaka')::int end as cancelled_m
        from mine m
        left join cap on cap.farmer_id = m.id
        left join act on act.farmer_id = m.id
        left join hist on hist.farmer_id = m.id
        order by m.name`));
    return r.map((x) => ({
        ...x,
        main_stock: Number(x.main_stock) || 0,
        capacity: Number(x.capacity) || 0,
        active_cycles: Number(x.active_cycles) || 0,
        days_since_end: x.days_since_end === null ? null : Number(x.days_since_end),
        days_since_created: Number(x.days_since_created) || 0,
        created_m: x.created_m === null ? null : Number(x.created_m),
        cancelled_m: x.cancelled_m === null ? null : Number(x.cancelled_m),
    }));
}

/** Visits written by the officer per month of `year`: count and distinct visit days; and the disease texts per month. */
async function visitsOf(db: Db, officerId: string, year: number) {
    const from = `${year}-01-01`;
    const to = `${year}-12-31`;
    const [counts, diseases] = await Promise.all([
        db.execute(sql`
            select extract(month from visit_date)::int as m, count(*)::int as visits, count(distinct visit_date)::int as days
            from farmer_visit_reports
            where created_by = ${officerId} and visit_date between ${from}::date and ${to}::date
            group by 1`),
        db.execute(sql`
            select extract(month from visit_date)::int as m, disease
            from farmer_visit_reports
            where created_by = ${officerId} and visit_date between ${from}::date and ${to}::date and btrim(disease) <> ''
            order by visit_date
            limit ${EXTRAS_CAPS.diseaseRows}`),
    ]);
    return { counts: rowsOf(counts), diseases: rowsOf(diseases) };
}

/**
 * Buyers (sale party) in the deck's Dhaka month, from the officer's cycles (active and history; a deleted history's sales
 * are left out). The selected sale report, when there is one, gives the party, birds and date (it supersedes the event).
 */
async function customersOf(db: Db, officerId: string, year: number, month: number) {
    const from = dhakaMonthStart(year, month).toISOString();
    const to = dhakaMonthStart(year, month + 1).toISOString();
    return rowsOf(await db.execute(sql`
        with ev as (
            select coalesce(nullif(btrim(sr.party), ''), nullif(btrim(se.party), '')) as party,
                   btrim(se.location) as location,
                   coalesce(sr.birds_sold, se.birds_sold) as birds,
                   (coalesce(sr.sale_date, se.sale_date) at time zone 'Asia/Dhaka')::date as d
            from sale_events se
            left join sale_reports sr on sr.id = se.selected_report_id
            left join cycles c on c.id = se.cycle_id
            left join cycle_history h on h.id = se.history_id
            join farmer f on f.id = coalesce(c.farmer_id, h.farmer_id)
            where f.officer_id = ${officerId}
              and (h.id is null or h.status <> 'deleted')
              and coalesce(sr.sale_date, se.sale_date) >= ${from}::timestamptz
              and coalesce(sr.sale_date, se.sale_date) < ${to}::timestamptz
        )
        select mode() within group (order by party) as party,
               coalesce(mode() within group (order by location), '') as location,
               sum(birds)::int as birds,
               count(distinct d)::int as days
        from ev
        where party is not null
        group by lower(party)
        order by birds desc, party
        limit ${EXTRAS_CAPS.customers}`));
}

// ---------- assembly ----------

export async function getPresentationExtras(db: Db, officerId: string, input: { year: number; month: number }, now = new Date()): Promise<PresentationExtras> {
    const { year, month: deckMonth } = input;
    const [feed, farmers, visits, buyers] = await Promise.all([
        feedDeliveredByMonth(db, officerId, year),
        farmersOf(db, officerId, year, now),
        visitsOf(db, officerId, year),
        customersOf(db, officerId, year, deckMonth),
    ]);

    const active = farmers.filter((f) => f.status === "active");
    const nameOf = (f: FarmerRow) => clip(originalFarmerName(f.name, f.id));
    const byMonth = (pick: (f: FarmerRow) => number | null) =>
        months().map((m) => ({
            month: m,
            farmers: farmers
                .filter((f) => pick(f) === m)
                .slice(0, EXTRAS_CAPS.farmersPerMonth)
                .map((f) => ({ name: nameOf(f), capacity: f.capacity })),
        }));

    const visitCount = new Map(visits.counts.map((x) => [Number(x.m), { visits: Number(x.visits), days: Number(x.days) }]));
    const diseaseByMonth = new Map<number, string[]>();
    for (const x of visits.diseases) {
        const m = Number(x.m);
        diseaseByMonth.set(m, [...(diseaseByMonth.get(m) ?? []), String(x.disease)]);
    }

    const out: PresentationExtras = {
        feedSalesByMonth: months().map((m) => {
            const bags = round(feed.get(m) ?? 0, 2);
            return { month: m, bags, tons: bagsToTons(bags) };
        }),
        farmCapacity: active.slice(0, EXTRAS_CAPS.farmers).map((f) => ({ farmerId: f.id, capacity: f.capacity })),
        emptyFarmers: active
            .filter((f) => f.active_cycles === 0)
            .map((f) => ({
                farmerId: f.id,
                name: nameOf(f),
                location: clip(f.location),
                capacity: f.capacity,
                lastCycleEnd: f.last_end,
                feedLeftTons: bagsToTons(f.main_stock),
                daysEmpty: Math.max(0, f.days_since_end ?? f.days_since_created),
            }))
            .sort((a, b) => b.daysEmpty - a.daysEmpty || a.name.localeCompare(b.name))
            .slice(0, EXTRAS_CAPS.emptyFarmers),
        visitsByMonth: months().map((m) => {
            const v = visitCount.get(m) ?? { visits: 0, days: 0 };
            return { month: m, visits: v.visits, visitDays: v.days, avgPerDay: v.days ? round(v.visits / v.days, 1) : 0 };
        }),
        problemsByMonth: months().map((m) => ({ month: m, items: topProblems(diseaseByMonth.get(m) ?? []) })),
        additions: byMonth((f) => f.created_m),
        cancellations: byMonth((f) => f.cancelled_m),
        customers: buyers.map((x) => {
            const birds = Math.max(0, Number(x.birds) || 0);
            const saleDays = Math.max(1, Number(x.days) || 1);
            return { party: clip(x.party), location: clip(x.location), birds, saleDays, perDay: Math.round(birds / saleDays) };
        }),
    };
    return presentationExtrasSchema.parse(out);
}
