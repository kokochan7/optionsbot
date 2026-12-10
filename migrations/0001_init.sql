-- OptionsBot D1 Schema (SQLite)
-- Stores strategy configuration, spreads/positions, stateless working orders,
-- equity snapshots, structured audit logs, and built-in simulator market state.

CREATE TABLE IF NOT EXISTS bot_config (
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
  max_risk_per_trade_pct REAL NOT NULL DEFAULT 0.03,
  max_buying_power_pct REAL NOT NULL DEFAULT 0.40,
  kelly_fraction REAL NOT NULL DEFAULT 0.25,
  daily_loss_limit_pct REAL NOT NULL DEFAULT 0.04,
  order_walk_step REAL NOT NULL DEFAULT 0.01,
  max_walk_attempts INTEGER NOT NULL DEFAULT 4,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS spreads (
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
  status TEXT NOT NULL, -- 'pending_open' | 'open' | 'pending_close' | 'closed' | 'cancelled'
  close_reason TEXT,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_spreads_status ON spreads(status);
CREATE INDEX IF NOT EXISTS idx_spreads_underlying ON spreads(underlying);

CREATE TABLE IF NOT EXISTS working_orders (
  id TEXT PRIMARY KEY,
  spread_id TEXT NOT NULL,
  broker_order_id TEXT NOT NULL,
  side TEXT NOT NULL, -- 'open' | 'close'
  limit_price REAL NOT NULL,
  initial_mid REAL NOT NULL,
  natural_price REAL NOT NULL,
  walk_attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL, -- 'working' | 'filled' | 'cancelled' | 'rejected'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_working_orders_status ON working_orders(status);

CREATE TABLE IF NOT EXISTS equity_snapshots (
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
);

CREATE INDEX IF NOT EXISTS idx_equity_snapshots_ts ON equity_snapshots(ts);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  level TEXT NOT NULL, -- 'INFO' | 'TRADE' | 'WARN' | 'RISK' | 'ERROR'
  category TEXT NOT NULL,
  message TEXT NOT NULL,
  details_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs(ts);

CREATE TABLE IF NOT EXISTS sim_market_state (
  symbol TEXT PRIMARY KEY,
  spot REAL NOT NULL,
  iv REAL NOT NULL,
  rv20 REAL NOT NULL,
  iv_rank REAL NOT NULL,
  step_count INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sim_account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  starting_cash REAL NOT NULL DEFAULT 50000.0,
  cash REAL NOT NULL DEFAULT 50000.0,
  realized_pnl REAL NOT NULL DEFAULT 0.0,
  sim_day_offset INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
