// Idempotent DDL for the ai_usage table (presentation AI daily limits, per user, Asia/Dhaka day) and the
// ai_global_usage table (account-wide daily caps for the shared Cloudflare account, UTC day).
// Dev: node scripts/ddl-ai-usage.js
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
    await pool.query(`CREATE TABLE IF NOT EXISTS ai_usage (
        user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
        day date NOT NULL,
        kind text NOT NULL,
        count integer NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, day, kind)
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS ai_global_usage (
        day date NOT NULL,
        kind text NOT NULL,
        count integer NOT NULL DEFAULT 0,
        PRIMARY KEY (day, kind)
    )`);
    const has = async (t) => (await pool.query(`SELECT count(*)::int n FROM information_schema.tables WHERE table_name=$1`, [t])).rows[0].n === 1;
    console.log("host:", new URL(url).hostname.split(".")[0]);
    console.log("ai_usage present:", await has("ai_usage"));
    console.log("ai_global_usage present:", await has("ai_global_usage"));
    await pool.end();
})().catch((e) => { console.error(e.message || e); process.exit(1); });
