// Idempotent DDL for field reports (new_farm_visits, weekly_reports).
// Dev: node scripts/ddl-field-reports.js
// Prod: only after a backup (node scripts/db-backup.js) and with ALLOW_PROD=1.
require("dotenv").config();
const { Pool } = require("@neondatabase/serverless");

(async () => {
    const url = process.env.DATABASE_URL || "";
    if (!url) throw new Error("DATABASE_URL is not set");
    if (url.includes("ep-dark-shape") && process.env.ALLOW_PROD !== "1") {
        throw new Error("Refusing to run on the production database (set ALLOW_PROD=1 after a backup)");
    }
    const pool = new Pool({ connectionString: url });
    const q = (s) => pool.query(s);
    await q(`CREATE TABLE IF NOT EXISTS new_farm_visits (
        id text PRIMARY KEY,
        organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
        officer_id text NOT NULL REFERENCES "user"(id),
        visit_date date NOT NULL,
        location text NOT NULL,
        farmer_name text NOT NULL,
        cap integer,
        feed text NOT NULL DEFAULT '',
        doc text NOT NULL DEFAULT '',
        company text NOT NULL DEFAULT '',
        note text NOT NULL DEFAULT '',
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q(`CREATE INDEX IF NOT EXISTS idx_new_farm_visits_org_officer_date ON new_farm_visits (organization_id, officer_id, visit_date)`);
    await q(`CREATE TABLE IF NOT EXISTS weekly_reports (
        id text PRIMARY KEY,
        organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
        officer_id text NOT NULL REFERENCES "user"(id),
        week_start date NOT NULL,
        week_end date NOT NULL,
        days jsonb NOT NULL,
        feed_condition text NOT NULL,
        market_condition text NOT NULL,
        doc_plan text NOT NULL,
        remarks text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT uq_weekly_reports_officer_week UNIQUE (officer_id, week_start)
    )`);
    const has = async (t) => (await pool.query(`SELECT count(*)::int n FROM information_schema.tables WHERE table_name=$1`, [t])).rows[0].n === 1;
    console.log("host:", new URL(url).hostname.split(".")[0]);
    for (const t of ["new_farm_visits", "weekly_reports"]) console.log(t, "present:", await has(t));
    await pool.end();
})().catch((e) => { console.error(e.message || e); process.exit(1); });
