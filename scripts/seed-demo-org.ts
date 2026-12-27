/**
 * Seeds a FAKE demo organization ("Green Valley Poultry (Demo)") for screen recordings.
 * DEV DATABASE ONLY: refuses to run against production (ep-dark-shape).
 *
 * Idempotent: if the demo org / demo users exist, only their data is deleted, then everything
 * is recreated. Every delete is scoped to the demo org id or the demo users' ids.
 *
 * Most data goes through the real tRPC procedures (appRouter.createCaller), so cycles, feed
 * intake, sales, sale reports, metrics, money ledger, visit reports and weekly reports are
 * computed exactly the way the app computes them.
 *
 * Run: ./node_modules/.bin/tsx scripts/seed-demo-org.ts
 *
 * Logins (password demo1234):
 *   demo.officer@greenvalley.test   Rahim Uddin    (officer)
 *   demo.officer2@greenvalley.test  Karim Hossain  (officer)
 *   demo.manager@greenvalley.test   Nasrin Akter   (owner / management, EDIT)
 */
import * as dotenv from "dotenv";
import { resolve } from "path";

dotenv.config({ path: resolve(__dirname, "../.env") });

const ORG_NAME = "Green Valley Poultry (Demo)";
const ORG_SLUG = "green-valley-poultry-demo";
const PASSWORD = "demo1234";
const DAY = 24 * 60 * 60 * 1000;
const DHAKA = 6 * 60 * 60 * 1000;

const USERS = {
    rahim: { id: "demo_gv_rahim", name: "Rahim Uddin", email: "demo.officer@greenvalley.test", mobile: "01711000101", branch: "Mymensingh" },
    karim: { id: "demo_gv_karim", name: "Karim Hossain", email: "demo.officer2@greenvalley.test", mobile: "01711000102", branch: "Netrokona" },
    nasrin: { id: "demo_gv_nasrin", name: "Nasrin Akter", email: "demo.manager@greenvalley.test", mobile: "01711000103", branch: "Mymensingh" },
};

// ---------- date helpers (Asia/Dhaka calendar days) ----------
const dhakaYmd = (d = new Date()) => new Date(d.getTime() + DHAKA).toISOString().slice(0, 10);
const TODAY = dhakaYmd();
const ymdOffset = (days: number) => { const d = new Date(`${TODAY}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
/** A moment on the Dhaka day `days` from today, at `hour` Dhaka time. Today never lands in the future. */
const at = (days: number, hour = 11) => {
    const t = new Date(Date.parse(`${ymdOffset(days)}T00:00:00Z`) + hour * 3600 * 1000 - DHAKA);
    const cap = Date.now() - 30 * 60 * 1000;
    return days === 0 && t.getTime() > cap ? new Date(cap) : t;
};

// ---------- growth helpers ----------
const CUM: Record<number, number> = {
    0: 0, 1: 13, 2: 30, 3: 51, 4: 74, 5: 101, 6: 132, 7: 167, 8: 206, 9: 250, 10: 298, 11: 352, 12: 410, 13: 474,
    14: 542, 15: 617, 16: 698, 17: 785, 18: 878, 19: 976, 20: 1081, 21: 1192, 22: 1309, 23: 1432, 24: 1562, 25: 1696,
    26: 1837, 27: 1985, 28: 2137, 29: 2295, 30: 2458, 31: 2627, 32: 2801, 33: 2981, 34: 3163, 35: 3352,
};
const BW = [42, 56, 72, 89, 109, 131, 157, 185, 215, 247, 283, 321, 364, 412, 465, 524, 586, 651, 719, 790,
    865, 943, 1023, 1104, 1186, 1269, 1353, 1438, 1524, 1613, 1705, 1799, 1895, 1993, 2092, 2191];
const bags = (birds: number, age: number) => (birds * (CUM[Math.min(age, 35)] ?? 0)) / 50000;
const r1 = (v: number) => Math.round(v * 10) / 10;
const B1_DAYS = 13; // starter (B1) up to day 13, grower (B2) after

/** Feed used by `birds` live birds up to `age`, split B1/B2 (bags, 1 decimal). */
function feedSplit(birds: number, age: number, extraBags = 0) {
    const total = bags(birds, age) + extraBags;
    const b1 = Math.min(total, bags(birds, Math.min(age, B1_DAYS)));
    return { b1: r1(b1), b2: r1(total - b1), total: r1(total) };
}

async function main() {
    const url = process.env.DATABASE_URL ?? "";
    if (!url) throw new Error("DATABASE_URL is not set");
    if (url.includes("ep-dark-shape")) throw new Error("Refusing to run: DATABASE_URL points at PRODUCTION (ep-dark-shape).");
    console.log(`DB host: ${url.replace(/^.*@([^/]+)\/.*$/, "$1")}`);

    const { db } = await import("../db");
    const s = await import("../db/schema");
    const { and, eq, inArray, or, sql } = await import("drizzle-orm");
    const { hashPassword } = await import("better-auth/crypto");
    const { appRouter } = await import("../trpc/routers/_app");
    const { updateCycleFeed } = await import("../modules/cycles/server/services/feed-service");

    // =========================================================
    // 1. CLEANUP (scoped strictly to the demo org + demo users)
    // =========================================================
    const emails = Object.values(USERS).map((u) => u.email);
    const [oldOrg] = await db.select({ id: s.organization.id }).from(s.organization)
        .where(or(eq(s.organization.slug, ORG_SLUG), eq(s.organization.name, ORG_NAME)));
    const oldUsers = await db.select({ id: s.user.id }).from(s.user).where(inArray(s.user.email, emails));
    const oldUserIds = oldUsers.map((u) => u.id);

    if (oldOrg || oldUserIds.length) {
        console.log(`Cleaning previous demo data (org: ${oldOrg ? "yes" : "no"}, users: ${oldUserIds.length})`);
        // Safety: demo users must not belong to any other organization.
        if (oldUserIds.length) {
            const foreign = await db.select({ id: s.member.id }).from(s.member).where(and(
                inArray(s.member.userId, oldUserIds),
                oldOrg ? sql`${s.member.organizationId} <> ${oldOrg.id}` : sql`true`,
            ));
            if (foreign.length) throw new Error("A demo user is a member of another organization; aborting cleanup.");
        }
        await db.transaction(async (tx) => {
            if (oldOrg) {
                const orgId = oldOrg.id;
                const farmerIds = tx.select({ id: s.farmer.id }).from(s.farmer).where(eq(s.farmer.organizationId, orgId));
                const cycleIds = tx.select({ id: s.cycles.id }).from(s.cycles).where(eq(s.cycles.organizationId, orgId));
                const historyIds = tx.select({ id: s.cycleHistory.id }).from(s.cycleHistory).where(eq(s.cycleHistory.organizationId, orgId));
                const entryIds = tx.select({ id: s.moneyEntries.id }).from(s.moneyEntries).where(eq(s.moneyEntries.organizationId, orgId));

                await tx.delete(s.moneyEntrySales).where(inArray(s.moneyEntrySales.entryId, entryIds));
                await tx.delete(s.moneyEntries).where(eq(s.moneyEntries.organizationId, orgId));
                await tx.delete(s.moneyAccountLogs).where(inArray(s.moneyAccountLogs.farmerId, farmerIds));
                await tx.delete(s.moneyAccounts).where(inArray(s.moneyAccounts.farmerId, farmerIds));
                await tx.delete(s.stockLogs).where(inArray(s.stockLogs.farmerId, farmerIds));
                await tx.delete(s.cycleLogs).where(or(inArray(s.cycleLogs.cycleId, cycleIds), inArray(s.cycleLogs.historyId, historyIds)));
                await tx.delete(s.saleMetrics).where(or(inArray(s.saleMetrics.cycleId, cycleIds), inArray(s.saleMetrics.historyId, historyIds)));
                await tx.delete(s.saleEvents).where(or(inArray(s.saleEvents.cycleId, cycleIds), inArray(s.saleEvents.historyId, historyIds)));
                await tx.delete(s.farmerVisitReports).where(eq(s.farmerVisitReports.organizationId, orgId));
                await tx.delete(s.bankBranches).where(eq(s.bankBranches.organizationId, orgId));
                await tx.delete(s.organization).where(eq(s.organization.id, orgId)); // cascades the rest of the org
            }
            if (oldUserIds.length) {
                // Orphan rows left by the demo users (e.g. logs whose cycle row was deleted)
                await tx.delete(s.cycleLogs).where(inArray(s.cycleLogs.userId, oldUserIds));
                await tx.delete(s.user).where(inArray(s.user.id, oldUserIds)); // cascades account, session, member, notification
            }
        });
    }

    // =========================================================
    // 2. ORG, USERS, MEMBERSHIPS, PRICES
    // =========================================================
    const [org] = await db.insert(s.organization).values({
        name: ORG_NAME, slug: ORG_SLUG, feedPricePerBag: "3400", docPricePerBird: "48", baseSellPrice: "150",
        createdAt: at(-120), updatedAt: at(-120),
    }).returning();
    const orgId = org.id;
    const hash = await hashPassword(PASSWORD);

    for (const u of Object.values(USERS)) {
        await db.insert(s.user).values({
            id: u.id, name: u.name, email: u.email, emailVerified: true, activeMode: "USER", globalRole: "USER",
            isPro: true, proExpiresAt: null, branchName: u.branch, mobile: u.mobile, twoFactorEnabled: false,
            createdAt: at(-120), updatedAt: at(-120),
        });
        await db.insert(s.account).values({
            id: `${u.id}_credential`, accountId: u.id, providerId: "credential", userId: u.id, password: hash,
            createdAt: at(-120), updatedAt: at(-120),
        });
    }
    await db.insert(s.member).values([
        { userId: USERS.nasrin.id, organizationId: orgId, role: "OWNER", status: "ACTIVE", activeMode: "MANAGEMENT", accessLevel: "EDIT", createdAt: at(-120) },
        { userId: USERS.rahim.id, organizationId: orgId, role: "OFFICER", status: "ACTIVE", activeMode: "OFFICER", accessLevel: "VIEW", createdAt: at(-110) },
        { userId: USERS.karim.id, organizationId: orgId, role: "OFFICER", status: "ACTIVE", activeMode: "OFFICER", accessLevel: "VIEW", createdAt: at(-100) },
    ]);
    // Org default prices + Rahim's own prices (old and current)
    await db.insert(s.pricePolicies).values({
        organizationId: orgId, officerId: null, effectiveFrom: at(-120, 0),
        feedPricePerBag: "3400", docPricePerBird: "48", baseSellPrice: "150",
    });

    const callerFor = async (userId: string) => {
        const [u] = await db.select().from(s.user).where(eq(s.user.id, userId));
        // In-memory session object only (never stored): protectedProcedure just needs one present.
        return appRouter.createCaller({ db, user: u, session: { id: "seed", userId: u.id } as any, headers: new Headers() } as any);
    };
    const rahim = await callerFor(USERS.rahim.id);
    const karim = await callerFor(USERS.karim.id);

    await rahim.officer.pricePolicies.create({ orgId, effectiveFrom: at(-90, 0).toISOString(), feedPricePerBag: 3450, docPricePerBird: 50, baseSellPrice: 152 });
    await rahim.officer.pricePolicies.create({ orgId, effectiveFrom: at(-12, 0).toISOString(), feedPricePerBag: 3500, docPricePerBird: 52, baseSellPrice: 155 });
    const PRICES = { feedPricePerBag: 3500, docPricePerBird: 52, recoveryPrice: 155 };

    // =========================================================
    // 3. FARMERS + STOCK
    // =========================================================
    type FarmerSpec = { key: string; name: string; location: string; mobile: string; code: string | null };
    const createFarmer = async (caller: any, f: FarmerSpec, b1: number, b2: number, createdDaysAgo: number) => {
        const created = await caller.officer.farmers.create({
            orgId, name: f.name, location: f.location, mobile: f.mobile, code: f.code,
            initialStock: Math.round(b1), initialStockFeedType: "B1",
        });
        if (b2 > 0) await caller.officer.stock.addStock({ farmerId: created.id, feeds: [{ type: "B2", quantity: Math.round(b2) }], note: "Feed delivered" });
        await db.update(s.farmer).set({ createdAt: at(-createdDaysAgo, 10) }).where(eq(s.farmer.id, created.id));
        return created.id as string;
    };
    const addStock = async (caller: any, farmerId: string, b1: number, b2: number, note = "Feed delivered") => {
        const feeds = [];
        if (b1 > 0) feeds.push({ type: "B1", quantity: Math.round(b1) });
        if (b2 > 0) feeds.push({ type: "B2", quantity: Math.round(b2) });
        if (feeds.length) await caller.officer.stock.addStock({ farmerId, feeds, note });
    };
    /** Moves a farmer's stock-log timestamps that were written just now back to `daysAgo`. */
    const datePendingStockLogs = async (farmerId: string, daysAgo: number) => {
        await db.update(s.stockLogs).set({ createdAt: at(-daysAgo, 9) })
            .where(and(eq(s.stockLogs.farmerId, farmerId), sql`${s.stockLogs.createdAt} > now() - interval '10 minutes'`,
                sql`${s.stockLogs.type} <> 'CYCLE_CONSUMPTION'`));
    };

    const RAHIM_FARMERS: FarmerSpec[] = [
        { key: "shapla", name: "SHAPLA POULTRY", location: "Trishal, Mymensingh", mobile: "01711000201", code: "3014101" },
        { key: "motin", name: "MOTIN FARM", location: "Muktagacha, Mymensingh", mobile: "01811000202", code: "3014102" },
        { key: "nurjahan", name: "NURJAHAN AGRO", location: "Phulpur, Mymensingh", mobile: "01911000203", code: "3014103" },
        { key: "bismillah", name: "BISMILLAH POULTRY", location: "Gouripur, Mymensingh", mobile: "01611000204", code: "3014104" },
        { key: "alamin", name: "AL-AMIN FARM", location: "Bhaluka, Mymensingh", mobile: "01711000205", code: "3014105" },
        { key: "sohel", name: "SOHEL POULTRY", location: "Fulbaria, Mymensingh", mobile: "01511000206", code: "3014106" },
        { key: "rupali", name: "RUPALI AGRO FARM", location: "Ishwarganj, Mymensingh", mobile: "01311000207", code: "3014107" },
        { key: "hasan", name: "HASAN BROILER HOUSE", location: "Nandail, Mymensingh", mobile: "01411000208", code: "3014108" },
        { key: "jamal", name: "JAMAL POULTRY", location: "Haluaghat, Mymensingh", mobile: "01711000209", code: null },
        { key: "khan", name: "KHAN BROTHERS FARM", location: "Tarakanda, Mymensingh", mobile: "01811000210", code: null },
    ];
    const KARIM_FARMERS: FarmerSpec[] = [
        { key: "rahman", name: "RAHMAN POULTRY", location: "Kendua, Netrokona", mobile: "01711000301", code: "3015201" },
        { key: "sathi", name: "SATHI AGRO", location: "Netrokona Sadar", mobile: "01911000302", code: "3015202" },
        { key: "maa", name: "MAA POULTRY", location: "Purbadhala, Netrokona", mobile: "01811000303", code: "3015203" },
        { key: "diganta", name: "DIGANTA FARM", location: "Mohanganj, Netrokona", mobile: "01611000304", code: null },
    ];
    const spec = (key: string) => [...RAHIM_FARMERS, ...KARIM_FARMERS].find((f) => f.key === key)!;

    // =========================================================
    // 4. CYCLES
    // =========================================================
    type CycleOpts = { caller: any; farmerId: string; key: string; doc: number; age: number; birdType: string; mortality: number[] };
    /** Creates a running cycle at `age` and logs mortality spread over its life (dated in the past). */
    const createCycle = async (o: CycleOpts) => {
        const f = spec(o.key);
        const c = await o.caller.officer.cycles.create({ orgId, farmerId: o.farmerId, name: f.name, doc: o.doc, age: o.age, birdType: o.birdType });
        await db.update(s.cycleLogs).set({ createdAt: at(-(o.age - 1), 8) }).where(eq(s.cycleLogs.cycleId, c.id));
        const n = o.mortality.length;
        for (let i = 0; i < n; i++) {
            const dayOfLife = Math.max(1, Math.round(((i + 1) * (o.age - 1)) / (n + 1)));
            const daysAgo = o.age - dayOfLife;
            await o.caller.officer.cycles.addMortality({ id: c.id, amount: o.mortality[i], reason: i === 0 ? "Weak chicks" : "Reported Death", date: at(-daysAgo, 17) });
        }
        return c.id as string;
    };
    const live = async (cycleId: string) => {
        const [c] = await db.select().from(s.cycles).where(eq(s.cycles.id, cycleId));
        return c;
    };
    const party = ["Babul Traders", "Alam Enterprise", "Mymensingh Broiler Hat", "Sumon Traders", "Hridoy Poultry Supply"];
    let partyIdx = 0;

    /** A sale from a running cycle. `daysAgo` > 0 backdates the cycle the same way the app does. */
    const sell = async (caller: any, cycleId: string, key: string, birdsSold: number, daysAgo: number, weightFactor: number, pricePerKg: number, stockLeft: { b1: number; b2: number }, feedExtra = 0) => {
        const c = await live(cycleId);
        const f = spec(key);
        const ageAtSale = c.age;
        const avg = (BW[Math.min(ageAtSale, 35)] / 1000) * weightFactor;
        const totalWeight = r1(birdsSold * avg);
        // Feed consumed by the whole flock up to this sale (birds already sold ate up to their sale age)
        const lastSale = await db.select().from(s.saleEvents).where(eq(s.saleEvents.cycleId, cycleId));
        let consumed: { b1: number; b2: number };
        if (lastSale.length === 0) {
            const fs = feedSplit(c.doc - c.mortality, ageAtSale, feedExtra);
            consumed = { b1: fs.b1, b2: fs.b2 };
        } else {
            const prev = JSON.parse(lastSale[0].feedConsumed) as { type: string; bags: number }[];
            const prevB1 = prev.find((x) => x.type === "B1")?.bags ?? 0;
            const prevB2 = prev.find((x) => x.type === "B2")?.bags ?? 0;
            const remaining = c.doc - c.mortality - c.birdsOut;
            const extra = (remaining * ((CUM[ageAtSale] ?? 0) - (CUM[lastSale[0].age ?? ageAtSale] ?? 0))) / 50000;
            consumed = { b1: prevB1, b2: r1(prevB2 + extra + feedExtra) };
        }
        return caller.officer.sales.createSaleEvent({
            cycleId, location: f.location, party: party[partyIdx++ % party.length], saleDate: at(-daysAgo, daysAgo === 0 ? 10 : 11),
            houseBirds: c.doc, birdsSold, birdsRejected: 0, mortalityChange: 0, totalMortality: c.mortality,
            totalWeight, pricePerKg, cashReceived: 0, depositReceived: Math.round(totalWeight * pricePerKg), medicineCost: Math.round(c.doc * 9),
            feedConsumed: [{ type: "B1", bags: consumed.b1 }, { type: "B2", bags: consumed.b2 }],
            feedStock: [{ type: "B1", bags: stockLeft.b1 }, { type: "B2", bags: stockLeft.b2 }],
            farmerMobile: f.mobile, ...PRICES,
        });
    };

    /** A whole finished cycle: two sale days, then the history is shifted back `endedDaysAgo` days. */
    const finishedCycle = async (caller: any, farmerId: string, key: string, doc: number, saleAge: number, birdType: string, mortality: number[], firstBatch: number, endedDaysAgo: number, prices: [number, number]) => {
        const cycleId = await createCycle({ caller, farmerId, key, doc, age: saleAge, birdType, mortality });
        await sell(caller, cycleId, key, firstBatch, 2, 1.02, prices[0], { b1: 0, b2: 18 });
        const c = await live(cycleId);
        const rest = c.doc - c.mortality - c.birdsOut;
        const res = await sell(caller, cycleId, key, rest, 0, 1.03, prices[1], { b1: 0, b2: 3 });
        if (!res.cycleEnded || !res.historyId) throw new Error(`Cycle for ${key} did not end`);
        await caller.officer.cycles.backdateCycle({ historyId: res.historyId, days: endedDaysAgo });
        await db.delete(s.cycleLogs).where(and(eq(s.cycleLogs.historyId, res.historyId), sql`${s.cycleLogs.note} like 'Cycle backdated by%'`));
        const [h] = await db.select().from(s.cycleHistory).where(eq(s.cycleHistory.id, res.historyId));
        await db.execute(sql`update sale_reports r set sale_date = e.sale_date, official_input_date = ${h.startDate.toISOString()}::timestamptz, created_at = e.sale_date
            from sale_events e where r.sale_event_id = e.id and e.history_id = ${res.historyId}`);
        await db.update(s.stockLogs).set({ createdAt: h.endDate }).where(eq(s.stockLogs.referenceId, res.historyId));
        return res.historyId as string;
    };

    // ---------- Rahim ----------
    const F: Record<string, string> = {};
    // Finished-cycle farmers get just enough feed for their old cycle.
    const motinOld = feedSplit(2000, 32);
    F.motin = await createFarmer(rahim, spec("motin"), motinOld.b1 + 2, motinOld.b2 + 6, 95);
    const hasanNeed = feedSplit(1600, 31);
    F.hasan = await createFarmer(rahim, spec("hasan"), hasanNeed.b1 + 2, hasanNeed.b2 + 6, 85);
    const rupaliNeed = feedSplit(2000, 33);
    F.rupali = await createFarmer(rahim, spec("rupali"), rupaliNeed.b1 + 2, rupaliNeed.b2 + 6, 80);
    for (const [k, days] of [["motin", 64], ["hasan", 52], ["rupali", 42]] as const) await datePendingStockLogs(F[k], days);

    console.log("Finished cycles (Rahim)...");
    const H: Record<string, string> = {};
    H.motin = await finishedCycle(rahim, F.motin, "motin", 2000, 30, "Ross A", [14, 9, 11, 8, 12, 10], 900, 30, [168, 172]);
    H.hasan = await finishedCycle(rahim, F.hasan, "hasan", 1600, 29, "EP A", [10, 7, 6, 9, 8], 700, 20, [165, 170]);
    H.rupali = await finishedCycle(rahim, F.rupali, "rupali", 2000, 31, "Ross A", [12, 8, 10, 7, 9, 11], 850, 9, [174, 178]);

    console.log("Running cycles (Rahim)...");
    // Running cycles: [key, doc, age, birdType, mortality chunks, stock margin bags]
    const running: [string, number, number, string, number[], number][] = [
        ["shapla", 2500, 27, "Ross A", [15, 10, 9, 12, 8], 14],
        ["motin", 2000, 22, "EP A", [12, 8, 7, 9], 11],
        ["nurjahan", 3000, 15, "Ross A", [18, 11, 9], 25],
        ["bismillah", 1500, 9, "Arbor A", [9, 5], 12],
        ["alamin", 1200, 5, "Ross A", [6], 20],
        ["sohel", 1800, 30, "EP A", [11, 8, 9, 7, 10, 6], 1.5],
    ];
    const C: Record<string, string> = {};
    for (const [key, doc, age, bt, mort, margin] of running) {
        const need = feedSplit(doc - mort.reduce((a, b) => a + b, 0), key === "shapla" ? age + 1 : age);
        if (!F[key]) {
            F[key] = await createFarmer(rahim, spec(key), need.b1 + 1, need.b2 + margin, 60 + Math.round(doc / 100));
            await datePendingStockLogs(F[key], age + 2);
        } else {
            await addStock(rahim, F[key], need.b1 + 1, need.b2 + margin, "Feed delivered for new batch");
            await datePendingStockLogs(F[key], age + 1);
        }
        C[key] = await createCycle({ caller: rahim, farmerId: F[key], key, doc, age, birdType: bt, mortality: mort });
    }
    // Farmers between batches (no running cycle)
    for (const key of ["jamal", "khan"]) {
        F[key] = await createFarmer(rahim, spec(key), 4, 12, 70);
        await datePendingStockLogs(F[key], 40);
    }
    // SHAPLA: first batch of birds sold yesterday (cycle stays running)
    await sell(rahim, C.shapla, "shapla", 600, 1, 1.03, 172, { b1: 0, b2: 40 });

    // ---------- Karim ----------
    console.log("Karim's farmers and cycles...");
    const kRunning: [string, number, number, string, number[], number][] = [
        ["rahman", 2200, 25, "Ross A", [13, 9, 10, 8], 10],
        ["sathi", 1500, 19, "EP A", [8, 6, 7], 9],
        ["maa", 1800, 12, "Ross A", [10, 6], 15],
        ["diganta", 1000, 7, "Arbor A", [5], 12],
    ];
    for (const [key, doc, age, bt, mort, margin] of kRunning) {
        const need = feedSplit(doc - mort.reduce((a, b) => a + b, 0), key === "rahman" ? age + 1 : age);
        F[key] = await createFarmer(karim, spec(key), need.b1 + 1, need.b2 + margin, 50 + Math.round(doc / 100));
        await datePendingStockLogs(F[key], age + 2);
        C[key] = await createCycle({ caller: karim, farmerId: F[key], key, doc, age, birdType: bt, mortality: mort });
    }
    await sell(karim, C.rahman, "rahman", 500, 1, 1.0, 170, { b1: 0, b2: 25 });

    // Each cycle's intake is up to date as of today (the daily cron would do the same).
    for (const id of Object.values(C)) {
        const c = await live(id);
        if (c) await updateCycleFeed(c, c.farmerId ? (await db.select({ o: s.farmer.officerId }).from(s.farmer).where(eq(s.farmer.id, c.farmerId)))[0].o : USERS.rahim.id, false);
    }

    // =========================================================
    // 5. MONEY INFO
    // =========================================================
    console.log("Money info...");
    const cutoff = at(-45, 0);
    const salesOf = async (where: any) => (await db.select({ id: s.saleEvents.id, saleDate: s.saleEvents.saleDate })
        .from(s.saleEvents).where(where).orderBy(s.saleEvents.saleDate)).map((r) => r.id);
    const open = (caller: any, key: string, openingBalance: number) =>
        caller.officer.money.openAccount({ orgId, farmerId: F[key], openingBalance, cutoffDate: cutoff });
    const security = (caller: any, key: string, daysAgo: number, amount: number, bank: Record<string, unknown>) =>
        caller.officer.money.createEntry({ orgId, farmerId: F[key], entry: { purpose: "security_money", amount, entryDate: at(-daysAgo, 13), ...bank } });
    const broiler = (caller: any, key: string, daysAgo: number, saleEventIds: string[], bank: Record<string, unknown>) =>
        caller.officer.money.createEntry({ orgId, farmerId: F[key], entry: { purpose: "broiler_sale", saleEventIds, entryDate: at(-daysAgo, 15), ...bank } });

    // Rahim
    await open(rahim, "motin", -10000);
    await open(rahim, "hasan", 25000);
    await open(rahim, "rupali", 0);
    await open(rahim, "shapla", 15000);
    await open(rahim, "nurjahan", -20000);
    await open(rahim, "bismillah", 0);

    await security(rahim, "motin", 41, 100000, { bankCode: "DBBL", branchName: "Muktagacha", note: "Security deposit for new batch" });
    await broiler(rahim, "motin", 28, await salesOf(eq(s.saleEvents.historyId, H.motin)), { bankCode: "BRAC", branchName: "Mymensingh", orderNo: "SO-2611", note: "Broiler sale payment" });
    await security(rahim, "motin", 18, 150000, { bankCode: "IBBL", fromBankCode: "SONALI", bankNote: "BFTN", bankCharge: 25, branchName: "Mymensingh" });

    await security(rahim, "hasan", 38, 200000, { bankCode: "DBBL", branchName: "Nandail" });
    await broiler(rahim, "hasan", 18, await salesOf(eq(s.saleEvents.historyId, H.hasan)), { bankCode: "DBBL", branchName: "Nandail", orderNo: "SO-2704" });
    await security(rahim, "hasan", 10, 300000, { bankCode: "BRAC", fromBankCode: "DBBL", bankNote: "NPSB", bankCharge: 10, branchName: "Mymensingh", note: "Advance for next batch" });

    const rupaliSales = await salesOf(eq(s.saleEvents.historyId, H.rupali));
    await security(rahim, "rupali", 33, 120000, { bankCode: "AGRANI", branchName: "Ishwarganj" });
    await broiler(rahim, "rupali", 7, rupaliSales, { bankCode: "BRAC", branchName: "Mymensingh", orderNo: "SO-2715" });
    await security(rahim, "rupali", 4, 250000, { bankCode: "CITY", fromBankCode: "BRAC", bankNote: "EFTN", bankCharge: 15, branchName: "Mymensingh" });

    await security(rahim, "shapla", 26, 80000, { bankCode: "DBBL", branchName: "Trishal", note: "Security money" });
    await broiler(rahim, "shapla", 0, await salesOf(eq(s.saleEvents.cycleId, C.shapla)), { bankCode: "DBBL", branchName: "Trishal", orderNo: "SO-2726" });

    await security(rahim, "nurjahan", 20, 90000, { bankCode: "SONALI", branchName: "Phulpur" });
    await security(rahim, "nurjahan", 6, 60000, { bankCode: "BRAC", fromBankCode: "JANATA", bankNote: "RTGS", bankCharge: 50, branchName: "Mymensingh" });

    await security(rahim, "bismillah", 13, 60000, { bankCode: "PUBALI", branchName: "Gouripur" });

    // Karim
    await open(karim, "rahman", 12000);
    await open(karim, "sathi", -5000);
    await security(karim, "rahman", 27, 90000, { bankCode: "DBBL", branchName: "Kendua" });
    await broiler(karim, "rahman", 0, await salesOf(eq(s.saleEvents.cycleId, C.rahman)), { bankCode: "IBBL", branchName: "Netrokona", orderNo: "SO-2725" });
    await security(karim, "sathi", 15, 70000, { bankCode: "AGRANI", branchName: "Netrokona" });

    // =========================================================
    // 6. FARMER VISIT REPORTS (running cycles, last 2 weeks)
    // =========================================================
    console.log("Farmer visit reports...");
    const LITTER = ["Dry", "Dry", "Slightly wet", "Dry", "Good"];
    const DISEASE = ["", "", "Mild CRD signs", "", "Coccidiosis suspected", ""];
    const MEDICINE = ["", "Vitamin C, Electrolyte", "Doxycycline 3 days", "", "Amprolium in water", "Liver tonic"];
    const SUGGEST = [
        "Maintain curtain management, Feeder and Drinker.\nGive fresh water. Maintain temperature.",
        "Increase ventilation at night. Clean drinkers twice daily.",
        "Turn litter, add fresh rice husk where wet.",
        "Keep brooding temperature steady. Check chick spread.",
        "Follow vaccination schedule (ND booster). Reduce stocking density.",
    ];
    let vi = 0;
    const visit = async (caller: any, key: string, daysAgo: number) => {
        const c = await live(C[key]);
        const age = c.age - daysAgo;
        if (age < 1) return;
        const frac = age / c.age;
        const totalMortality = Math.round(c.mortality * frac);
        const liveBirds = c.doc - totalMortality - (daysAgo === 0 ? c.birdsOut : 0);
        const fs = feedSplit(liveBirds, age);
        const b1Stock = age <= B1_DAYS ? Math.max(1, Math.round(fs.b1 * 0.15)) : 0;
        const b2Stock = age > B1_DAYS ? Math.max(2, Math.round(fs.b2 * 0.12)) : 0;
        const feedLines = [{ type: "B1", running: Math.round(fs.b1), stock: b1Stock, intake: Math.round(fs.b1) + b1Stock }];
        if (age > B1_DAYS) feedLines.push({ type: "B2", running: Math.round(fs.b2), stock: b2Stock, intake: Math.round(fs.b2) + b2Stock });
        const i = vi++;
        await caller.officer.farmerVisits.save({
            orgId, cycleId: C[key], visitDate: ymdOffset(-daysAgo), age,
            todayMortality: [2, 0, 3, 1, 4, 2][i % 6], totalMortality,
            avgWeightG: Math.round(BW[Math.min(age, 35)] * [1.02, 0.98, 1.04, 0.97, 1.01][i % 5]),
            feedLines, litter: LITTER[i % LITTER.length], disease: DISEASE[i % DISEASE.length],
            medicine: MEDICINE[i % MEDICINE.length], suggestions: SUGGEST[i % SUGGEST.length],
        });
    };
    const rahimVisits: [string, number[]][] = [
        ["shapla", [7, 1]], ["motin", [6, 0]], ["nurjahan", [8, 4, 1]], ["bismillah", [5, 0]], ["alamin", [3, 0]], ["sohel", [6, 3, 0]],
    ];
    for (const [key, days] of rahimVisits) for (const d of days) await visit(rahim, key, d);
    for (const [key, days] of [["rahman", [5, 1]], ["sathi", [4]], ["maa", [2]]] as [string, number[]][]) for (const d of days) await visit(karim, key, d);

    // =========================================================
    // 7. NEW FARM VISITS + WEEKLY REPORT
    // =========================================================
    console.log("New farm visits and weekly report...");
    const prospects: [number, string, string, number | null, string, string, string, string][] = [
        [8, "Boira, Muktagacha", "ABUL KASHEM", 1500, "Rupsha Feeds", "Ross A", "Rupsha Agro", "Interested from next batch. Shed ready."],
        [7, "Kewatkhali, Mymensingh", "SELINA BEGUM", 1000, "Dealer feed", "Local hatchery", "Independent", "Wants credit facility for feed."],
        [6, "Dhala, Trishal", "MOFIZUL ISLAM", 2500, "Dhanshiri Feed", "EP A", "Dhanshiri Agro", "Unhappy with current FCR, asked for our rates."],
        [5, "Rahmatpur, Mymensingh", "TAREQ AHMED", null, "", "", "", "New shed under construction, visit again next month."],
        [4, "Kachijhuli, Mymensingh", "PARVIN AKTER", 1200, "Karnaphuli Feed", "Ross A", "Karnaphuli Group", "Good biosecurity. Strong prospect."],
        [3, "Dapunia, Mymensingh", "SHAHIN MIA", 3000, "Rupsha Feeds", "Arbor A", "Rupsha Agro", "Large farm, decision maker is his brother."],
        [1, "Ghagra, Phulpur", "NASIR UDDIN", 800, "Dealer feed", "Local hatchery", "Independent", "Small farm, wants to expand to 1500."],
        [0, "Bhabokhali, Mymensingh", "LUTFUN NAHAR", 2000, "Dhanshiri Feed", "EP A", "Dhanshiri Agro", "Asked for a demo of our DOC quality."],
    ];
    for (const [d, location, farmerName, cap, feed, doc, company, note] of prospects) {
        await rahim.officer.newFarmVisits.create({ orgId, visitDate: ymdOffset(-d), location, farmerName, cap, feed, doc, company, note } as any);
    }
    for (const [d, location, farmerName, cap, note] of [
        [6, "Atpara, Netrokona", "ROKSANA BEGUM", 1200, "Interested, wants to see our sale rates."],
        [3, "Barhatta, Netrokona", "MOKBUL HOSSAIN", 2000, "Currently with another company until next month."],
        [0, "Durgapur, Netrokona", "FARUK AHMED", 1500, "New shed, first batch planned in January."],
    ] as [number, string, string, number, string][]) {
        await karim.officer.newFarmVisits.create({ orgId, visitDate: ymdOffset(-d), location, farmerName, cap, feed: "Dealer feed", doc: "Ross A", company: "Independent", note } as any);
    }

    // Last full Saturday..Thursday week
    const todayDow = new Date(`${TODAY}T00:00:00Z`).getUTCDay(); // 6 = Saturday
    const sinceSat = (todayDow + 1) % 7;
    const lastWeekStart = ymdOffset(-(sinceSat + 7));
    const prefill = await rahim.officer.weeklyReports.prefill({ orgId, weekStart: lastWeekStart });
    await rahim.officer.weeklyReports.save({
        orgId, weekStart: lastWeekStart, days: prefill.days,
        feedCondition: "Feed quality is good and consistent. B2 deliveries arrived on time this week.",
        marketCondition: "Broiler price stable at Tk 168-175/kg. Mild CRD and coccidiosis reported due to cold nights.",
        docPlan: "12000",
        remarks: "Two new farms interested for January placement. Farmers want faster sale payments.",
    } as any);

    // =========================================================
    // 8. ORDERS
    // =========================================================
    console.log("Orders...");
    await rahim.officer.feedOrders.create({
        orgId, orderDate: at(0, 9), deliveryDate: at(1, 9), items: [
            { farmerId: F.nurjahan, feeds: [{ type: "B2", quantity: 60 }] },
            { farmerId: F.bismillah, feeds: [{ type: "B1", quantity: 10 }, { type: "B2", quantity: 30 }] },
            { farmerId: F.sohel, feeds: [{ type: "B2", quantity: 25 }] },
        ],
    });
    await rahim.officer.feedOrders.create({
        orgId, orderDate: at(-1, 9), deliveryDate: at(0, 9), items: [
            { farmerId: F.alamin, feeds: [{ type: "B1", quantity: 15 }, { type: "B2", quantity: 20 }] },
            { farmerId: F.motin, feeds: [{ type: "B2", quantity: 40 }] },
        ],
    });
    await rahim.officer.docOrders.create({
        orgId, orderDate: at(0, 9), branchName: "Mymensingh", items: [
            { farmerId: F.rupali, birdType: "Ross A", docCount: 2000, isContract: false },
            { farmerId: F.hasan, birdType: "EP A", docCount: 1600, isContract: true },
            { farmerId: F.jamal, birdType: "Ross A", docCount: 1200, isContract: false },
        ],
    });
    const shaplaNow = await live(C.shapla);
    const sohelNow = await live(C.sohel);
    await rahim.officer.saleOrders.create({
        orgId, orderDate: at(0, 9), branchName: "Mymensingh", items: [
            { farmerId: F.shapla, totalDoc: shaplaNow.doc - shaplaNow.mortality - shaplaNow.birdsOut, avgWeight: 1.75, totalWeight: r1((shaplaNow.doc - shaplaNow.mortality - shaplaNow.birdsOut) * 1.75), age: shaplaNow.age },
            { farmerId: F.sohel, totalDoc: 900, avgWeight: 1.7, totalWeight: 1530, age: sohelNow.age },
        ],
    });
    await karim.officer.docOrders.create({
        orgId, orderDate: at(0, 9), branchName: "Netrokona", items: [{ farmerId: F.diganta, birdType: "Arbor A", docCount: 1000, isContract: false }],
    });

    // Notifications generated while seeding: keep sales ones unread, mark the rest read.
    await db.update(s.notification).set({ isRead: true })
        .where(and(eq(s.notification.organizationId, orgId), sql`${s.notification.type} <> 'SALES'`));

    // =========================================================
    // 9. SUMMARY
    // =========================================================
    const count = async (q: any) => Number(((await db.execute(q)) as any).rows[0].n);
    const farmerSub = sql`(select id from farmer where organization_id = ${orgId})`;
    const report: Record<string, number> = {
        farmers: await count(sql`select count(*) n from farmer where organization_id = ${orgId}`),
        cycles_running: await count(sql`select count(*) n from cycles where organization_id = ${orgId}`),
        cycle_history: await count(sql`select count(*) n from cycle_history where organization_id = ${orgId}`),
        cycle_logs: await count(sql`select count(*) n from cycle_logs where user_id in (${USERS.rahim.id}, ${USERS.karim.id})`),
        stock_logs: await count(sql`select count(*) n from stock_logs where farmer_id in ${farmerSub}`),
        sale_events: await count(sql`select count(*) n from sale_events where created_by in (${USERS.rahim.id}, ${USERS.karim.id})`),
        sale_reports: await count(sql`select count(*) n from sale_reports where created_by in (${USERS.rahim.id}, ${USERS.karim.id})`),
        sale_metrics: await count(sql`select count(*) n from sale_metrics m where m.history_id in (select id from cycle_history where organization_id = ${orgId}) or m.cycle_id in (select id from cycles where organization_id = ${orgId})`),
        price_policies: await count(sql`select count(*) n from price_policies where organization_id = ${orgId}`),
        money_accounts: await count(sql`select count(*) n from money_accounts where farmer_id in ${farmerSub}`),
        money_entries: await count(sql`select count(*) n from money_entries where organization_id = ${orgId}`),
        money_entry_sales: await count(sql`select count(*) n from money_entry_sales where entry_id in (select id from money_entries where organization_id = ${orgId})`),
        farmer_visit_reports: await count(sql`select count(*) n from farmer_visit_reports where organization_id = ${orgId}`),
        new_farm_visits: await count(sql`select count(*) n from new_farm_visits where organization_id = ${orgId}`),
        weekly_reports: await count(sql`select count(*) n from weekly_reports where organization_id = ${orgId}`),
        feed_orders: await count(sql`select count(*) n from feed_orders where org_id = ${orgId}`),
        doc_orders: await count(sql`select count(*) n from doc_orders where org_id = ${orgId}`),
        sale_orders: await count(sql`select count(*) n from sale_orders where org_id = ${orgId}`),
        notifications: await count(sql`select count(*) n from notification where organization_id = ${orgId}`),
    };
    console.log(`\nDemo org ready: ${ORG_NAME} (${orgId}), weekly report week ${lastWeekStart}`);
    console.table(report);
    const summary = await rahim.officer.money.summary({ orgId });
    console.log("Rahim money summary:", JSON.stringify(summary));
    process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
