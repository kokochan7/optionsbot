import type {
  AuditLevel,
  AuditLogRecord,
  BotConfig,
  BrokerMode,
  EquitySnapshotRecord,
  SpreadRecord,
  StrategyType,
  UnderlyingSnapshot,
  VrpHistoryRecord,
  WorkingOrderRecord,
} from "../types";

export const DEFAULT_CONFIG: Omit<BotConfig, "updated_at"> = {
  bot_enabled: true,
  strategy_type: "put_credit_spread",
  underlyings: ["SPY", "QQQ", "IWM", "TLT", "GLD"],
  min_dte: 30,
  max_dte: 45,
  manage_dte: 21,
  target_delta: 0.2,
  spread_width: 5.0,
  min_vrp_edge: 0.02,
  min_iv_rank: 25.0,
  min_credit_pct_width: 0.16,
  max_leg_spread_dollars: 0.35,
  take_profit_pct: 0.5,
  stop_loss_multiple: 2.0,
  max_open_spreads: 4,
  max_equity_spreads: 2,
  max_risk_per_trade_pct: 0.03,
  max_buying_power_pct: 0.4,
  kelly_fraction: 0.25,
  daily_loss_limit_pct: 0.04,
  order_walk_step: 0.01,
  max_walk_attempts: 4,
};

let schemaInitialized = false;

/**
 * Ensures all D1 tables exist even if the user hasn't run `wrangler d1 migrations apply` yet.
 * Safe and idempotent (IF NOT EXISTS).
 */
export async function ensureSchema(db: D1Database): Promise<void> {
  if (schemaInitialized) return;

  const statements = [
    `CREATE TABLE IF NOT EXISTS bot_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      bot_enabled INTEGER NOT NULL DEFAULT 1,
      strategy_type TEXT NOT NULL DEFAULT 'put_credit_spread',
      underlyings_json TEXT NOT NULL DEFAULT '["SPY","QQQ","IWM","TLT","GLD"]',
      min_dte INTEGER NOT NULL DEFAULT 30,
      max_dte INTEGER NOT NULL DEFAULT 45,
      manage_dte INTEGER NOT NULL DEFAULT 21,
      target_delta REAL NOT NULL DEFAULT 0.20,
      spread_width REAL NOT NULL DEFAULT 5.0,
      min_vrp_edge REAL NOT NULL DEFAULT 0.02,
      min_iv_rank REAL NOT NULL DEFAULT 25.0,
      min_credit_pct_width REAL NOT NULL DEFAULT 0.16,
      max_leg_spread_dollars REAL NOT NULL DEFAULT 0.35,
      take_profit_pct REAL NOT NULL DEFAULT 0.50,
      stop_loss_multiple REAL NOT NULL DEFAULT 2.0,
      max_open_spreads INTEGER NOT NULL DEFAULT 4,
      max_equity_spreads INTEGER NOT NULL DEFAULT 2,
      max_risk_per_trade_pct REAL NOT NULL DEFAULT 0.03,
      max_buying_power_pct REAL NOT NULL DEFAULT 0.40,
      kelly_fraction REAL NOT NULL DEFAULT 0.25,
      daily_loss_limit_pct REAL NOT NULL DEFAULT 0.04,
      order_walk_step REAL NOT NULL DEFAULT 0.01,
      max_walk_attempts INTEGER NOT NULL DEFAULT 4,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS spreads (
      id TEXT PRIMARY KEY,
      broker_mode TEXT NOT NULL,
      underlying TEXT NOT NULL,
      strategy_type TEXT NOT NULL,
      expiration TEXT NOT NULL,
      short_put_symbol TEXT,
      long_put_symbol TEXT,
      short_call_symbol TEXT,
      long_call_symbol TEXT,
      short_put_strike REAL,
      long_put_strike REAL,
      short_call_strike REAL,
      long_call_strike REAL,
      width REAL NOT NULL,
      quantity INTEGER NOT NULL,
      entry_credit REAL NOT NULL,
      current_mark REAL NOT NULL,
      max_loss REAL NOT NULL,
      realized_pnl REAL NOT NULL DEFAULT 0,
      unrealized_pnl REAL NOT NULL DEFAULT 0,
      net_delta REAL NOT NULL DEFAULT 0,
      net_gamma REAL NOT NULL DEFAULT 0,
      net_theta REAL NOT NULL DEFAULT 0,
      net_vega REAL NOT NULL DEFAULT 0,
      entry_iv REAL NOT NULL DEFAULT 0,
      entry_rv REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      close_reason TEXT,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_spreads_status ON spreads(status)`,
    `CREATE TABLE IF NOT EXISTS working_orders (
      id TEXT PRIMARY KEY,
      spread_id TEXT NOT NULL,
      broker_order_id TEXT NOT NULL,
      side TEXT NOT NULL,
      limit_price REAL NOT NULL,
      initial_mid REAL NOT NULL,
      natural_price REAL NOT NULL,
      walk_attempts INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_working_orders_status ON working_orders(status)`,
    `CREATE TABLE IF NOT EXISTS equity_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      broker_mode TEXT NOT NULL,
      equity REAL NOT NULL,
      cash REAL NOT NULL,
      buying_power_used REAL NOT NULL,
      realized_pnl REAL NOT NULL,
      unrealized_pnl REAL NOT NULL,
      net_delta REAL NOT NULL,
      net_theta REAL NOT NULL,
      net_vega REAL NOT NULL,
      open_spreads INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      details_json TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS sim_market_state (
      symbol TEXT PRIMARY KEY,
      spot REAL NOT NULL,
      iv REAL NOT NULL,
      rv20 REAL NOT NULL,
      iv_rank REAL NOT NULL,
      step_count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS sim_account (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      starting_cash REAL NOT NULL DEFAULT 50000.0,
      cash REAL NOT NULL DEFAULT 50000.0,
      realized_pnl REAL NOT NULL DEFAULT 0.0,
      sim_day_offset INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS vrp_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      broker_mode TEXT NOT NULL,
      symbol TEXT NOT NULL,
      spot REAL NOT NULL,
      iv REAL NOT NULL,
      rv20 REAL NOT NULL,
      vrp_edge REAL NOT NULL,
      iv_rank REAL NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_vrp_history_lookup ON vrp_history(broker_mode, symbol, id DESC)`,
  ];

  await db.batch(statements.map((sql) => db.prepare(sql)));
  // Safe idempotent column migration for existing D1 deployments
  try {
    await db
      .prepare("ALTER TABLE bot_config ADD COLUMN max_equity_spreads INTEGER NOT NULL DEFAULT 2")
      .run();
  } catch {
    // Column already exists
  }
  schemaInitialized = true;
}

export function resetSchemaCache(): void {
  schemaInitialized = false;
}

export async function getConfig(db: D1Database): Promise<BotConfig> {
  await ensureSchema(db);
  const row = await db
    .prepare("SELECT * FROM bot_config WHERE id = 1")
    .first<Record<string, unknown>>();

  if (!row) {
    const now = new Date().toISOString();
    const initial: BotConfig = { ...DEFAULT_CONFIG, updated_at: now };
    await saveConfig(db, initial);
    return initial;
  }

  let underlyings: string[] = DEFAULT_CONFIG.underlyings;
  try {
    const parsed = JSON.parse(String(row.underlyings_json ?? "[]"));
    if (Array.isArray(parsed) && parsed.length > 0) {
      underlyings = parsed.map((s) => String(s).toUpperCase().trim()).filter(Boolean);
    }
  } catch {
    underlyings = DEFAULT_CONFIG.underlyings;
  }

  return {
    bot_enabled: Number(row.bot_enabled) === 1,
    strategy_type: (row.strategy_type === "iron_condor"
      ? "iron_condor"
      : "put_credit_spread") as StrategyType,
    underlyings,
    min_dte: Number(row.min_dte),
    max_dte: Number(row.max_dte),
    manage_dte: Number(row.manage_dte),
    target_delta: Number(row.target_delta),
    spread_width: Number(row.spread_width),
    min_vrp_edge: Number(row.min_vrp_edge),
    min_iv_rank: Number(row.min_iv_rank),
    min_credit_pct_width: Number(row.min_credit_pct_width),
    max_leg_spread_dollars: Number(row.max_leg_spread_dollars),
    take_profit_pct: Number(row.take_profit_pct),
    stop_loss_multiple: Number(row.stop_loss_multiple),
    max_open_spreads: Number(row.max_open_spreads),
    max_equity_spreads:
      row.max_equity_spreads !== undefined && row.max_equity_spreads !== null
        ? Number(row.max_equity_spreads)
        : DEFAULT_CONFIG.max_equity_spreads,
    max_risk_per_trade_pct: Number(row.max_risk_per_trade_pct),
    max_buying_power_pct: Number(row.max_buying_power_pct),
    kelly_fraction: Number(row.kelly_fraction),
    daily_loss_limit_pct: Number(row.daily_loss_limit_pct),
    order_walk_step: Number(row.order_walk_step),
    max_walk_attempts: Number(row.max_walk_attempts),
    updated_at: String(row.updated_at),
  };
}

export async function saveConfig(
  db: D1Database,
  patch: Partial<BotConfig>
): Promise<BotConfig> {
  await ensureSchema(db);
  const existingRow = await db
    .prepare("SELECT * FROM bot_config WHERE id = 1")
    .first<Record<string, unknown>>();
  const current: BotConfig = existingRow
    ? await getConfig(db)
    : { ...DEFAULT_CONFIG, updated_at: new Date().toISOString() };

  const merged: BotConfig = {
    ...current,
    ...patch,
    underlyings:
      patch.underlyings && patch.underlyings.length > 0
        ? Array.from(
            new Set(
              patch.underlyings
                .map((s) => s.toUpperCase().replace(/[^A-Z.]/g, ""))
                .filter(Boolean)
            )
          )
        : current.underlyings,
    updated_at: new Date().toISOString(),
  };

  // Validate bounds so bad input can never create dangerous configs
  merged.min_dte = Math.max(7, Math.min(90, Math.round(merged.min_dte)));
  merged.max_dte = Math.max(merged.min_dte + 1, Math.min(120, Math.round(merged.max_dte)));
  merged.manage_dte = Math.max(1, Math.min(merged.min_dte - 1, Math.round(merged.manage_dte)));
  merged.target_delta = Math.max(0.05, Math.min(0.45, Number(merged.target_delta)));
  merged.spread_width = Math.max(1, Math.min(50, Number(merged.spread_width)));
  merged.min_vrp_edge = Math.max(-0.1, Math.min(0.5, Number(merged.min_vrp_edge)));
  merged.min_iv_rank = Math.max(0, Math.min(95, Number(merged.min_iv_rank)));
  merged.min_credit_pct_width = Math.max(0.01, Math.min(0.45, Number(merged.min_credit_pct_width)));
  merged.max_leg_spread_dollars = Math.max(0.05, Math.min(2.0, Number(merged.max_leg_spread_dollars)));
  merged.take_profit_pct = Math.max(0.1, Math.min(0.95, Number(merged.take_profit_pct)));
  merged.stop_loss_multiple = Math.max(0.5, Math.min(5.0, Number(merged.stop_loss_multiple)));
  merged.max_open_spreads = Math.max(1, Math.min(20, Math.round(merged.max_open_spreads)));
  merged.max_equity_spreads = Math.max(
    1,
    Math.min(merged.max_open_spreads, Math.round(merged.max_equity_spreads))
  );
  merged.max_risk_per_trade_pct = Math.max(0.005, Math.min(0.15, Number(merged.max_risk_per_trade_pct)));
  merged.max_buying_power_pct = Math.max(0.05, Math.min(0.8, Number(merged.max_buying_power_pct)));
  merged.kelly_fraction = Math.max(0.05, Math.min(0.5, Number(merged.kelly_fraction)));
  merged.daily_loss_limit_pct = Math.max(0.01, Math.min(0.2, Number(merged.daily_loss_limit_pct)));
  merged.order_walk_step = Math.max(0.01, Math.min(0.1, Number(merged.order_walk_step)));
  merged.max_walk_attempts = Math.max(0, Math.min(10, Math.round(merged.max_walk_attempts)));

  await db
    .prepare(
      `INSERT INTO bot_config (
        id, bot_enabled, strategy_type, underlyings_json, min_dte, max_dte, manage_dte,
        target_delta, spread_width, min_vrp_edge, min_iv_rank, min_credit_pct_width,
        max_leg_spread_dollars, take_profit_pct, stop_loss_multiple, max_open_spreads,
        max_equity_spreads, max_risk_per_trade_pct, max_buying_power_pct, kelly_fraction,
        daily_loss_limit_pct, order_walk_step, max_walk_attempts, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        bot_enabled=excluded.bot_enabled,
        strategy_type=excluded.strategy_type,
        underlyings_json=excluded.underlyings_json,
        min_dte=excluded.min_dte,
        max_dte=excluded.max_dte,
        manage_dte=excluded.manage_dte,
        target_delta=excluded.target_delta,
        spread_width=excluded.spread_width,
        min_vrp_edge=excluded.min_vrp_edge,
        min_iv_rank=excluded.min_iv_rank,
        min_credit_pct_width=excluded.min_credit_pct_width,
        max_leg_spread_dollars=excluded.max_leg_spread_dollars,
        take_profit_pct=excluded.take_profit_pct,
        stop_loss_multiple=excluded.stop_loss_multiple,
        max_open_spreads=excluded.max_open_spreads,
        max_equity_spreads=excluded.max_equity_spreads,
        max_risk_per_trade_pct=excluded.max_risk_per_trade_pct,
        max_buying_power_pct=excluded.max_buying_power_pct,
        kelly_fraction=excluded.kelly_fraction,
        daily_loss_limit_pct=excluded.daily_loss_limit_pct,
        order_walk_step=excluded.order_walk_step,
        max_walk_attempts=excluded.max_walk_attempts,
        updated_at=excluded.updated_at`
    )
    .bind(
      merged.bot_enabled ? 1 : 0,
      merged.strategy_type,
      JSON.stringify(merged.underlyings),
      merged.min_dte,
      merged.max_dte,
      merged.manage_dte,
      merged.target_delta,
      merged.spread_width,
      merged.min_vrp_edge,
      merged.min_iv_rank,
      merged.min_credit_pct_width,
      merged.max_leg_spread_dollars,
      merged.take_profit_pct,
      merged.stop_loss_multiple,
      merged.max_open_spreads,
      merged.max_equity_spreads,
      merged.max_risk_per_trade_pct,
      merged.max_buying_power_pct,
      merged.kelly_fraction,
      merged.daily_loss_limit_pct,
      merged.order_walk_step,
      merged.max_walk_attempts,
      merged.updated_at
    )
    .run();

  return merged;
}

export async function listSpreads(
  db: D1Database,
  brokerMode?: BrokerMode,
  limit = 60
): Promise<SpreadRecord[]> {
  await ensureSchema(db);
  const query = brokerMode
    ? db
        .prepare("SELECT * FROM spreads WHERE broker_mode = ? ORDER BY opened_at DESC LIMIT ?")
        .bind(brokerMode, limit)
    : db.prepare("SELECT * FROM spreads ORDER BY opened_at DESC LIMIT ?").bind(limit);
  const res = await query.all<SpreadRecord>();
  return res.results ?? [];
}

export async function getSpreadById(
  db: D1Database,
  id: string
): Promise<SpreadRecord | null> {
  await ensureSchema(db);
  return db.prepare("SELECT * FROM spreads WHERE id = ?").bind(id).first<SpreadRecord>();
}

export async function upsertSpread(db: D1Database, s: SpreadRecord): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `INSERT INTO spreads (
        id, broker_mode, underlying, strategy_type, expiration,
        short_put_symbol, long_put_symbol, short_call_symbol, long_call_symbol,
        short_put_strike, long_put_strike, short_call_strike, long_call_strike,
        width, quantity, entry_credit, current_mark, max_loss,
        realized_pnl, unrealized_pnl, net_delta, net_gamma, net_theta, net_vega,
        entry_iv, entry_rv, status, close_reason, opened_at, closed_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        entry_credit=excluded.entry_credit,
        current_mark=excluded.current_mark,
        max_loss=excluded.max_loss,
        realized_pnl=excluded.realized_pnl,
        unrealized_pnl=excluded.unrealized_pnl,
        net_delta=excluded.net_delta,
        net_gamma=excluded.net_gamma,
        net_theta=excluded.net_theta,
        net_vega=excluded.net_vega,
        status=excluded.status,
        close_reason=excluded.close_reason,
        closed_at=excluded.closed_at,
        updated_at=excluded.updated_at`
    )
    .bind(
      s.id,
      s.broker_mode,
      s.underlying,
      s.strategy_type,
      s.expiration,
      s.short_put_symbol,
      s.long_put_symbol,
      s.short_call_symbol,
      s.long_call_symbol,
      s.short_put_strike,
      s.long_put_strike,
      s.short_call_strike,
      s.long_call_strike,
      s.width,
      s.quantity,
      s.entry_credit,
      s.current_mark,
      s.max_loss,
      s.realized_pnl,
      s.unrealized_pnl,
      s.net_delta,
      s.net_gamma,
      s.net_theta,
      s.net_vega,
      s.entry_iv,
      s.entry_rv,
      s.status,
      s.close_reason,
      s.opened_at,
      s.closed_at,
      s.updated_at
    )
    .run();
}

export async function listWorkingOrders(
  db: D1Database,
  onlyActive = true
): Promise<WorkingOrderRecord[]> {
  await ensureSchema(db);
  const res = onlyActive
    ? await db
        .prepare("SELECT * FROM working_orders WHERE status = 'working' ORDER BY created_at ASC")
        .all<WorkingOrderRecord>()
    : await db
        .prepare("SELECT * FROM working_orders ORDER BY created_at DESC LIMIT 40")
        .all<WorkingOrderRecord>();
  return res.results ?? [];
}

export async function upsertWorkingOrder(
  db: D1Database,
  o: WorkingOrderRecord
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `INSERT INTO working_orders (
        id, spread_id, broker_order_id, side, limit_price, initial_mid,
        natural_price, walk_attempts, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        broker_order_id=excluded.broker_order_id,
        limit_price=excluded.limit_price,
        walk_attempts=excluded.walk_attempts,
        status=excluded.status,
        updated_at=excluded.updated_at`
    )
    .bind(
      o.id,
      o.spread_id,
      o.broker_order_id,
      o.side,
      o.limit_price,
      o.initial_mid,
      o.natural_price,
      o.walk_attempts,
      o.status,
      o.created_at,
      o.updated_at
    )
    .run();
}

export async function recordEquitySnapshot(
  db: D1Database,
  snap: Omit<EquitySnapshotRecord, "id">
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `INSERT INTO equity_snapshots (
        ts, broker_mode, equity, cash, buying_power_used,
        realized_pnl, unrealized_pnl, net_delta, net_theta, net_vega, open_spreads
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      snap.ts,
      snap.broker_mode,
      snap.equity,
      snap.cash,
      snap.buying_power_used,
      snap.realized_pnl,
      snap.unrealized_pnl,
      snap.net_delta,
      snap.net_theta,
      snap.net_vega,
      snap.open_spreads
    )
    .run();
}

export async function listEquitySnapshots(
  db: D1Database,
  brokerMode: BrokerMode,
  limit = 90
): Promise<EquitySnapshotRecord[]> {
  await ensureSchema(db);
  const res = await db
    .prepare(
      "SELECT * FROM (SELECT * FROM equity_snapshots WHERE broker_mode = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC"
    )
    .bind(brokerMode, limit)
    .all<EquitySnapshotRecord>();
  return res.results ?? [];
}

export async function addAuditLog(
  db: D1Database,
  level: AuditLevel,
  category: string,
  message: string,
  details?: Record<string, unknown>
): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      "INSERT INTO audit_logs (ts, level, category, message, details_json) VALUES (?, ?, ?, ?, ?)"
    )
    .bind(
      new Date().toISOString(),
      level,
      category,
      message,
      details ? JSON.stringify(details) : null
    )
    .run();
}

export async function listAuditLogs(
  db: D1Database,
  limit = 60
): Promise<AuditLogRecord[]> {
  await ensureSchema(db);
  const res = await db
    .prepare("SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?")
    .bind(limit)
    .all<AuditLogRecord>();
  return res.results ?? [];
}

export async function recordVrpSnapshots(
  db: D1Database,
  brokerMode: BrokerMode,
  ts: string,
  snapshots: UnderlyingSnapshot[],
  minIntervalMinutes = 15
): Promise<boolean> {
  if (snapshots.length === 0) return false;
  await ensureSchema(db);

  // Throttle repeated manual clicks so vrp_history stays lean and unbiased
  if (minIntervalMinutes > 0 && brokerMode !== "simulator") {
    const latest = await db
      .prepare("SELECT ts FROM vrp_history WHERE broker_mode = ? ORDER BY id DESC LIMIT 1")
      .bind(brokerMode)
      .first<{ ts: string }>();
    if (latest?.ts) {
      const elapsedMs = Date.parse(ts) - Date.parse(latest.ts);
      if (elapsedMs >= 0 && elapsedMs < minIntervalMinutes * 60_000) {
        return false;
      }
    }
  }

  const stmts = snapshots.map((u) =>
    db
      .prepare(
        `INSERT INTO vrp_history (ts, broker_mode, symbol, spot, iv, rv20, vrp_edge, iv_rank)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(ts, brokerMode, u.symbol, u.spot, u.iv, u.rv20, u.vrp_edge, u.iv_rank)
  );
  await db.batch(stmts);
  return true;
}

export async function listVrpHistory(
  db: D1Database,
  brokerMode: BrokerMode,
  limit = 2000
): Promise<VrpHistoryRecord[]> {
  await ensureSchema(db);
  const res = await db
    .prepare(
      "SELECT * FROM vrp_history WHERE broker_mode = ? ORDER BY id DESC LIMIT ?"
    )
    .bind(brokerMode, limit)
    .all<VrpHistoryRecord>();
  return res.results ?? [];
}

export async function countVrpHistory(
  db: D1Database,
  brokerMode: BrokerMode
): Promise<number> {
  await ensureSchema(db);
  const row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM vrp_history WHERE broker_mode = ?")
    .bind(brokerMode)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

/**
 * Replaces proxy IV Rank with real historical IV Rank once D1 has collected
 * observations across at least 10 distinct calendar days for a symbol.
 */
export async function enrichSnapshotsWithHistoricalIvRank(
  db: D1Database,
  brokerMode: BrokerMode,
  snapshots: UnderlyingSnapshot[],
  minVrpEdge: number,
  minIvRank: number
): Promise<UnderlyingSnapshot[]> {
  if (snapshots.length === 0) return snapshots;
  await ensureSchema(db);
  const statsRes = await db
    .prepare(
      `SELECT symbol, COUNT(DISTINCT substr(ts, 1, 10)) AS days_cnt, MIN(iv) AS min_iv, MAX(iv) AS max_iv
       FROM vrp_history
       WHERE broker_mode = ?
       GROUP BY symbol`
    )
    .bind(brokerMode)
    .all<{ symbol: string; days_cnt: number; min_iv: number; max_iv: number }>();

  const bySym = new Map<string, { days_cnt: number; min_iv: number; max_iv: number }>();
  for (const r of statsRes.results ?? []) {
    bySym.set(r.symbol, r);
  }

  return snapshots.map((u) => {
    const st = bySym.get(u.symbol);
    if (!st || Number(st.days_cnt) < 10) return u;
    const minIv = Math.min(Number(st.min_iv), u.iv);
    const maxIv = Math.max(Number(st.max_iv), u.iv);
    const span = maxIv - minIv;
    const realIvr =
      span > 0.002 ? Math.max(0, Math.min(100, Math.round(((u.iv - minIv) / span) * 100))) : u.iv_rank;
    const eligible = u.vrp_edge >= minVrpEdge && realIvr >= minIvRank;
    const reason = eligible
      ? "VRP edge & IV rank pass"
      : u.vrp_edge < minVrpEdge
      ? `VRP ${(u.vrp_edge * 100).toFixed(1)}% < ${(minVrpEdge * 100).toFixed(1)}% min`
      : `IVR ${realIvr} < ${minIvRank} min`;
    return {
      ...u,
      iv_rank: realIvr,
      eligible,
      reason,
    };
  });
}

/** Earliest recorded equity for today (UTC date prefix) to enforce daily_loss_limit_pct. */
export async function getDayStartEquity(
  db: D1Database,
  brokerMode: BrokerMode,
  todayPrefix: string
): Promise<number | null> {
  await ensureSchema(db);
  const row = await db
    .prepare(
      "SELECT equity FROM equity_snapshots WHERE broker_mode = ? AND ts LIKE ? ORDER BY id ASC LIMIT 1"
    )
    .bind(brokerMode, `${todayPrefix}%`)
    .first<{ equity: number }>();
  return row ? Number(row.equity) : null;
}

/** Keeps audit_logs bounded so D1 reads stay fast over long-running deployments. */
export async function pruneAuditLogs(db: D1Database, keep = 1500): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      "DELETE FROM audit_logs WHERE id NOT IN (SELECT id FROM audit_logs ORDER BY id DESC LIMIT ?)"
    )
    .bind(keep)
    .run();
}
