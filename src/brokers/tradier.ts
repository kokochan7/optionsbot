import { daysBetweenIso, realizedVolatility, roundCents } from "../math/quant";
import type {
  AccountSummary,
  BrokerMode,
  BrokerOrderResult,
  MarketClock,
  OptionContract,
  OrderLegInput,
  SpreadRecord,
  UnderlyingSnapshot,
} from "../types";
import type { BrokerAdapter } from "./interface";

/**
 * Tradier REST API Broker Adapter (supports both Tradier Sandbox & Tradier Live).
 * Uses native ORATS Greeks (`greeks=true`) and multileg credit/debit orders (`class=multileg`).
 */
export class TradierBroker implements BrokerAdapter {
  readonly mode: BrokerMode;
  private readonly baseUrl: string;

  constructor(
    private readonly token: string,
    private readonly accountId: string,
    isLive: boolean
  ) {
    this.mode = isLive ? "tradier_live" : "tradier_sandbox";
    this.baseUrl = isLive
      ? "https://api.tradier.com/v1"
      : "https://sandbox.tradier.com/v1";
  }

  private async request<T>(
    path: string,
    init?: RequestInit
  ): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Tradier API ${res.status} on ${path}: ${text.slice(0, 300)}`);
    }
    return (await res.json()) as T;
  }

  async getMarketClock(): Promise<MarketClock> {
    const data = await this.request<{
      clock?: { state?: string; next_change?: string };
    }>("/markets/clock");
    const state = (data.clock?.state ?? "closed") as MarketClock["state"];
    return {
      is_open: state === "open",
      state,
      next_change: data.clock?.next_change,
    };
  }

  async getAccount(openSpreads: SpreadRecord[]): Promise<AccountSummary> {
    const data = await this.request<{
      balances?: {
        total_equity?: number;
        total_cash?: number;
        option_buying_power?: number;
        margin?: { option_buying_power?: number };
        cash?: { cash_available?: number };
        close_pl?: number;
        open_pl?: number;
      };
    }>(`/accounts/${this.accountId}/balances`);

    const b = data.balances ?? {};
    const equity = roundCents(Number(b.total_equity ?? 0));
    const cash = roundCents(Number(b.total_cash ?? 0));
    const buyingPower = roundCents(
      Number(
        b.option_buying_power ??
          b.margin?.option_buying_power ??
          b.cash?.cash_available ??
          cash
      )
    );
    const buyingPowerUsed = roundCents(
      openSpreads
        .filter((s) => s.status === "open" || s.status === "pending_open")
        .reduce((acc, s) => acc + s.max_loss, 0)
    );
    const unrealizedPnl = roundCents(
      b.open_pl !== undefined
        ? Number(b.open_pl)
        : openSpreads
            .filter((s) => s.status === "open")
            .reduce((acc, s) => acc + s.unrealized_pnl, 0)
    );

    return {
      broker_mode: this.mode,
      equity,
      cash,
      buying_power: buyingPower,
      buying_power_used: buyingPowerUsed,
      realized_pnl: roundCents(Number(b.close_pl ?? 0)),
      unrealized_pnl: unrealizedPnl,
    };
  }

  async getUnderlyingSnapshots(
    symbols: string[],
    minVrpEdge: number,
    minIvRank: number
  ): Promise<UnderlyingSnapshot[]> {
    if (symbols.length === 0) return [];

    const quoteResp = await this.request<{
      quotes?: { quote?: Record<string, unknown> | Record<string, unknown>[] };
    }>(`/markets/quotes?symbols=${encodeURIComponent(symbols.join(","))}`);
    const rawQuotes = quoteResp.quotes?.quote;
    const quoteList = Array.isArray(rawQuotes) ? rawQuotes : rawQuotes ? [rawQuotes] : [];
    const spotBySymbol = new Map<string, number>();
    for (const q of quoteList) {
      spotBySymbol.set(String(q.symbol), Number(q.last ?? q.bid ?? 0));
    }

    const start = new Date(Date.now() - 45 * 86_400_000).toISOString().slice(0, 10);
    const snapshots: UnderlyingSnapshot[] = [];

    for (const sym of symbols) {
      const spot = spotBySymbol.get(sym) ?? 0;
      if (spot <= 0) continue;

      let rv20 = 0.18;
      try {
        const hist = await this.request<{
          history?: { day?: Array<{ close: number }> | { close: number } };
        }>(`/markets/history?symbol=${encodeURIComponent(sym)}&interval=daily&start=${start}`);
        const days = hist.history?.day;
        const arr = Array.isArray(days) ? days : days ? [days] : [];
        const closes = arr.slice(-21).map((d) => Number(d.close)).filter((c) => c > 0);
        if (closes.length >= 5) {
          rv20 = realizedVolatility(closes);
        }
      } catch {
        // Fallback RV if history unavailable on sandbox
      }

      // Estimate ATM 30-45 DTE IV from the chain
      let atmIv = rv20 + 0.02;
      try {
        const chain = await this.getOptionChain(sym, 25, 50);
        const puts = chain.filter((c) => c.kind === "put" && c.iv > 0);
        if (puts.length > 0) {
          puts.sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot));
          atmIv = puts[0]!.iv;
        }
      } catch {
        // Keep fallback
      }

      const vrpEdge = Number((atmIv - rv20).toFixed(4));
      // Approximate IV Rank proxy when 52-week IV history isn't separately subscribed
      const ivRank = Math.max(0, Math.min(100, Math.round(50 + (vrpEdge / 0.1) * 50)));
      const eligible = vrpEdge >= minVrpEdge && ivRank >= minIvRank;
      const reason = eligible
        ? "VRP edge & IV rank pass"
        : vrpEdge < minVrpEdge
        ? `VRP ${(vrpEdge * 100).toFixed(1)}% < ${(minVrpEdge * 100).toFixed(1)}% min`
        : `IVR ${ivRank} < ${minIvRank} min`;

      snapshots.push({
        symbol: sym,
        spot: roundCents(spot),
        iv: Number(atmIv.toFixed(4)),
        rv20: Number(rv20.toFixed(4)),
        vrp_edge: vrpEdge,
        iv_rank: ivRank,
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
    const expResp = await this.request<{
      expirations?: { date?: string[] | string };
    }>(`/markets/options/expirations?symbol=${encodeURIComponent(symbol)}&includeAllRoots=true`);

    const rawDates = expResp.expirations?.date;
    const dates = Array.isArray(rawDates) ? rawDates : rawDates ? [rawDates] : [];
    const todayIso = new Date().toISOString().slice(0, 10);
    const targetDte = (minDte + maxDte) / 2;

    const candidates = dates
      .map((d) => ({ date: d, dte: daysBetweenIso(todayIso, d) }))
      .filter((x) => x.dte >= minDte && x.dte <= maxDte)
      .sort((a, b) => Math.abs(a.dte - targetDte) - Math.abs(b.dte - targetDte));

    const chosen = candidates[0];
    if (!chosen) return [];

    const chainResp = await this.request<{
      options?: { option?: Array<Record<string, unknown>> };
    }>(
      `/markets/options/chains?symbol=${encodeURIComponent(symbol)}&expiration=${chosen.date}&greeks=true`
    );

    const opts = chainResp.options?.option ?? [];
    return opts
      .map((o): OptionContract => {
        const greeks = (o.greeks ?? {}) as Record<string, unknown>;
        const bid = Number(o.bid ?? 0);
        const ask = Number(o.ask ?? 0);
        return {
          symbol: String(o.symbol),
          underlying: symbol,
          expiration: chosen.date,
          dte: chosen.dte,
          strike: Number(o.strike),
          kind: o.option_type === "call" ? "call" : "put",
          bid,
          ask,
          mid: roundCents((bid + ask) / 2),
          iv: Number(greeks.mid_iv ?? greeks.smv_vol ?? 0),
          delta: Number(greeks.delta ?? 0),
          gamma: Number(greeks.gamma ?? 0),
          theta: Number(greeks.theta ?? 0),
          vega: Number(greeks.vega ?? 0),
          open_interest: Number(o.open_interest ?? 0),
        };
      })
      .filter((c) => c.ask > 0);
  }

  async markSpread(spread: SpreadRecord): Promise<{
    current_mark: number;
    dte: number;
    net_delta: number;
    net_gamma: number;
    net_theta: number;
    net_vega: number;
    stale?: boolean;
  }> {
    const legSymbols = [
      spread.short_put_symbol,
      spread.long_put_symbol,
      spread.short_call_symbol,
      spread.long_call_symbol,
    ].filter((s): s is string => Boolean(s));

    const todayIso = new Date().toISOString().slice(0, 10);
    const dte = daysBetweenIso(todayIso, spread.expiration);

    if (legSymbols.length === 0) {
      return {
        current_mark: spread.current_mark,
        dte,
        net_delta: 0,
        net_gamma: 0,
        net_theta: 0,
        net_vega: 0,
      };
    }

    const qResp = await this.request<{
      quotes?: { quote?: Record<string, unknown> | Record<string, unknown>[] };
    }>(`/markets/quotes?symbols=${encodeURIComponent(legSymbols.join(","))}&greeks=true`);
    const raw = qResp.quotes?.quote;
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    const bySym = new Map<string, Record<string, unknown>>();
    for (const q of list) bySym.set(String(q.symbol), q);

    let missingQuote = false;
    const legMid = (sym: string | null) => {
      if (!sym) return { mid: 0, delta: 0, gamma: 0, theta: 0, vega: 0 };
      const q = bySym.get(sym);
      const bid = Number(q?.bid ?? 0);
      const ask = Number(q?.ask ?? 0);
      if (!q || ask <= 0) {
        missingQuote = true;
        return { mid: 0, delta: 0, gamma: 0, theta: 0, vega: 0 };
      }
      const g = (q.greeks ?? {}) as Record<string, unknown>;
      return {
        mid: (bid + ask) / 2,
        delta: Number(g.delta ?? 0),
        gamma: Number(g.gamma ?? 0),
        theta: Number(g.theta ?? 0),
        vega: Number(g.vega ?? 0),
      };
    };

    const sp = legMid(spread.short_put_symbol);
    const lp = legMid(spread.long_put_symbol);
    const sc = legMid(spread.short_call_symbol);
    const lc = legMid(spread.long_call_symbol);

    if (missingQuote) {
      return {
        current_mark: spread.current_mark,
        dte,
        net_delta: spread.net_delta,
        net_gamma: spread.net_gamma,
        net_theta: spread.net_theta,
        net_vega: spread.net_vega,
        stale: true,
      };
    }

    const mark = roundCents(
      Math.max(0.01, Math.min(spread.width, sp.mid - lp.mid + (sc.mid - lc.mid)))
    );
    const mult = 100 * spread.quantity;

    return {
      current_mark: mark,
      dte,
      net_delta: Number(((-sp.delta + lp.delta - sc.delta + lc.delta) * mult).toFixed(2)),
      net_gamma: Number(((-sp.gamma + lp.gamma - sc.gamma + lc.gamma) * mult).toFixed(3)),
      net_theta: Number(((-sp.theta + lp.theta - sc.theta + lc.theta) * mult).toFixed(2)),
      net_vega: Number(((-sp.vega + lp.vega - sc.vega + lc.vega) * mult).toFixed(2)),
      stale: false,
    };
  }

  async placeSpreadOrder(params: {
    underlying: string;
    legs: OrderLegInput[];
    orderType: "credit" | "debit";
    limitPrice: number;
    naturalPrice: number;
  }): Promise<BrokerOrderResult> {
    const form = new URLSearchParams();
    form.set("class", "multileg");
    form.set("symbol", params.underlying);
    form.set("type", params.orderType);
    form.set("duration", "day");
    form.set("price", roundCents(params.limitPrice).toFixed(2));

    params.legs.forEach((leg, i) => {
      form.set(`option_symbol[${i}]`, leg.symbol);
      form.set(`side[${i}]`, leg.side);
      form.set(`quantity[${i}]`, String(leg.quantity));
    });

    const resp = await this.request<{
      order?: { id?: number | string; status?: string };
    }>(`/accounts/${this.accountId}/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });

    const id = String(resp.order?.id ?? "");
    return {
      broker_order_id: id,
      status: resp.order?.status === "filled" ? "filled" : "working",
      fill_price: resp.order?.status === "filled" ? roundCents(params.limitPrice) : undefined,
    };
  }

  async getOrderStatus(
    brokerOrderId: string,
    _currentLimitPrice: number,
    _naturalPrice: number,
    _side: "open" | "close"
  ): Promise<BrokerOrderResult> {
    const resp = await this.request<{
      order?: { id?: number | string; status?: string; avg_fill_price?: number; price?: number };
    }>(`/accounts/${this.accountId}/orders/${brokerOrderId}`);

    const st = String(resp.order?.status ?? "open").toLowerCase();
    const mapped: BrokerOrderResult["status"] =
      st === "filled"
        ? "filled"
        : st === "canceled" || st === "cancelled" || st === "expired"
        ? "cancelled"
        : st === "rejected"
        ? "rejected"
        : "working";

    return {
      broker_order_id: brokerOrderId,
      status: mapped,
      fill_price:
        mapped === "filled"
          ? Math.abs(Number(resp.order?.avg_fill_price ?? resp.order?.price ?? 0))
          : undefined,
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
    // Multileg order modification in Tradier is cleanest via cancel + replace
    await this.cancelOrder(params.brokerOrderId);
    return this.placeSpreadOrder({
      underlying: params.underlying,
      legs: params.legs,
      orderType: params.orderType,
      limitPrice: params.newLimitPrice,
      naturalPrice: params.naturalPrice,
    });
  }

  async cancelOrder(brokerOrderId: string): Promise<void> {
    await this.request(`/accounts/${this.accountId}/orders/${brokerOrderId}`, {
      method: "DELETE",
    });
  }
}
