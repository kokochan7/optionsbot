import { ensureSchema } from "../db/repository";
import {
  addDaysIsoDate,
  blackScholes,
  daysBetweenIso,
  roundCents,
} from "../math/quant";
import type {
  AccountSummary,
  BrokerOrderResult,
  MarketClock,
  OptionContract,
  OrderLegInput,
  SpreadRecord,
  UnderlyingSnapshot,
} from "../types";
import type { BrokerAdapter } from "./interface";

interface SimSeed {
  spot: number;
  iv: number;
  rv20: number;
  iv_rank: number;
  strikeStep: number;
}

const SIM_SEEDS: Record<string, SimSeed> = {
  SPY: { spot: 592.4, iv: 0.178, rv20: 0.132, iv_rank: 48, strikeStep: 1 },
  QQQ: { spot: 514.8, iv: 0.224, rv20: 0.175, iv_rank: 54, strikeStep: 1 },
  IWM: { spot: 229.5, iv: 0.248, rv20: 0.194, iv_rank: 58, strikeStep: 1 },
  TLT: { spot: 91.2, iv: 0.165, rv20: 0.134, iv_rank: 41, strikeStep: 1 },
  GLD: { spot: 248.6, iv: 0.152, rv20: 0.145, iv_rank: 22, strikeStep: 1 },
};

const RISK_FREE_RATE = 0.045;

function occSymbol(
  underlying: string,
  expiration: string,
  kind: "call" | "put",
  strike: number
): string {
  const yymmdd = expiration.replaceAll("-", "").slice(2);
  const cp = kind === "call" ? "C" : "P";
  const strikeInt = String(Math.round(strike * 1000)).padStart(8, "0");
  return `${underlying}${yymmdd}${cp}${strikeInt}`;
}

/** Deterministic-ish pseudo-random Gaussian using Web Crypto for realistic simulation steps. */
function randNormal(): number {
  const buf = new Uint32Array(2);
  crypto.getRandomValues(buf);
  const u1 = Math.max(1e-7, (buf[0]! + 1) / 4294967297);
  const u2 = (buf[1]! + 1) / 4294967297;
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

interface SimRow {
  symbol: string;
  spot: number;
  iv: number;
  rv20: number;
  iv_rank: number;
  step_count: number;
  updated_at: string;
}

interface SimAccountRow {
  starting_cash: number;
  cash: number;
  realized_pnl: number;
  sim_day_offset: number;
  updated_at: string;
}

/**
 * Realistic D1-backed Black-Scholes VRP simulator.
 * Gives zero-friction paper testing on optionsbot.kennykao.workers.dev before
 * connecting Tradier Sandbox or Alpaca Paper keys.
 */
export class SimulatorBroker implements BrokerAdapter {
  readonly mode = "simulator" as const;
  private seededSymbols = new Set<string>();
  private accountSeeded = false;

  constructor(private readonly db: D1Database) {}

  private async ensureSimState(symbols: string[]): Promise<void> {
    await ensureSchema(this.db);
    const missing = symbols.filter((s) => !this.seededSymbols.has(s));
    if (this.accountSeeded && missing.length === 0) return;

    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];

    if (!this.accountSeeded) {
      stmts.push(
        this.db
          .prepare(
            `INSERT OR IGNORE INTO sim_account (id, starting_cash, cash, realized_pnl, sim_day_offset, updated_at)
             VALUES (1, 50000.0, 50000.0, 0.0, 0, ?)`
          )
          .bind(now)
      );
    }

    for (const sym of missing) {
      const seed = SIM_SEEDS[sym] ?? {
        spot: 150,
        iv: 0.24,
        rv20: 0.19,
        iv_rank: 45,
        strikeStep: 1,
      };
      stmts.push(
        this.db
          .prepare(
            `INSERT OR IGNORE INTO sim_market_state (symbol, spot, iv, rv20, iv_rank, step_count, updated_at)
             VALUES (?, ?, ?, ?, ?, 0, ?)`
          )
          .bind(sym, seed.spot, seed.iv, seed.rv20, seed.iv_rank, now)
      );
    }

    if (stmts.length > 0) {
      await this.db.batch(stmts);
    }
    this.accountSeeded = true;
    for (const sym of missing) this.seededSymbols.add(sym);
  }

  private async getSimAccountRow(): Promise<SimAccountRow> {
    await this.ensureSimState(Object.keys(SIM_SEEDS));
    const row = await this.db
      .prepare("SELECT * FROM sim_account WHERE id = 1")
      .first<SimAccountRow>();
    return (
      row ?? {
        starting_cash: 50000,
        cash: 50000,
        realized_pnl: 0,
        sim_day_offset: 0,
        updated_at: new Date().toISOString(),
      }
    );
  }

  private async getSimToday(): Promise<Date> {
    const acc = await this.getSimAccountRow();
    return new Date(Date.now() + acc.sim_day_offset * 86_400_000);
  }

  async getMarketClock(): Promise<MarketClock> {
    return { is_open: true, state: "simulated" };
  }

  async getAccount(openSpreads: SpreadRecord[]): Promise<AccountSummary> {
    const acc = await this.getSimAccountRow();
    const buyingPowerUsed = openSpreads
      .filter((s) => s.status === "open" || s.status === "pending_open" || s.status === "pending_close")
      .reduce((sum, s) => sum + s.max_loss, 0);
    const unrealizedPnl = openSpreads
      .filter((s) => s.status === "open" || s.status === "pending_close")
      .reduce((sum, s) => sum + s.unrealized_pnl, 0);

    const equity = roundCents(acc.starting_cash + acc.realized_pnl + unrealizedPnl);
    const cash = roundCents(acc.starting_cash + acc.realized_pnl);
    const buyingPower = roundCents(Math.max(0, equity - buyingPowerUsed));

    return {
      broker_mode: this.mode,
      equity,
      cash,
      buying_power: buyingPower,
      buying_power_used: roundCents(buyingPowerUsed),
      realized_pnl: roundCents(acc.realized_pnl),
      unrealized_pnl: roundCents(unrealizedPnl),
      sim_day_offset: acc.sim_day_offset,
    };
  }

  async getUnderlyingSnapshots(
    symbols: string[],
    minVrpEdge: number,
    minIvRank: number
  ): Promise<UnderlyingSnapshot[]> {
    await this.ensureSimState(symbols);
    const allRows = await this.db
      .prepare("SELECT * FROM sim_market_state")
      .all<SimRow>();
    const bySymbol = new Map<string, SimRow>();
    for (const r of allRows.results ?? []) bySymbol.set(r.symbol, r);

    const snapshots: UnderlyingSnapshot[] = [];

    for (const sym of symbols) {
      const row = bySymbol.get(sym);
      if (!row) continue;

      const vrpEdge = Number((row.iv - row.rv20).toFixed(4));
      let eligible = true;
      let reason = "VRP edge & IV rank pass";

      if (vrpEdge < minVrpEdge) {
        eligible = false;
        reason = `VRP ${(vrpEdge * 100).toFixed(1)}% < ${(minVrpEdge * 100).toFixed(1)}% min`;
      } else if (row.iv_rank < minIvRank) {
        eligible = false;
        reason = `IVR ${row.iv_rank.toFixed(0)} < ${minIvRank.toFixed(0)} min`;
      }

      snapshots.push({
        symbol: sym,
        spot: roundCents(row.spot),
        iv: Number(row.iv.toFixed(4)),
        rv20: Number(row.rv20.toFixed(4)),
        vrp_edge: vrpEdge,
        iv_rank: Math.round(row.iv_rank),
        eligible,
        reason,
      });
    }
    return snapshots;
  }

  async getOptionChain(
    symbol: string,
    minDte: number,
    maxDte: number
  ): Promise<OptionContract[]> {
    await this.ensureSimState([symbol]);
    const row = await this.db
      .prepare("SELECT * FROM sim_market_state WHERE symbol = ?")
      .bind(symbol)
      .first<SimRow>();
    if (!row) return [];

    const simToday = await this.getSimToday();
    const targetDte = Math.round((minDte + maxDte) / 2);
    const expiration = addDaysIsoDate(simToday, targetDte);
    const T = targetDte / 365;
    const spot = row.spot;
    const baseIv = row.iv;
    const step = spot > 300 ? 5 : spot > 100 ? 2 : 1;
    const center = Math.round(spot / step) * step;

    const contracts: OptionContract[] = [];
    for (let offset = -28; offset <= 28; offset++) {
      const strike = center + offset * step;
      if (strike <= 0) continue;

      // Realistic equity volatility skew: OTM puts carry higher IV than ATM/calls
      const moneyness = (spot - strike) / spot;
      const skewIv = Math.max(0.08, baseIv + moneyness * 0.22 + moneyness * moneyness * 0.35);

      for (const kind of ["put", "call"] as const) {
        const g = blackScholes(spot, strike, RISK_FREE_RATE, skewIv, T, kind);
        const halfSpread = Math.max(0.02, Math.min(0.12, g.price * 0.025));
        const bid = roundCents(Math.max(0.01, g.price - halfSpread));
        const ask = roundCents(Math.max(bid + 0.02, g.price + halfSpread));
        const mid = roundCents((bid + ask) / 2);

        contracts.push({
          symbol: occSymbol(symbol, expiration, kind, strike),
          underlying: symbol,
          expiration,
          dte: targetDte,
          strike,
          kind,
          bid,
          ask,
          mid,
          iv: Number(skewIv.toFixed(4)),
          delta: Number(g.delta.toFixed(4)),
          gamma: Number(g.gamma.toFixed(5)),
          theta: Number(g.theta.toFixed(4)),
          vega: Number(g.vega.toFixed(4)),
          open_interest: 2500 + Math.abs(offset) * 180,
        });
      }
    }

    return contracts;
  }

  async markSpread(spread: SpreadRecord): Promise<{
    current_mark: number;
    dte: number;
    net_delta: number;
    net_gamma: number;
    net_theta: number;
    net_vega: number;
  }> {
    await this.ensureSimState([spread.underlying]);
    const row = await this.db
      .prepare("SELECT * FROM sim_market_state WHERE symbol = ?")
      .bind(spread.underlying)
      .first<SimRow>();
    const spot = row?.spot ?? 100;
    const baseIv = row?.iv ?? Math.max(0.12, spread.entry_iv);

    const simToday = await this.getSimToday();
    const dte = daysBetweenIso(simToday.toISOString().slice(0, 10), spread.expiration);
    const T = Math.max(0, dte / 365);

    const priceLeg = (strike: number | null, kind: "put" | "call") => {
      if (strike === null) return { price: 0, delta: 0, gamma: 0, theta: 0, vega: 0 };
      const moneyness = (spot - strike) / spot;
      const skewIv = Math.max(0.08, baseIv + moneyness * 0.22 + moneyness * moneyness * 0.35);
      return blackScholes(spot, strike, RISK_FREE_RATE, skewIv, T, kind);
    };

    const sp = priceLeg(spread.short_put_strike, "put");
    const lp = priceLeg(spread.long_put_strike, "put");
    const sc = priceLeg(spread.short_call_strike, "call");
    const lc = priceLeg(spread.long_call_strike, "call");

    // Mark = debit required to close the short spread (short - long)
    const rawMark = sp.price - lp.price + (sc.price - lc.price);
    const current_mark = roundCents(Math.max(0.01, Math.min(spread.width, rawMark)));

    const mult = 100 * spread.quantity;
    // Short position sign: -short + long
    const net_delta = Number(((-sp.delta + lp.delta - sc.delta + lc.delta) * mult).toFixed(2));
    const net_gamma = Number(((-sp.gamma + lp.gamma - sc.gamma + lc.gamma) * mult).toFixed(3));
    const net_theta = Number(((-sp.theta + lp.theta - sc.theta + lc.theta) * mult).toFixed(2));
    const net_vega = Number(((-sp.vega + lp.vega - sc.vega + lc.vega) * mult).toFixed(2));

    return { current_mark, dte, net_delta, net_gamma, net_theta, net_vega };
  }

  async placeSpreadOrder(params: {
    underlying: string;
    legs: OrderLegInput[];
    orderType: "credit" | "debit";
    limitPrice: number;
    naturalPrice: number;
  }): Promise<BrokerOrderResult> {
    const id = `SIM-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    // Simulate realistic passive fill behavior: fills immediately ~55% at mid,
    // otherwise stays working so the stateless price walker gets exercised on next cycle.
    const atNatural =
      params.orderType === "credit"
        ? params.limitPrice <= params.naturalPrice + 0.01
        : params.limitPrice >= params.naturalPrice - 0.01;
    const filledNow = atNatural || Math.random() < 0.6;

    return {
      broker_order_id: id,
      status: filledNow ? "filled" : "working",
      fill_price: filledNow ? roundCents(params.limitPrice) : undefined,
      message: filledNow ? "Filled in simulator" : "Working passive mid limit in simulator",
    };
  }

  async getOrderStatus(
    brokerOrderId: string,
    currentLimitPrice: number,
    naturalPrice: number,
    side: "open" | "close"
  ): Promise<BrokerOrderResult> {
    const atNatural =
      side === "open"
        ? currentLimitPrice <= naturalPrice + 0.01
        : currentLimitPrice >= naturalPrice - 0.01;
    const filled = atNatural || Math.random() < 0.55;
    return {
      broker_order_id: brokerOrderId,
      status: filled ? "filled" : "working",
      fill_price: filled ? roundCents(currentLimitPrice) : undefined,
    };
  }

  async replaceSpreadOrder(params: {
    brokerOrderId: string;
    underlying: string;
    legs: OrderLegInput[];
    orderType: "credit" | "debit";
    newLimitPrice: number;
    naturalPrice: number;
  }): Promise<BrokerOrderResult> {
    const atNatural =
      params.orderType === "credit"
        ? params.newLimitPrice <= params.naturalPrice + 0.01
        : params.newLimitPrice >= params.naturalPrice - 0.01;
    const filled = atNatural || Math.random() < 0.65;
    return {
      broker_order_id: params.brokerOrderId,
      status: filled ? "filled" : "working",
      fill_price: filled ? roundCents(params.newLimitPrice) : undefined,
    };
  }

  async cancelOrder(_brokerOrderId: string): Promise<void> {
    // No external call required in simulator
  }

  async onSpreadClosed(realizedPnlDollars: number): Promise<void> {
    await ensureSchema(this.db);
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `UPDATE sim_account
         SET realized_pnl = realized_pnl + ?, cash = cash + ?, updated_at = ?
         WHERE id = 1`
      )
      .bind(realizedPnlDollars, realizedPnlDollars, now)
      .run();
  }

  /**
   * Advances simulated market prices via GBM + mean-reverting IV + simulated calendar days
   * so the user can test theta decay, take-profits, stop-losses, and DTE rolls interactively.
   */
  async advanceSimulation(days = 1): Promise<void> {
    const symbols = Object.keys(SIM_SEEDS);
    await this.ensureSimState(symbols);
    const now = new Date().toISOString();

    const rows = await this.db
      .prepare("SELECT * FROM sim_market_state")
      .all<SimRow>();

    const dt = days / 252;
    const commonShock = randNormal(); // market-wide factor (correlated moves across ETFs)

    const stmts: D1PreparedStatement[] = [
      this.db
        .prepare(
          "UPDATE sim_account SET sim_day_offset = sim_day_offset + ?, updated_at = ? WHERE id = 1"
        )
        .bind(days, now),
    ];

    for (const r of rows.results ?? []) {
      const seed = SIM_SEEDS[r.symbol] ?? {
        spot: r.spot,
        iv: 0.22,
        rv20: 0.18,
        iv_rank: 45,
        strikeStep: 1,
      };
      const idioShock = randNormal();
      const z = 0.65 * commonShock + 0.76 * idioShock;
      // Realistic slight positive equity drift (7% annual) + realized vol shock
      const drift = (0.07 - 0.5 * r.rv20 * r.rv20) * dt;
      const newSpot = roundCents(Math.max(5, r.spot * Math.exp(drift + r.rv20 * Math.sqrt(dt) * z)));

      // Leverage effect: down moves push IV up, up moves gently compress IV
      const ret = Math.log(newSpot / r.spot);
      const meanRevIv = r.iv + 0.15 * (seed.iv - r.iv) - 0.65 * ret + 0.005 * randNormal();
      const newIv = Math.max(0.09, Math.min(0.65, meanRevIv));
      const newRv = Math.max(
        0.07,
        Math.min(0.55, r.rv20 + 0.12 * (seed.rv20 - r.rv20) + 0.2 * Math.abs(ret))
      );
      const newIvr = Math.max(
        5,
        Math.min(98, 50 + ((newIv - seed.iv) / Math.max(0.05, seed.iv * 0.45)) * 35)
      );

      stmts.push(
        this.db
          .prepare(
            `UPDATE sim_market_state
             SET spot = ?, iv = ?, rv20 = ?, iv_rank = ?, step_count = step_count + 1, updated_at = ?
             WHERE symbol = ?`
          )
          .bind(newSpot, newIv, newRv, newIvr, now, r.symbol)
      );
    }

    await this.db.batch(stmts);
  }

  async resetSimulation(): Promise<void> {
    await ensureSchema(this.db);
    await this.db.batch([
      this.db.prepare("DELETE FROM spreads WHERE broker_mode = 'simulator'"),
      this.db.prepare("DELETE FROM working_orders"),
      this.db.prepare("DELETE FROM equity_snapshots WHERE broker_mode = 'simulator'"),
      this.db.prepare("DELETE FROM audit_logs"),
      this.db.prepare("DELETE FROM sim_market_state"),
      this.db.prepare("DELETE FROM sim_account"),
    ]);
    this.accountSeeded = false;
    this.seededSymbols.clear();
    await this.ensureSimState(Object.keys(SIM_SEEDS));
  }
}
