import { relations, sql } from "drizzle-orm";
import {
  boolean,
  date,
  decimal,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar
} from "drizzle-orm/pg-core";
import type { FeedLine } from "@/modules/farmer-visits/lib/calc";

// =========================================================
// 1. ENUMS
// =========================================================

// Global Role: "ADMIN" can create organizations. "USER" is a standard signup.
export const globalRoleEnum = pgEnum("global_role", ["ADMIN", "USER"]);

// Org Role: "OWNER" (The Admin who made it), "MANAGER" (Approver), "OFFICER" (Worker)
export const orgRoleEnum = pgEnum("org_role", ["OWNER", "MANAGER", "OFFICER"]);

export const memberStatusEnum = pgEnum("member_status", ["PENDING", "ACTIVE", "REJECTED", "INACTIVE"]);
export const logTypeEnum = pgEnum("log_type", ["FEED", "MORTALITY", "NOTE", "CORRECTION", "SYSTEM", "SALES"]);


// =========================================================
// 2. AUTHENTICATION (Better Auth Standard)
// =========================================================

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  activeMode: text("active_mode").$type<"ADMIN" | "USER">().notNull().default("USER"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),

  // Custom Field for Global Admin logic
  globalRole: globalRoleEnum("global_role").default("USER").notNull(),
  isPro: boolean("is_pro").default(false).notNull(),
  proExpiresAt: timestamp("pro_expires_at", { withTimezone: true }), // null = never had Pro or no expiration set

  // Profile Details
  branchName: text("branch_name"),
  mobile: text("mobile"),

  twoFactorEnabled: boolean("two_factor_enabled"),
  expoPushToken: text("expo_push_token"),
});

export const featureRequest = pgTable("feature_request", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  feature: text("feature").notNull(), // e.g., "BULK_IMPORT"
  status: text("status").notNull().default("PENDING"), // PENDING, APPROVED, REJECTED
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("idx_feature_req_user").on(t.userId),
]);

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  // better-auth organization plugin field (required by its schema validation since 1.7)
  activeOrganizationId: text("active_organization_id"),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

export const twoFactor = pgTable("two_factor", {
  id: text("id").primaryKey(),
  secret: text("secret").notNull(),
  backupCodes: text("backup_codes").notNull(),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  // better-auth >= 1.7 two-factor plugin fields
  verified: boolean("verified").default(true),
  failedVerificationCount: integer("failed_verification_count").default(0),
  lockedUntil: timestamp("locked_until", { withTimezone: true }),
});


// =========================================================
// 3. MULTI-TENANCY (Organizations & Members)
// =========================================================

export const organization = pgTable("organization", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(),
  feedPricePerBag: decimal("feed_price_per_bag").default("3325"), // Default until changed
  docPricePerBird: decimal("doc_price_per_bird").default("41.5"),
  baseSellPrice: decimal("base_sell_price").default("145"),
  slug: text("slug").unique().notNull(), // for URLs like /app/my-farm
  // better-auth organization plugin fields (required by its schema validation since 1.7)
  logo: text("logo"),
  metadata: text("metadata"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),

  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// better-auth organization plugin invitation table. The app's own join flow uses
// `member.status`; this table exists because better-auth >= 1.7 validates that every
// table its plugins can write is present in the Drizzle schema.
export const invitation = pgTable("invitation", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role"),
  status: text("status").notNull().default("pending"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  inviterId: text("inviter_id").notNull().references(() => user.id, { onDelete: "cascade" }),
}, (t) => [
  index("idx_invitation_org_id").on(t.organizationId),
  index("idx_invitation_email").on(t.email),
]);

export const member = pgTable("member", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),

  // ROLE & STATUS
  role: orgRoleEnum("role").notNull().default("OFFICER"),
  status: memberStatusEnum("status").notNull().default("PENDING"),
  activeMode: text("active_mode").$type<"MANAGEMENT" | "OFFICER">().notNull().default("OFFICER"),

  // Access Level for Managers (VIEW or EDIT)
  accessLevel: text("access_level").$type<"VIEW" | "EDIT">().notNull().default("VIEW"),

  // DOC rate used for "Eligible: N DOC" in Money info (advance ÷ rate).
  canAskPrice: decimal("can_ask_price").notNull().default("50"),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  // A user can only join an org once
  uniqueIndex("unique_org_member").on(t.userId, t.organizationId),
  index("idx_member_org_id").on(t.organizationId),
  index("idx_member_user_id").on(t.userId),
]);


// Per-officer daily AI usage (presentation AI). Day is the Asia/Dhaka calendar day.
export const aiUsage = pgTable("ai_usage", {
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  day: date("day").notNull(),
  kind: text("kind").notNull(), // free text: "text" | "image" | "vision" | "voice", and "<kind>_try" attempt counters
  count: integer("count").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.userId, t.day, t.kind] })]);

// Account-wide daily AI caps (all users together) for the shared Cloudflare account. `day` is the UTC day
// (Cloudflare's free allocation resets at 00:00 UTC); kind is free text ("vision" | "image").
export const aiGlobalUsage = pgTable("ai_global_usage", {
  day: date("day").notNull(),
  kind: text("kind").notNull(),
  count: integer("count").notNull().default(0),
}, (t) => [primaryKey({ columns: [t.day, t.kind] })]);

// =========================================================
// 4. DOMAIN (Farmers, Cycles, History, Logs)
// =========================================================

export const pricePolicies = pgTable("price_policies", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  officerId: text("officer_id").references(() => user.id, { onDelete: "cascade" }),
  effectiveFrom: timestamp("effective_from", { withTimezone: true }).notNull(),
  feedPricePerBag: decimal("feed_price_per_bag").notNull(),
  docPricePerBird: decimal("doc_price_per_bird").notNull(),
  baseSellPrice: decimal("base_sell_price").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("idx_price_policies_org_id").on(t.organizationId),
  uniqueIndex("uq_price_policies_org_default_effective").on(t.organizationId, t.effectiveFrom).where(sql`${t.officerId} IS NULL`),
  uniqueIndex("uq_price_policies_org_officer_effective").on(t.organizationId, t.officerId, t.effectiveFrom).where(sql`${t.officerId} IS NOT NULL`),
  index("idx_price_policies_officer_id").on(t.officerId),
]);

export const farmer = pgTable("farmer", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(),
  location: text("location"), // Optional - farm location/address
  mobile: text("mobile"),     // Optional - farmer's mobile number
  code: text("code"),         // Optional - official farmer code; unique per org when set

  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  mainStock: real("main_stock").notNull(),
  totalConsumed: real("total_consumed").notNull().default(0),
  // STRICT OWNERSHIP: Only the officer who created this farmer can manage them
  officerId: text("officer_id").notNull().references(() => user.id),

  // SECURITY MONEY
  securityMoney: decimal("security_money").notNull().default("0"),

  // PROBLEMATIC FEED
  problematicFeed: decimal("problematic_feed").notNull().default("0"),
  problematicFeedUpdatedAt: timestamp("problematic_feed_updated_at", { withTimezone: true }),

  status: text("status").notNull().default("active"),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("idx_farmer_org_id").on(t.organizationId),
  index("idx_farmer_officer_id").on(t.officerId),
  // Case-Insensitive UNIQUE per Officer (Partial: only active farmers)
  uniqueIndex("unique_farmer_name_per_officer_ci").on(t.organizationId, t.officerId, t.name).where(sql`status = 'active'`),
  uniqueIndex("uq_farmer_code_per_org").on(t.organizationId, t.code).where(sql`code IS NOT NULL AND status = 'active'`),
]);

export const farmerSecurityMoneyLogs = pgTable("farmer_security_money_logs", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  farmerId: text("farmer_id").notNull().references(() => farmer.id, { onDelete: "cascade" }),

  previousAmount: decimal("previous_amount").notNull(),
  newAmount: decimal("new_amount").notNull(),

  changedBy: text("changed_by").notNull().references(() => user.id),
  changedAt: timestamp("changed_at", { withTimezone: true }).defaultNow().notNull(),
  reason: text("reason"),
}, (t) => [
  index("idx_security_logs_farmer_id").on(t.farmerId),
]);

// =========================================================
// MONEY INFO (per-farmer ledger: broiler sales +, security money −)
// =========================================================
export const moneyAccounts = pgTable("money_accounts", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  farmerId: text("farmer_id").notNull().unique().references(() => farmer.id, { onDelete: "cascade" }),
  openingBalance: decimal("opening_balance").notNull().default("0"),
  cutoffDate: timestamp("cutoff_date", { withTimezone: true }).notNull(),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const moneyEntries = pgTable("money_entries", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  officerId: text("officer_id").notNull().references(() => user.id),
  farmerId: text("farmer_id").notNull().references(() => farmer.id, { onDelete: "cascade" }),
  purpose: text("purpose").$type<"broiler_sale" | "security_money" | "deposit">().notNull(),
  entryDate: timestamp("entry_date", { withTimezone: true }).notNull(),
  amount: decimal("amount"),                 // security_money and deposit; broiler_sale is computed from its sales
  bankCode: text("bank_code"),               // null for broiler_sale entries made after the redesign
  fromBankCode: text("from_bank_code"),
  bankNote: text("bank_note").$type<"NPSB" | "BFTN" | "EFTN" | "RTGS">(),
  bankCharge: decimal("bank_charge"),
  branchName: text("branch_name"),
  orderNo: text("order_no"),
  note: text("note"),
  status: text("status").$type<"active" | "reverted">().notNull().default("active"),
  revertReason: text("revert_reason"),
  revertedAmount: decimal("reverted_amount"),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("idx_money_entries_farmer").on(t.farmerId),
  index("idx_money_entries_org_officer").on(t.organizationId, t.officerId),
]);

export const moneyEntrySales = pgTable("money_entry_sales", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  entryId: text("entry_id").notNull().references(() => moneyEntries.id, { onDelete: "cascade" }),
  // restrict: a sale in an entry never vanishes silently; sale-guard clears reverted links before deletes
  saleEventId: text("sale_event_id").notNull().references(() => saleEvents.id, { onDelete: "restrict" }),
  active: boolean("active").notNull().default(true), // mirrors entry status; partial unique below
}, (t) => [
  index("idx_money_entry_sales_entry").on(t.entryId),
  uniqueIndex("uq_money_entry_sales_active_sale").on(t.saleEventId).where(sql`active = true`),
]);

export const moneyEntryLogs = pgTable("money_entry_logs", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  entryId: text("entry_id").notNull().references(() => moneyEntries.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // "Created" | "Sales changed" | "Date changed" | "Bank changed" | "Amount changed" | "Order no changed" | "Note changed" | "Reverted"
  reason: text("reason"),
  changedBy: text("changed_by").notNull().references(() => user.id),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("idx_money_entry_logs_entry").on(t.entryId)]);

export const moneyAccountLogs = pgTable("money_account_logs", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  farmerId: text("farmer_id").notNull().references(() => farmer.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(), // "Opened" | "Opening balance changed" | "Cutoff date changed"
  changedBy: text("changed_by").notNull().references(() => user.id),
  changedAt: timestamp("changed_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("idx_money_account_logs_farmer").on(t.farmerId)]);

export const bankBranches = pgTable("bank_branches", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  bankCode: text("bank_code").notNull(),
  name: text("name").notNull(),
  routingNo: text("routing_no"),
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }), // null = seeded
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("idx_bank_branches_bank_name").on(t.bankCode, t.name)]);

export const moneyEntriesRelations = relations(moneyEntries, ({ many, one }) => ({
  sales: many(moneyEntrySales),
  logs: many(moneyEntryLogs),
  farmer: one(farmer, { fields: [moneyEntries.farmerId], references: [farmer.id] }),
}));
export const moneyEntrySalesRelations = relations(moneyEntrySales, ({ one }) => ({
  entry: one(moneyEntries, { fields: [moneyEntrySales.entryId], references: [moneyEntries.id] }),
  saleEvent: one(saleEvents, { fields: [moneyEntrySales.saleEventId], references: [saleEvents.id] }),
}));
export const moneyEntryLogsRelations = relations(moneyEntryLogs, ({ one }) => ({
  entry: one(moneyEntries, { fields: [moneyEntryLogs.entryId], references: [moneyEntries.id] }),
}));

export const cycles = pgTable("cycles", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull(), // e.g., "Batch-2024-A"

  // Ownership
  farmerId: text("farmer_id").notNull().references(() => farmer.id, { onDelete: "cascade" }),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),

  // Data
  doc: integer("doc").notNull(), // Day Old Chicks count
  // Every bird that left the house: sold AND rejected. Sold alone is birdsOut - birdsRejected.
  birdsOut: integer("birds_out").notNull().default(0),
  birdsRejected: integer("birds_rejected").notNull().default(0),
  intake: real("intake").notNull().default(0),
  mortality: integer("mortality").notNull().default(0),
  age: integer("age").notNull().default(0),
  status: text("status").notNull().default("active"),
  birdType: text("bird_type"),
  officialInputDate: timestamp("official_input_date", { withTimezone: true }),

  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("idx_cycles_org_id").on(t.organizationId),
  index("idx_cycles_farmer_id").on(t.farmerId),
]);

// ARCHIVE TABLE: Stores completed cycles
export const cycleHistory = pgTable("cycle_history", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),

  cycleName: text("cycle_name").notNull(),
  farmerId: text("farmer_id").notNull().references(() => farmer.id, { onDelete: "cascade" }),
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),

  // Snapshot of final stats
  doc: integer("doc").notNull(),
  // Every bird that left the house: sold AND rejected.
  birdsOut: integer("birds_out").notNull().default(0),
  birdsRejected: integer("birds_rejected").notNull().default(0),
  finalIntake: real("final_intake").notNull(),
  mortality: integer("mortality").notNull(),
  age: integer("age").notNull(),

  status: text("status").notNull().default("archived"),
  startDate: timestamp("start_date", { withTimezone: true }).notNull(),
  endDate: timestamp("end_date", { withTimezone: true }).defaultNow().notNull(),
  birdType: text("bird_type"),
  officialInputDate: timestamp("official_input_date", { withTimezone: true }),
}, (t) => [
  index("idx_history_org_id").on(t.organizationId),
  index("idx_history_farmer_id").on(t.farmerId),
]);

export const cycleLogs = pgTable("cycle_logs", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),

  // Can belong to EITHER an active Cycle OR a History record
  // "Set null" on cycleId allows the log to persist even if the active cycle row is deleted/archived
  cycleId: text("cycle_id").references(() => cycles.id, { onDelete: "set null" }),
  historyId: text("history_id").references(() => cycleHistory.id, { onDelete: "cascade" }),

  userId: text("user_id").notNull().references(() => user.id),

  type: logTypeEnum("type").notNull(),
  valueChange: doublePrecision("value_change").notNull(),

  // Audit fields
  previousValue: doublePrecision("previous_value"),
  newValue: doublePrecision("new_value"),
  note: text("note"),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  isReverted: boolean("is_reverted").default(false).notNull(),
}, (t) => [
  index("idx_logs_cycle_id").on(t.cycleId),
  index("idx_logs_history_id").on(t.historyId),
]);

// Global standard growth table (Ross), days 0..40. Seeded by scripts/seed-standard-values.ts.
export const standardValues = pgTable("standard_values", {
  day: integer("day").primaryKey(),
  dailyFeedG: integer("daily_feed_g").notNull(),
  bodyWeightG: integer("body_weight_g").notNull(),
  fcr: decimal("fcr", { precision: 6, scale: 3 }),
});

// Farmer visit reports. Like cycle_logs, a report belongs to EITHER an active cycle OR a
// history record: endCycleLogic and the reopen paths move it between the two.
export const farmerVisitReports = pgTable("farmer_visit_reports", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  farmerId: text("farmer_id").notNull().references(() => farmer.id, { onDelete: "cascade" }),
  cycleId: text("cycle_id").references(() => cycles.id, { onDelete: "cascade" }),
  historyId: text("history_id").references(() => cycleHistory.id, { onDelete: "cascade" }),
  createdBy: text("created_by").notNull().references(() => user.id),

  visitDate: date("visit_date", { mode: "string" }).notNull(),
  cycleName: text("cycle_name").notNull(),
  age: integer("age").notNull(),
  docCount: integer("doc_count").notNull(),
  strain: text("strain"),

  todayMortality: integer("today_mortality").notNull().default(0),
  totalMortality: integer("total_mortality").notNull().default(0),

  avgWeightG: integer("avg_weight_g").notNull().default(0),
  stdWeightG: integer("std_weight_g"),
  stdFcr: decimal("std_fcr", { precision: 6, scale: 3 }),
  avgFcr: decimal("avg_fcr", { precision: 6, scale: 3 }).notNull().default("0"),

  feedLines: jsonb("feed_lines").$type<FeedLine[]>().notNull().default([]),

  litter: text("litter").notNull().default(""),
  disease: text("disease").notNull().default(""),
  medicine: text("medicine").notNull().default(""),
  suggestions: text("suggestions").notNull().default(""),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  unique("uq_visit_cycle_date").on(t.cycleId, t.visitDate),
  index("idx_visit_org_date").on(t.organizationId, t.visitDate),
  index("idx_visit_farmer_id").on(t.farmerId),
  index("idx_visit_history_id").on(t.historyId),
]);

// db/schema.ts
export const stockLogs = pgTable("stock_logs", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),

  farmerId: text("farmer_id").references(() => farmer.id),
  amount: decimal("amount").notNull(), // Positive for Add, Negative for Deduct
  type: varchar("type", { length: 50 }).notNull(), // "RESTOCK", "CYCLE_CLOSE", "CORRECTION", "INITIAL"
  referenceId: varchar("reference_id"), // ID of the Cycle or Restock Event
  driverName: text("driver_name"), // Added for bulk imports
  note: text("note"),
  feedType: text("feed_type"), // Freeform feed variety label (e.g. "B1", "B2"), nullable — matches feedOrderItems.feedType convention

  balanceAfter: decimal("balance_after"), // Running balance snapshot after this transaction
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
}, (t) => [
  index("idx_stock_logs_farmer_id").on(t.farmerId),
]);

// =========================================================
// 4b. SALES TRACKING
// =========================================================

// Sale Events - Records actual sale transactions
export const saleEvents = pgTable("sale_events", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  cycleId: text("cycle_id").references(() => cycles.id, { onDelete: "set null" }),
  historyId: text("history_id").references(() => cycleHistory.id, { onDelete: "cascade" }),

  // Location (farmer name from DB via cycle→farmer relation)
  location: text("location").notNull(),
  party: text("party"), // Buyer/party name

  // Sale Data
  saleDate: timestamp("sale_date", { withTimezone: true }).notNull().defaultNow(),
  houseBirds: integer("house_birds").notNull(), // Birds at start of cycle
  birdsSold: integer("birds_sold").notNull(),
  birdsRejected: integer("birds_rejected").notNull().default(0),
  totalMortality: integer("total_mortality").notNull(),

  age: integer("age"), // Snapshot of bird age at the time of sale

  totalWeight: decimal("total_weight").notNull(), // kg
  avgWeight: decimal("avg_weight").notNull(), // kg per bird
  pricePerKg: decimal("price_per_kg").notNull(),
  totalAmount: decimal("total_amount").notNull(),

  // Payment
  cashReceived: decimal("cash_received").default("0"),
  depositReceived: decimal("deposit_received").default("0"),

  // Dynamic feed arrays as JSON: [{type: "B1", bags: 15}, {type: "B2", bags: 38}]
  feedConsumed: text("feed_consumed").notNull(),
  feedStock: text("feed_stock").notNull(),

  medicineCost: decimal("medicine_cost").default("0"),
  selectedReportId: text("selected_report_id"),
  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("idx_sale_events_cycle_id").on(t.cycleId),
  index("idx_sale_events_history_id").on(t.historyId),
]);

// Sale Reports - Multiple reports per event for adjustments
export const saleReports = pgTable("sale_reports", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  saleEventId: text("sale_event_id").notNull().references(() => saleEvents.id, { onDelete: "cascade" }),

  birdsSold: integer("birds_sold").notNull(),
  birdsRejected: integer("birds_rejected").notNull().default(0),
  totalMortality: integer("total_mortality").default(0),
  totalWeight: decimal("total_weight").notNull(),
  pricePerKg: decimal("price_per_kg").notNull(),
  totalAmount: decimal("total_amount").notNull(),
  avgWeight: decimal("avg_weight").notNull(),
  // Financial Adjustments
  cashReceived: decimal("cash_received").default("0"),
  depositReceived: decimal("deposit_received").default("0"),
  medicineCost: decimal("medicine_cost").default("0"),

  adjustmentNote: text("adjustment_note"),
  party: text("party"),
  feedConsumed: text("feed_consumed"), // JSON stringified array
  feedStock: text("feed_stock"),       // JSON stringified array

  age: integer("age"), // Snapshot of bird age at the time of report generation

  // Historical Pricing Context
  feedPriceUsed: decimal("feed_price_used"),
  docPriceUsed: decimal("doc_price_used"),
  recoveryPrice: decimal("recovery_price"),
  saleDate: timestamp("sale_date", { withTimezone: true }),
  officialInputDate: timestamp("official_input_date", { withTimezone: true }),

  createdBy: text("created_by").notNull().references(() => user.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("idx_sale_reports_event_id").on(t.saleEventId),
]);

// 4c. PERFORMANCE METRICS (AGGREGATED)
// =========================================================

export const saleMetrics = pgTable("sale_metrics", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),

  // Link to cycle (not individual sales)
  cycleId: text("cycle_id").references(() => cycles.id, { onDelete: "set null" }),
  historyId: text("history_id").references(() => cycleHistory.id, { onDelete: "cascade" }),
  // ONE of these must be set - metrics belong to a cycle, active or archived

  // Calculated Production Metrics (for the ENTIRE cycle, all sales combined)
  fcr: decimal("fcr", { precision: 10, scale: 2 }).notNull(),
  epi: decimal("epi", { precision: 10, scale: 2 }).notNull(),
  survivalRate: decimal("survival_rate", { precision: 5, scale: 2 }).notNull(),
  averageWeight: decimal("average_weight", { precision: 10, scale: 3 }).notNull(), // kg per bird

  // Total birds (all sales combined)
  totalBirdsSold: integer("total_birds_sold").notNull(),
  totalBirdsRejected: integer("total_birds_rejected").notNull().default(0),
  totalDoc: integer("total_doc").notNull(),
  totalMortality: integer("total_mortality").notNull(),
  averageAge: decimal("average_age", { precision: 5, scale: 2 }).notNull(),

  // Financial Metrics (entire cycle)
  docCost: decimal("doc_cost").notNull(), // DOC × DOC_PRICE_PER_BIRD
  feedCost: decimal("feed_cost").notNull(), // total feed × FEED_PRICE_PER_BAG
  medicineCost: decimal("medicine_cost").notNull(),
  totalRevenue: decimal("total_revenue").notNull(),
  netProfit: decimal("net_profit").notNull(), // revenue - all costs

  // Metadata (audit trail - what prices were used)
  feedPriceUsed: decimal("feed_price_used").notNull().default("3220"),
  docPriceUsed: decimal("doc_price_used").notNull().default("41.5"),
  recoveryPrice: decimal("recovery_price"), // Per-cycle base selling price, nullable (defaults to BASE_SELLING_PRICE when null)
  calculatedAt: timestamp("calculated_at", { withTimezone: true }).notNull().defaultNow(),
  lastRecalculatedAt: timestamp("last_recalculated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("idx_sale_metrics_cycle").on(t.cycleId),
  index("idx_sale_metrics_history").on(t.historyId),
  // Only ONE metrics row per cycle
  unique("unique_cycle_metrics").on(t.cycleId),
  unique("unique_history_metrics").on(t.historyId),
]);


// =========================================================
// 5. RELATIONS
// =========================================================

export const userRelations = relations(user, ({ many }) => ({
  memberships: many(member),
}));

export const organizationRelations = relations(organization, ({ many }) => ({
  members: many(member),
  farmers: many(farmer),
  pricePolicies: many(pricePolicies),
}));

export const memberRelations = relations(member, ({ one }) => ({
  user: one(user, { fields: [member.userId], references: [user.id] }),
  organization: one(organization, { fields: [member.organizationId], references: [organization.id] }),
}));

export const pricePoliciesRelations = relations(pricePolicies, ({ one }) => ({
  organization: one(organization, { fields: [pricePolicies.organizationId], references: [organization.id] }),
  officer: one(user, { fields: [pricePolicies.officerId], references: [user.id] }),
}));

export const farmerRelations = relations(farmer, ({ one, many }) => ({
  organization: one(organization, { fields: [farmer.organizationId], references: [organization.id] }),
  officer: one(user, { fields: [farmer.officerId], references: [user.id] }),
  cycles: many(cycles),
  history: many(cycleHistory),
}));

export const cycleRelations = relations(cycles, ({ one, many }) => ({
  farmer: one(farmer, { fields: [cycles.farmerId], references: [farmer.id] }),
  logs: many(cycleLogs),
  saleEvents: many(saleEvents),
}));

export const historyRelations = relations(cycleHistory, ({ one, many }) => ({
  farmer: one(farmer, { fields: [cycleHistory.farmerId], references: [farmer.id] }),
  logs: many(cycleLogs),
  saleEvents: many(saleEvents),
}));

export const logRelations = relations(cycleLogs, ({ one }) => ({
  cycle: one(cycles, { fields: [cycleLogs.cycleId], references: [cycles.id] }),
  history: one(cycleHistory, { fields: [cycleLogs.historyId], references: [cycleHistory.id] }),
  editor: one(user, { fields: [cycleLogs.userId], references: [user.id] })
}));

export const securityLogRelations = relations(farmerSecurityMoneyLogs, ({ one }) => ({
  farmer: one(farmer, { fields: [farmerSecurityMoneyLogs.farmerId], references: [farmer.id] }),
  editor: one(user, { fields: [farmerSecurityMoneyLogs.changedBy], references: [user.id] }),
}));

export const saleEventRelations = relations(saleEvents, ({ one, many }) => ({
  cycle: one(cycles, { fields: [saleEvents.cycleId], references: [cycles.id] }),
  history: one(cycleHistory, { fields: [saleEvents.historyId], references: [cycleHistory.id] }),
  createdByUser: one(user, { fields: [saleEvents.createdBy], references: [user.id] }),
  reports: many(saleReports),
  selectedReport: one(saleReports, { fields: [saleEvents.selectedReportId], references: [saleReports.id] }),
}));

export const saleReportRelations = relations(saleReports, ({ one }) => ({
  saleEvent: one(saleEvents, { fields: [saleReports.saleEventId], references: [saleEvents.id] }),
  createdByUser: one(user, { fields: [saleReports.createdBy], references: [user.id] }),
}));

// =========================================================
// 6. NOTIFICATIONS
// =========================================================

export const notificationTypeEnum = pgEnum("notification_type", ["INFO", "WARNING", "CRITICAL", "SUCCESS", "UPDATE", "SALES"]);
export const feedOrderStatusEnum = pgEnum("feed_order_status", ["PENDING", "CONFIRMED"]);

export const notification = pgTable("notification", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  organizationId: text("organization_id").references(() => organization.id, { onDelete: "cascade" }),

  title: text("title").notNull(),
  message: text("message").notNull(),
  details: text("details"),
  type: notificationTypeEnum("type").notNull().default("INFO"),
  link: text("link"),

  isRead: boolean("is_read").notNull().default(false),
  metadata: text("metadata"), // Storing JSON as text to be safe with all drivers, or use json() if postgres specific

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("idx_notification_user").on(t.userId),
  index("idx_notification_org").on(t.organizationId),
  index("idx_notification_created").on(t.createdAt),
]);

// =========================================================
// 7. FEED ORDERS
// =========================================================

export const feedOrders = pgTable("feed_orders", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  orgId: text("org_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  officerId: text("officer_id").notNull().references(() => user.id),

  orderDate: timestamp("order_date", { withTimezone: true }).notNull(),
  deliveryDate: timestamp("delivery_date", { withTimezone: true }).notNull(),
  status: feedOrderStatusEnum("status").notNull().default("PENDING"),
  driverName: text("driver_name"),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("idx_feed_order_org").on(t.orgId),
  index("idx_feed_order_officer").on(t.officerId),
]);

export const feedOrderItems = pgTable("feed_order_items", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  feedOrderId: text("feed_order_id").notNull().references(() => feedOrders.id, { onDelete: "cascade" }),
  farmerId: text("farmer_id").notNull().references(() => farmer.id, { onDelete: "cascade" }),

  // e.g. "B1", "B2"
  feedType: text("feed_type").notNull(),
  // e.g. 10, 20
  quantity: integer("quantity").notNull(),

  // UI rendering metadata to keep duplicated farmers as separate blocks with overrides
  groupId: text("group_id"),
  locationOverride: text("location_override"),
  mobileOverride: text("mobile_override"),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("idx_feed_order_item_order").on(t.feedOrderId),
]);

export const feedOrderRelations = relations(feedOrders, ({ many, one }) => ({
  items: many(feedOrderItems),
  organization: one(organization, { fields: [feedOrders.orgId], references: [organization.id] }),
  officer: one(user, { fields: [feedOrders.officerId], references: [user.id] }),
}));

export const feedOrderItemRelations = relations(feedOrderItems, ({ one }) => ({
  order: one(feedOrders, { fields: [feedOrderItems.feedOrderId], references: [feedOrders.id] }),
  farmer: one(farmer, { fields: [feedOrderItems.farmerId], references: [farmer.id] }),
}));

// =========================================================
// 8. DOC ORDERS
// =========================================================

export const docOrderStatusEnum = pgEnum("doc_order_status", ["PENDING", "CONFIRMED"]);

export const birdTypes = pgTable("bird_types", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  name: text("name").notNull().unique(), // e.g., "Ross A", "EP A"
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const docOrders = pgTable("doc_orders", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  orgId: text("org_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  officerId: text("officer_id").notNull().references(() => user.id),

  orderDate: timestamp("order_date", { withTimezone: true }).notNull(),
  status: docOrderStatusEnum("status").notNull().default("PENDING"),

  // Optional metadata if needed, like "Branch Name" could be stored or just used for message generation.
  // The user requested "Branch Name" for the message. We might not strictly need to store it if it's transient, 
  // but better to store it if they want to edit it later.
  branchName: text("branch_name"),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("idx_doc_order_org").on(t.orgId),
  index("idx_doc_order_officer").on(t.officerId),
]);

export const docOrderItems = pgTable("doc_order_items", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  docOrderId: text("doc_order_id").notNull().references(() => docOrders.id, { onDelete: "cascade" }),
  farmerId: text("farmer_id").notNull().references(() => farmer.id, { onDelete: "cascade" }),

  birdType: text("bird_type").notNull(), // Stored as string, picked from birdTypes
  docCount: integer("doc_count").notNull(),
  isContract: boolean("is_contract").default(false).notNull(),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("idx_doc_order_item_order").on(t.docOrderId),
]);

export const docOrderRelations = relations(docOrders, ({ many, one }) => ({
  items: many(docOrderItems),
  organization: one(organization, { fields: [docOrders.orgId], references: [organization.id] }),
  officer: one(user, { fields: [docOrders.officerId], references: [user.id] }),
}));

export const docOrderItemRelations = relations(docOrderItems, ({ one }) => ({
  order: one(docOrders, { fields: [docOrderItems.docOrderId], references: [docOrders.id] }),
  farmer: one(farmer, { fields: [docOrderItems.farmerId], references: [farmer.id] }),
}));

// =========================================================
// 9. SALE ORDERS (Broiler Sale Plans)
// =========================================================

export const saleOrders = pgTable("sale_orders", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  orgId: text("org_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  officerId: text("officer_id").notNull().references(() => user.id),

  orderDate: timestamp("order_date", { withTimezone: true }).notNull(),
  branchName: text("branch_name"),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("idx_sale_order_org").on(t.orgId),
  index("idx_sale_order_officer").on(t.officerId),
]);

export const saleOrderItems = pgTable("sale_order_items", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  saleOrderId: text("sale_order_id").notNull().references(() => saleOrders.id, { onDelete: "cascade" }),
  farmerId: text("farmer_id").notNull().references(() => farmer.id, { onDelete: "cascade" }),

  totalWeight: real("total_weight").notNull().default(0),
  totalDoc: integer("total_doc").notNull().default(0),
  avgWeight: text("avg_weight"), // Stored as text for ranges like "1.70-1.80"
  age: integer("age").notNull().default(0),

  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => [
  index("idx_sale_order_item_order").on(t.saleOrderId),
]);

export const saleOrderRelations = relations(saleOrders, ({ many, one }) => ({
  items: many(saleOrderItems),
  organization: one(organization, { fields: [saleOrders.orgId], references: [organization.id] }),
  officer: one(user, { fields: [saleOrders.officerId], references: [user.id] }),
}));

export const saleOrderItemRelations = relations(saleOrderItems, ({ one }) => ({
  order: one(saleOrders, { fields: [saleOrderItems.saleOrderId], references: [saleOrders.id] }),
  farmer: one(farmer, { fields: [saleOrderItems.farmerId], references: [farmer.id] }),
}));

// =========================================================
// FIELD REPORTS: new farm (prospect) visits + weekly reports
// =========================================================

// A visit to a farm that is not in the app. Never creates a farmer.
export const newFarmVisits = pgTable("new_farm_visits", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  officerId: text("officer_id").notNull().references(() => user.id),
  visitDate: date("visit_date", { mode: "string" }).notNull(),
  location: text("location").notNull(),
  farmerName: text("farmer_name").notNull(),
  cap: integer("cap"),
  feed: text("feed").notNull().default(""),
  doc: text("doc").notNull().default(""),
  company: text("company").notNull().default(""),
  note: text("note").notNull().default(""),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("idx_new_farm_visits_org_officer_date").on(t.organizationId, t.officerId, t.visitDate),
]);

export type WeeklyReportDay = { date: string; newFarm: number; oldFarm: number };

// Saturday..Thursday report. Saving the same week again updates it (unique officer + week_start).
export const weeklyReports = pgTable("weekly_reports", {
  id: text("id").primaryKey().$defaultFn(() => crypto.randomUUID()),
  organizationId: text("organization_id").notNull().references(() => organization.id, { onDelete: "cascade" }),
  officerId: text("officer_id").notNull().references(() => user.id),
  weekStart: date("week_start", { mode: "string" }).notNull(),
  weekEnd: date("week_end", { mode: "string" }).notNull(),
  days: jsonb("days").$type<WeeklyReportDay[]>().notNull(),
  feedCondition: text("feed_condition").notNull(),
  marketCondition: text("market_condition").notNull(),
  docPlan: text("doc_plan").notNull(),
  remarks: text("remarks").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  unique("uq_weekly_reports_officer_week").on(t.officerId, t.weekStart),
]);
