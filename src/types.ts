export type BrokerMode =
  | "simulator"
  | "tradier_sandbox"
  | "alpaca_paper"
  | "tradier_live"
  | "alpaca_live";

export type StrategyType = "put_credit_spread" | "iron_condor";

export type SpreadStatus =
  | "pending_open"
  | "open"
  | "pending_close"
  | "closed"
  | "cancelled";

export type AuditLevel = "INFO" | "TRADE" | "WARN" | "RISK" | "ERROR";

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  BROKER_MODE?: string;
  ALLOW_LIVE_TRADING?: string;
  REQUIRE_AUTH?: string;
  DASHBOARD_ADMIN_TOKEN?: string;
  TRADIER_API_TOKEN?: string;
  TRADIER_ACCOUNT_ID?: string;
  ALPACA_API_KEY?: string;
  ALPACA_API_SECRET?: string;
  ALERT_WEBHOOK_URL?: string;
}

export interface BotConfig {
  bot_enabled: boolean;
  strategy_type: StrategyType;
  underlyings: string[];
  min_dte: number;
  max_dte: number;
  manage_dte: number;
  target_delta: number;
  spread_width: number;
  min_vrp_edge: number;
  min_iv_rank: number;
  min_credit_pct_width: number;
  max_leg_spread_dollars: number;
  take_profit_pct: number;
  stop_loss_multiple: number;
  max_open_spreads: number;
  max_equity_spreads: number;
  max_risk_per_trade_pct: number;
  max_buying_power_pct: number;
  kelly_fraction: number;
  daily_loss_limit_pct: number;
  order_walk_step: number;
  max_walk_attempts: number;
  updated_at: string;
}

export interface OptionContract {
  symbol: string;
  underlying: string;
  expiration: string; // YYYY-MM-DD
  dte: number;
  strike: number;
  kind: "call" | "put";
  bid: number;
  ask: number;
  mid: number;
  iv: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  open_interest: number;
}

export interface UnderlyingSnapshot {
  symbol: string;
  spot: number;
  iv: number;
  rv20: number;
  vrp_edge: number; // iv - rv20
  iv_rank: number; // 0..100
  eligible: boolean;
  reason: string;
}

export interface AccountSummary {
  broker_mode: BrokerMode;
  equity: number;
  cash: number;
  buying_power: number;
  buying_power_used: number;
  realized_pnl: number;
  unrealized_pnl: number;
  sim_day_offset?: number;
}

export interface MarketClock {
  is_open: boolean;
  state: "open" | "closed" | "premarket" | "postmarket" | "simulated";
  next_change?: string;
}

export interface SpreadRecord {
  id: string;
  broker_mode: BrokerMode;
  underlying: string;
  strategy_type: StrategyType;
  expiration: string;
  short_put_symbol: string | null;
  long_put_symbol: string | null;
  short_call_symbol: string | null;
  long_call_symbol: string | null;
  short_put_strike: number | null;
  long_put_strike: number | null;
  short_call_strike: number | null;
  long_call_strike: number | null;
  width: number;
  quantity: number;
  entry_credit: number; // per-share credit (multiply by 100 * qty for dollars)
  current_mark: number; // current debit to close (per-share)
  max_loss: number; // total dollar max loss across qty
  realized_pnl: number; // dollars
  unrealized_pnl: number; // dollars
  net_delta: number;
  net_gamma: number;
  net_theta: number;
  net_vega: number;
  entry_iv: number;
  entry_rv: number;
  status: SpreadStatus;
  close_reason: string | null;
  opened_at: string;
  closed_at: string | null;
  updated_at: string;
}

export interface WorkingOrderRecord {
  id: string;
  spread_id: string;
  broker_order_id: string;
  side: "open" | "close";
  limit_price: number;
  initial_mid: number;
  natural_price: number;
  walk_attempts: number;
  status: "working" | "filled" | "cancelled" | "rejected";
  created_at: string;
  updated_at: string;
}

export interface EquitySnapshotRecord {
  id: number;
  ts: string;
  broker_mode: string;
  equity: number;
  cash: number;
  buying_power_used: number;
  realized_pnl: number;
  unrealized_pnl: number;
  net_delta: number;
  net_theta: number;
  net_vega: number;
  open_spreads: number;
}

export interface AuditLogRecord {
  id: number;
  ts: string;
  level: AuditLevel;
  category: string;
  message: string;
  details_json: string | null;
}

export interface OrderLegInput {
  symbol: string;
  side: "sell_to_open" | "buy_to_open" | "buy_to_close" | "sell_to_close";
  quantity: number;
}

export interface BrokerOrderResult {
  broker_order_id: string;
  status: "working" | "filled" | "cancelled" | "rejected";
  fill_price?: number;
  message?: string;
}

export interface CycleReport {
  ts: string;
  broker_mode: BrokerMode;
  bot_enabled: boolean;
  market_open: boolean;
  orders_walked: number;
  orders_filled: number;
  positions_closed: number;
  positions_opened: number;
  skipped_reasons: string[];
  account: AccountSummary;
}

export interface VrpHistoryRecord {
  id: number;
  ts: string;
  broker_mode: string;
  symbol: string;
  spot: number;
  iv: number;
  rv20: number;
  vrp_edge: number;
  iv_rank: number;
}

export interface DashboardState {
  version: string;
  ts: string;
  broker_mode: BrokerMode;
  allow_live_trading: boolean;
  auth_status: {
    cf_access_enabled: boolean;
    cf_access_email: string | null;
    token_auth_enabled: boolean;
  };
  market_clock: MarketClock;
  config: BotConfig;
  account: AccountSummary;
  portfolio_greeks: {
    net_delta: number;
    net_gamma: number;
    net_theta: number;
    net_vega: number;
  };
  stats: {
    open_spreads: number;
    working_orders: number;
    closed_spreads: number;
    win_rate: number | null;
    buying_power_used_pct: number;
    vrp_history_rows: number;
  };
  underlyings: UnderlyingSnapshot[];
  spreads: SpreadRecord[];
  working_orders: WorkingOrderRecord[];
  equity_curve: EquitySnapshotRecord[];
  audit_logs: AuditLogRecord[];
}
