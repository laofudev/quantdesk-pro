import {
  bigint, boolean, double, index, int, longtext, mysqlEnum, mysqlTable,
  primaryKey, serial, text, timestamp, uniqueIndex, varchar,
} from "drizzle-orm/mysql-core";

export const users = mysqlTable("users", {
  id: serial("id").primaryKey(),
  unionId: varchar("unionId", { length: 255 }).notNull().unique(),
  name: varchar("name", { length: 255 }),
  email: varchar("email", { length: 320 }),
  avatar: text("avatar"),
  username: varchar("username", { length: 64 }).unique(),
  passwordHash: text("password_hash"),
  role: mysqlEnum("role", ["user", "admin"]).default("user").notNull(),
  createdAt: timestamp("createdAt").defaultNow().notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull().$onUpdate(() => new Date()),
  lastSignInAt: timestamp("lastSignInAt").defaultNow().notNull(),
});
export type User = typeof users.$inferSelect;
export type InsertUser = typeof users.$inferInsert;

export const authSessions = mysqlTable("auth_sessions", {
  id: varchar("id", { length: 36 }).primaryKey(),
  userId: bigint("user_id", { mode: "number", unsigned: true }).notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: varchar("token_hash", { length: 64 }).notNull().unique(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  lastSeenAt: timestamp("last_seen_at").defaultNow().notNull(),
  expiresAt: timestamp("expires_at").notNull(),
}, (t) => ({ userIdx: index("idx_auth_sessions_user").on(t.userId), expiryIdx: index("idx_auth_sessions_expiry").on(t.expiresAt) }));
export type AuthSession = typeof authSessions.$inferSelect;

export const credentials = mysqlTable("provider_credentials", {
  id: serial("id").primaryKey(),
  userId: bigint("userId", { mode: "number", unsigned: true }).notNull(),
  provider: varchar("provider", { length: 20 }).default("fuyao").notNull(),
  ciphertext: text("ciphertext").notNull(),
  iv: varchar("iv", { length: 64 }).notNull(),
  authTag: varchar("authTag", { length: 64 }).notNull(),
  masked: varchar("masked", { length: 80 }).notNull(),
  allowBackground: boolean("allowBackground").default(false).notNull(),
  updatedAt: timestamp("updatedAt").defaultNow().notNull().$onUpdate(() => new Date()),
}, (t) => ({
  userProvider: uniqueIndex("uq_provider_credential").on(t.userId, t.provider),
}));

export const tradingDays = mysqlTable("trading_days", {
  date: varchar("date", { length: 10 }).primaryKey(),
});

export const securities = mysqlTable("securities", {
  code: varchar("code", { length: 16 }).primaryKey(),
  name: varchar("name", { length: 100 }).notNull(),
  exchange: varchar("exchange", { length: 8 }),
  board: varchar("board", { length: 20 }).notNull(),
  industry: varchar("industry", { length: 100 }).default("未知").notNull(),
  listDate: varchar("list_date", { length: 10 }),
  delistDate: varchar("delist_date", { length: 10 }),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
}, (t) => ({ nameIdx: index("idx_securities_name").on(t.name) }));

export const dailyBars = mysqlTable("daily_bars", {
  code: varchar("code", { length: 16 }).notNull(),
  date: varchar("date", { length: 10 }).notNull(),
  open: double("open").notNull(), high: double("high").notNull(),
  low: double("low").notNull(), close: double("close").notNull(),
  preClose: double("pre_close"), volume: double("volume").notNull(),
  amount: double("amount"), adjFactor: double("adj_factor").default(1).notNull(),
  suspended: boolean("suspended").default(false).notNull(),
  adjust: varchar("adjust", { length: 12 }).default("raw").notNull(),
  complete: boolean("complete").default(false).notNull(),
  src: varchar("src", { length: 20 }).default("fuyao").notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.code, t.date, t.adjust] }), dateIdx: index("idx_bars_date").on(t.date) }));

export const auctionSnapshots = mysqlTable("auction_snapshots", {
  date: varchar("date", { length: 10 }).notNull(),
  stage: mysqlEnum("stage", ["live", "final"]).notNull(),
  capturedAt: bigint("captured_at", { mode: "number" }).notNull(),
  code: varchar("code", { length: 16 }).notNull(),
  name: varchar("name", { length: 100 }),
  gap: double("gap"), price: double("price"), volume: double("volume"),
  amount: double("amount"), volRatio: double("vol_ratio"), turnover: double("turnover"),
  floatMcap: double("float_mcap"), preClose: double("pre_close"),
  auctionHigh: double("auction_high"), auctionLow: double("auction_low"), auctionVwap: double("auction_vwap"),
  late: boolean("late").default(false).notNull(), rawJson: longtext("raw_json"),
  src: varchar("src", { length: 20 }).default("fuyao").notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.date, t.stage, t.capturedAt, t.code] }), lookupIdx: index("idx_auction_lookup").on(t.date, t.stage, t.capturedAt) }));

export const auctionCaptures = mysqlTable("auction_captures", {
  date: varchar("date", { length: 10 }).notNull(),
  stage: mysqlEnum("stage", ["live", "final"]).notNull(),
  capturedAt: bigint("captured_at", { mode: "number" }).notNull(),
  expected: int("expected").notNull(), got: int("got").notNull(),
  nonNullGap: int("non_null_gap").notNull(), status: varchar("status", { length: 20 }).notNull(),
  late: boolean("late").default(false).notNull(), ms: int("ms").notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.date, t.stage, t.capturedAt] }) }));

export const runs = mysqlTable("runs", {
  runId: varchar("run_id", { length: 40 }).primaryKey(),
  userId: bigint("user_id", { mode: "number", unsigned: true }).notNull(),
  kind: varchar("kind", { length: 20 }).default("pipeline").notNull(),
  date: varchar("date", { length: 10 }).notNull(),
  asOf: bigint("as_of", { mode: "number" }).notNull(),
  startedAt: bigint("started_at", { mode: "number" }).notNull(),
  finishedAt: bigint("finished_at", { mode: "number" }),
  status: varchar("status", { length: 20 }).notNull(),
  official: boolean("official").default(false).notNull(),
  officialKey: varchar("official_key", { length: 40 }),
  late: boolean("late").default(false).notNull(),
  strategyId: mysqlEnum("strategy_id", ["b0", "q1"]).notNull(),
  strategyVersion: varchar("strategy_version", { length: 20 }).notNull(),
  configHash: varchar("config_hash", { length: 20 }).notNull(),
  exposure: double("exposure").default(1).notNull(),
  diagnostics: longtext("diagnostics").notNull(),
}, (t) => ({ officialUnique: uniqueIndex("uq_official").on(t.officialKey), userDateIdx: index("idx_runs_user_date").on(t.userId, t.date) }));

export const picks = mysqlTable("picks", {
  runId: varchar("run_id", { length: 40 }).notNull(),
  rank: int("rank").notNull(), code: varchar("code", { length: 16 }).notNull(),
  score: double("score").notNull(), weight: double("weight").notNull(),
  explain: longtext("explain").notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.runId, t.code] }) }));

export const jobLogs = mysqlTable("job_log", {
  job: varchar("job", { length: 40 }).notNull(), date: varchar("date", { length: 10 }).notNull(),
  slot: varchar("slot", { length: 40 }).notNull(), startedAt: bigint("started_at", { mode: "number" }).notNull(),
  finishedAt: bigint("finished_at", { mode: "number" }), status: varchar("status", { length: 20 }).notNull(),
  detail: text("detail"),
}, (t) => ({ pk: primaryKey({ columns: [t.job, t.date, t.slot] }) }));

export const events = mysqlTable("events", {
  id: serial("id").primaryKey(), at: bigint("at", { mode: "number" }).notNull(),
  type: varchar("type", { length: 60 }).notNull(), payload: text("payload").notNull(),
});

export const backtests = mysqlTable("backtests", {
  runId: varchar("run_id", { length: 40 }).primaryKey(),
  userId: bigint("user_id", { mode: "number", unsigned: true }).notNull(),
  strategyId: mysqlEnum("strategy_id", ["b0", "q1"]).notNull(),
  fromDate: varchar("from_date", { length: 10 }).notNull(), toDate: varchar("to_date", { length: 10 }).notNull(),
  status: varchar("status", { length: 20 }).default("queued").notNull(), progress: double("progress").default(0).notNull(),
  config: longtext("config").notNull(), result: longtext("result"), error: text("error"),
  createdAt: bigint("created_at", { mode: "number" }).notNull(), finishedAt: bigint("finished_at", { mode: "number" }),
}, (t) => ({ userIdx: index("idx_backtests_user").on(t.userId, t.createdAt) }));

export const configHistory = mysqlTable("config_history", {
  id: serial("id").primaryKey(),
  userId: bigint("user_id", { mode: "number", unsigned: true }).notNull(),
  strategyId: mysqlEnum("strategy_id", ["b0", "q1"]).notNull(),
  version: varchar("version", { length: 20 }).notNull(), hash: varchar("hash", { length: 20 }).notNull(),
  note: text("note").notNull(), json: longtext("json").notNull(), at: bigint("at", { mode: "number" }).notNull(),
}, (t) => ({ versionUnique: uniqueIndex("uq_config_version").on(t.userId, t.strategyId, t.version) }));

export const alerts = mysqlTable("alerts", {
  id: serial("id").primaryKey(), userId: bigint("user_id", { mode: "number", unsigned: true }).notNull(),
  at: bigint("at", { mode: "number" }).notNull(), level: mysqlEnum("level", ["low", "medium", "high"]).notNull(),
  code: varchar("code", { length: 60 }).notNull(), message: text("message").notNull(),
  dedupKey: varchar("dedup_key", { length: 150 }).notNull(), ackedAt: bigint("acked_at", { mode: "number" }),
}, (t) => ({ dedupIdx: index("idx_alert_dedup").on(t.dedupKey, t.at) }));

export const nameHistory = mysqlTable("name_history", {
  code: varchar("code", { length: 16 }).notNull(),
  name: varchar("name", { length: 100 }).notNull(),
  validFrom: varchar("valid_from", { length: 10 }).notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.code, t.validFrom] }) }));

export const finance = mysqlTable("finance", {
  code: varchar("code", { length: 16 }).notNull(),
  report: varchar("report", { length: 10 }).notNull(),
  annDate: varchar("ann_date", { length: 10 }).notNull(),
  annDateExact: boolean("ann_date_exact").default(true).notNull(),
  roe: double("roe"),
  yoyProfit: double("yoy_profit"),
  yoyRevenue: double("yoy_revenue"),
  netMargin: double("net_margin"),
  debtRatio: double("debt_ratio"),
  fetchedAt: bigint("fetched_at", { mode: "number" }).notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.code, t.report] }), annIdx: index("idx_finance_ann").on(t.annDate) }));

export const settlements = mysqlTable("settlements", {
  runId: varchar("run_id", { length: 40 }).notNull(),
  code: varchar("code", { length: 16 }).notNull(),
  userId: bigint("user_id", { mode: "number", unsigned: true }).notNull(),
  tradeDate: varchar("trade_date", { length: 10 }).notNull(),
  status: varchar("status", { length: 20 }).notNull(),
  noBuyReason: varchar("no_buy_reason", { length: 40 }),
  buyPx: double("buy_px"),
  sellPx: double("sell_px"),
  sellDate: varchar("sell_date", { length: 10 }),
  delayedDays: int("delayed_days").default(0).notNull(),
  shares: int("shares"),
  notional: double("notional"),
  grossRet: double("gross_ret"),
  netRet: double("net_ret"),
  costBuy: double("cost_buy"),
  costSell: double("cost_sell"),
  detail: text("detail"),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.runId, t.code] }),
  userIdx: index("idx_settlements_user").on(t.userId, t.tradeDate),
}));

export const providerCache = mysqlTable("provider_cache", {
  cacheKey: varchar("cache_key", { length: 64 }).primaryKey(),
  provider: varchar("provider", { length: 20 }).notNull(),
  apiName: varchar("api_name", { length: 60 }).notNull(),
  payload: longtext("payload").notNull(),
  storedAt: bigint("stored_at", { mode: "number" }).notNull(),
  expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
}, (t) => ({ expIdx: index("idx_provider_cache_exp").on(t.expiresAt) }));

export const providerCapabilities = mysqlTable("provider_capabilities", {
  userId: bigint("user_id", { mode: "number", unsigned: true }).notNull(),
  provider: varchar("provider", { length: 20 }).notNull(),
  capability: varchar("capability", { length: 40 }).notNull(),
  ok: boolean("ok").notNull(),
  detail: varchar("detail", { length: 255 }),
  checkedAt: bigint("checked_at", { mode: "number" }).notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.userId, t.provider, t.capability] }) }));

export const researchSettings = mysqlTable("research_settings", {
  userId: bigint("user_id", { mode: "number", unsigned: true }).primaryKey(),
  activeStrategy: mysqlEnum("active_strategy", ["b0", "q1"]).default("b0").notNull(),
  autoPromote: boolean("auto_promote").default(false).notNull(),
  maxDrawdownLimit: double("max_drawdown_limit").default(-0.2).notNull(),
  minOosTrades: int("min_oos_trades").default(20).notNull(),
  auctionPrimary: varchar("auction_primary", { length: 16 }).default("tushare").notNull(),
  updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});

export const strategyProposals = mysqlTable("strategy_proposals", {
  id: serial("id").primaryKey(),
  userId: bigint("user_id", { mode: "number", unsigned: true }).notNull(),
  strategyId: mysqlEnum("strategy_id", ["b0", "q1"]).notNull(),
  status: varchar("status", { length: 32 }).notNull(),
  baseVersion: varchar("base_version", { length: 20 }),
  proposedVersion: varchar("proposed_version", { length: 20 }),
  configJson: longtext("config_json"),
  summaryJson: longtext("summary_json").notNull(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
  decidedAt: bigint("decided_at", { mode: "number" }),
  decisionNote: text("decision_note"),
}, (t) => ({ userIdx: index("idx_proposals_user").on(t.userId, t.createdAt) }));

export const iterationLogs = mysqlTable("iteration_logs", {
  id: serial("id").primaryKey(),
  userId: bigint("user_id", { mode: "number", unsigned: true }).notNull(),
  at: bigint("at", { mode: "number" }).notNull(),
  kind: varchar("kind", { length: 40 }).notNull(),
  detail: text("detail").notNull(),
}, (t) => ({ userIdx: index("idx_iteration_user").on(t.userId, t.at) }));

export const providerMetrics = mysqlTable("provider_metrics", {
  id: serial("id").primaryKey(), at: bigint("at", { mode: "number" }).notNull(),
  path: varchar("path", { length: 180 }).notNull(), ms: int("ms").notNull(),
  ok: boolean("ok").notNull(), rateLimited: boolean("rate_limited").default(false).notNull(),
}, (t) => ({ pathIdx: index("idx_provider_metrics").on(t.path, t.at) }));

export const dailyBasics = mysqlTable("daily_basics", {
  code: varchar("code", { length: 16 }).notNull(),
  date: varchar("date", { length: 10 }).notNull(),
  pe: double("pe"),
  peTtm: double("pe_ttm"),
  pb: double("pb"),
  /** PIT total market cap in yuan (Tushare daily_basic.total_mv × 10000). Not circulating float_mcap. */
  totalMv: double("total_mv"),
  /** Previous-session full-day turnover as a fraction (Tushare turnover_rate percent / 100). 0.005 = 0.5%. */
  turnoverRate: double("turnover_rate"),
  src: varchar("src", { length: 20 }).default("tushare").notNull(),
  fetchedAt: bigint("fetched_at", { mode: "number" }).notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.code, t.date] }), dateIdx: index("idx_daily_basics_date").on(t.date) }));

export const limitEvents = mysqlTable("limit_events", {
  code: varchar("code", { length: 16 }).notNull(),
  date: varchar("date", { length: 10 }).notNull(),
  kind: varchar("kind", { length: 8 }).notNull(),
  limitTimes: int("limit_times"),
  src: varchar("src", { length: 20 }).default("tushare").notNull(),
  fetchedAt: bigint("fetched_at", { mode: "number" }).notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.code, t.date, t.kind] }), dateIdx: index("idx_limit_events_date").on(t.date) }));

export const announcements = mysqlTable("announcements", {
  id: serial("id").primaryKey(),
  code: varchar("code", { length: 16 }).notNull(),
  annDate: varchar("ann_date", { length: 10 }).notNull(),
  source: varchar("source", { length: 30 }).notNull(),
  title: varchar("title", { length: 180 }).notNull(),
  titleKey: varchar("title_key", { length: 40 }).notNull(),
  fetchedAt: bigint("fetched_at", { mode: "number" }).notNull(),
}, (t) => ({
  uniq: uniqueIndex("uq_announcement").on(t.code, t.annDate, t.source, t.titleKey),
  dateIdx: index("idx_announcements_date").on(t.annDate),
}));

/**
 * B0 1.4.0. C-path contrast runs (formula-composite, simulation only).
 * Separate from `runs`/`picks` on purpose: nothing here is reachable from the official ledger,
 * open confirmation or settlement, which all read `runs`.
 */
export const contrastRuns = mysqlTable("contrast_runs", {
  runId: varchar("run_id", { length: 40 }).primaryKey(),
  userId: bigint("user_id", { mode: "number", unsigned: true }).notNull(),
  date: varchar("date", { length: 10 }).notNull(),
  path: varchar("path", { length: 4 }).notNull(),
  asOf: bigint("as_of", { mode: "number" }).notNull(),
  startedAt: bigint("started_at", { mode: "number" }).notNull(),
  status: varchar("status", { length: 20 }).notNull(),
  strategyVersion: varchar("strategy_version", { length: 20 }).notNull(),
  configHash: varchar("config_hash", { length: 20 }).notNull(),
  diagnostics: longtext("diagnostics").notNull(),
}, (t) => ({ uniq: uniqueIndex("uq_contrast_day").on(t.userId, t.date, t.path), dateIdx: index("idx_contrast_date").on(t.date) }));

export const contrastPicks = mysqlTable("contrast_picks", {
  runId: varchar("run_id", { length: 40 }).notNull(),
  rank: int("rank").notNull(), code: varchar("code", { length: 16 }).notNull(),
  score: double("score").notNull(), weight: double("weight").notNull(),
  explain: longtext("explain").notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.runId, t.code] }) }));

/** B0 1.4.0. The platform's `mia_keywords_0925` sector list, one row per day. Recorded only, never scored. */
export const sectorLists = mysqlTable("sector_lists", {
  date: varchar("date", { length: 10 }).primaryKey(),
  source: varchar("source", { length: 20 }).notNull(),
  keywords: longtext("keywords").notNull(),
  fetchedAt: bigint("fetched_at", { mode: "number" }).notNull(),
});
