// Idempotent DDL for Money info (farmer.code, money_* tables, bank_branches).
// Dev: node scripts/ddl-money-info.js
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
    await q(`ALTER TABLE farmer ADD COLUMN IF NOT EXISTS code text`);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS uq_farmer_code_per_org ON farmer (organization_id, code) WHERE code IS NOT NULL`);
    await q(`CREATE TABLE IF NOT EXISTS money_accounts (
        id text PRIMARY KEY,
        farmer_id text NOT NULL UNIQUE REFERENCES farmer(id) ON DELETE CASCADE,
        opening_balance numeric NOT NULL DEFAULT 0,
        cutoff_date timestamptz NOT NULL,
        created_by text NOT NULL REFERENCES "user"(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q(`CREATE TABLE IF NOT EXISTS money_entries (
        id text PRIMARY KEY,
        organization_id text NOT NULL REFERENCES organization(id) ON DELETE CASCADE,
        officer_id text NOT NULL REFERENCES "user"(id),
        farmer_id text NOT NULL REFERENCES farmer(id) ON DELETE CASCADE,
        purpose text NOT NULL CHECK (purpose IN ('broiler_sale','security_money')),
        entry_date timestamptz NOT NULL,
        amount numeric,
        bank_code text NOT NULL,
        from_bank_code text,
        bank_note text CHECK (bank_note IS NULL OR bank_note IN ('NPSB','BFTN','EFTN','RTGS')),
        bank_charge numeric,
        branch_name text,
        order_no text,
        note text,
        status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','reverted')),
        revert_reason text,
        reverted_amount numeric,
        created_by text NOT NULL REFERENCES "user"(id),
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q(`CREATE INDEX IF NOT EXISTS idx_money_entries_farmer ON money_entries (farmer_id)`);
    await q(`CREATE INDEX IF NOT EXISTS idx_money_entries_org_officer ON money_entries (organization_id, officer_id)`);
    await q(`CREATE TABLE IF NOT EXISTS money_entry_sales (
        id text PRIMARY KEY,
        entry_id text NOT NULL REFERENCES money_entries(id) ON DELETE CASCADE,
        sale_event_id text NOT NULL REFERENCES sale_events(id) ON DELETE CASCADE,
        active boolean NOT NULL DEFAULT true
    )`);
    await q(`CREATE INDEX IF NOT EXISTS idx_money_entry_sales_entry ON money_entry_sales (entry_id)`);
    await q(`CREATE UNIQUE INDEX IF NOT EXISTS uq_money_entry_sales_active_sale ON money_entry_sales (sale_event_id) WHERE active = true`);
    await q(`CREATE TABLE IF NOT EXISTS money_entry_logs (
        id text PRIMARY KEY,
        entry_id text NOT NULL REFERENCES money_entries(id) ON DELETE CASCADE,
        kind text NOT NULL,
        reason text,
        changed_by text NOT NULL REFERENCES "user"(id),
        changed_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q(`CREATE INDEX IF NOT EXISTS idx_money_entry_logs_entry ON money_entry_logs (entry_id)`);
    await q(`CREATE TABLE IF NOT EXISTS money_account_logs (
        id text PRIMARY KEY,
        farmer_id text NOT NULL REFERENCES farmer(id) ON DELETE CASCADE,
        kind text NOT NULL,
        changed_by text NOT NULL REFERENCES "user"(id),
        changed_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q(`CREATE INDEX IF NOT EXISTS idx_money_account_logs_farmer ON money_account_logs (farmer_id)`);
    await q(`CREATE TABLE IF NOT EXISTS bank_branches (
        id text PRIMARY KEY,
        bank_code text NOT NULL,
        name text NOT NULL,
        routing_no text,
        organization_id text REFERENCES organization(id) ON DELETE CASCADE,
        created_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q(`CREATE INDEX IF NOT EXISTS idx_bank_branches_bank_name ON bank_branches (bank_code, name)`);
    const has = async (t) => (await pool.query(`SELECT count(*)::int n FROM information_schema.tables WHERE table_name=$1`, [t])).rows[0].n === 1;
    console.log("host:", new URL(url).hostname.split(".")[0]);
    for (const t of ["money_accounts", "money_entries", "money_entry_sales", "money_entry_logs", "money_account_logs", "bank_branches"]) {
        console.log(t, "present:", await has(t));
    }
    await pool.end();
})().catch((e) => { console.error(e.message || e); process.exit(1); });
