// Idempotent DDL for the Money entry redesign: deposit purpose, optional bank, per-officer DOC rate.
// Dev: node scripts/ddl-money-redesign.js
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
    await q(`ALTER TABLE money_entries DROP CONSTRAINT IF EXISTS money_entries_purpose_check`);
    await q(`ALTER TABLE money_entries ADD CONSTRAINT money_entries_purpose_check CHECK (purpose IN ('broiler_sale','security_money','deposit'))`);
    await q(`ALTER TABLE money_entries ALTER COLUMN bank_code DROP NOT NULL`);
    await q(`ALTER TABLE member ADD COLUMN IF NOT EXISTS can_ask_price numeric NOT NULL DEFAULT 50`);
    const chk = (await q(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'money_entries_purpose_check'`)).rows;
    const col = (await q(`SELECT is_nullable FROM information_schema.columns WHERE table_name = 'money_entries' AND column_name = 'bank_code'`)).rows;
    const mem = (await q(`SELECT column_default FROM information_schema.columns WHERE table_name = 'member' AND column_name = 'can_ask_price'`)).rows;
    console.log(JSON.stringify({ purposeCheck: chk[0]?.def, bankCodeNullable: col[0]?.is_nullable, canAskPriceDefault: mem[0]?.column_default }));
    await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });
