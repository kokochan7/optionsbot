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
 * Alpaca REST API Broker Adapter (supports Alpaca Paper & Alpaca Live).
 * Uses Alpaca Trading v2 (`order_class: "mleg"`) and Options Market Data v1beta1 snapshots.
 */
export class AlpacaBroker implements BrokerAdapter {
  readonly mode: BrokerMode;
  private readonly tradingUrl: string;
  private readonly dataUrl = "https://data.alpaca.markets";
  private readonly spotCache = new Map<string, number>();
  private readonly chainCache = new Map<string, OptionContract[]>();

  constructor(
    private readonly apiKey: string,
    private readonly apiSecret: string,
    isLive: boolean
  ) {
    this.mode = isLive ? "alpaca_live" : "alpaca_paper";
    this.tradingUrl = isLive
      ? "https://api.alpaca.markets"
      : "https://paper-api.alpaca.markets";
  }

  private async request<T>(baseUrl: string, path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        "APCA-API-KEY-ID": this.apiKey,
        "APCA-API-SECRET-KEY": this.apiSecret,
        Accept: "application/json",
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Alpaca API ${res.status} on ${path}: ${text.slice(0, 300)}`);
    }
    if (res.status === 204) return {} as T;
    return (await res.json()) as T;
  }

  async getMarketClock(): Promise<MarketClock> {
    const clock = await this.request<{
      is_open: boolean;
      next_open?: string;
      next_close?: string;
    }>(this.tradingUrl, "/v2/clock");
    return {
      is_open: Boolean(clock.is_open),
      state: clock.is_open ? "open" : "closed",
      next_change: clock.is_open ? clock.next_close : clock.next_open,
    };
  }

  async getAccount(openSpreads: SpreadRecord[]): Promise<AccountSummary> {
    const acc = await this.request<{
      equity: string;
      cash: string;
      options_buying_power?: string;
      buying_power: string;
      last_equity?: string;
    }>(this.tradingUrl, "/v2/account");

    const equity = roundCents(Number(acc.equity ?? 0));
    const cash = roundCents(Number(acc.cash ?? 0));
    const buyingPower = roundCents(Number(acc.options_buying_power ?? acc.buying_power ?? 0));
    const buyingPowerUsed = roundCents(
      openSpreads
        .filter((s) => s.status === "open" || s.status === "pending_open")
        .reduce((sum, s) => sum + s.max_loss, 0)
    );
    const unrealizedPnl = roundCents(
      openSpreads
        .filter((s) => s.status === "open")
        .reduce((sum, s) => sum + s.unrealized_pnl, 0)
    );
    const realizedPnl = roundCents(
      openSpreads
        .filter((s) => s.status === "closed")
        .reduce((sum, s) => sum + s.realized_pnl, 0)
    );

    return {
      broker_mode: this.mode,
      equity,
      cash,
      buying_power: buyingPower,
      buying_power_used: buyingPowerUsed,
      realized_pnl: realizedPnl,
      unrealized_pnl: unrealizedPnl,
    };
  }

  async getUnderlyingSnapshots(
    symbols: string[],
    minVrpEdge: number,
    minIvRank: number
  ): Promise<UnderlyingSnapshot[]> {
    if (symbols.length === 0) return [];
    const start = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const symParam = encodeURIComponent(symbols.join(","));

    // 1. Fetch live spot quotes + 20-day daily bars in parallel (2 batch calls total)
    const [liveSnapResp, barsResp] = await Promise.all([
      this.request<
        Record<
          string,
          {
            latestTrade?: { p?: number };
            latestQuote?: { bp?: number; ap?: number };
            dailyBar?: { c?: number };
            prevDailyBar?: { c?: number };
          }
        >
      >(this.dataUrl, `/v2/stocks/snapshots?symbols=${symParam}&feed=iex`).catch(() => ({})),
      this.request<{ bars?: Record<string, Array<{ c: number }>> }>(
        this.dataUrl,
        `/v2/stocks/bars?symbols=${symParam}&timeframe=1Day&start=${encodeURIComponent(start)}&limit=200&feed=iex`
      ).catch(() => ({ bars: {} })),
    ]);

    const liveSnaps = liveSnapResp as Record<
      string,
      {
        latestTrade?: { p?: number };
        latestQuote?: { bp?: number; ap?: number };
        dailyBar?: { c?: number };
        prevDailyBar?: { c?: number };
      }
    >;
    const barsBySym: Record<string, Array<{ c: number }>> =
      (barsResp as { bars?: Record<string, Array<{ c: number }>> }).bars ?? {};

    // 2. Fetch ATM IV for each underlying in parallel
    const results = await Promise.all(
      symbols.map(async (sym): Promise<UnderlyingSnapshot | null> => {
        const snap = liveSnaps[sym];
        const symBars = (barsBySym[sym] ?? []).map((b) => Number(b.c)).filter((c) => c > 0);
        const quoteMid =
          snap?.latestQuote?.bp && snap?.latestQuote?.ap
            ? (snap.latestQuote.bp + snap.latestQuote.ap) / 2
            : 0;
        const spot =
          Number(snap?.latestTrade?.p ?? 0) ||
          quoteMid ||
          Number(snap?.dailyBar?.c ?? 0) ||
          Number(snap?.prevDailyBar?.c ?? 0) ||
          (symBars.length > 0 ? symBars[symBars.length - 1]! : 0);

        if (spot <= 0) return null;
        this.spotCache.set(sym, spot);

        let rv20 = 0.18;
        if (symBars.length >= 5) {
          rv20 = realizedVolatility(symBars.slice(-21));
        }

        let atmIv = rv20 + 0.02;
        try {
          const chain = await this.getOptionChain(sym, 30, 45);
          const puts = chain.filter((c) => c.kind === "put" && c.iv > 0);
          if (puts.length > 0) {
            puts.sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot));
            atmIv = puts[0]!.iv;
          }
        } catch {
          // Fallback IV
        }

        const vrpEdge = Number((atmIv - rv20).toFixed(4));
        const ivRank = Math.max(0, Math.min(100, Math.round(50 + (vrpEdge / 0.1) * 50)));
        const eligible = vrpEdge >= minVrpEdge && ivRank >= minIvRank;

        return {
          symbol: sym,
          spot: roundCents(spot),
          iv: Number(atmIv.toFixed(4)),
          rv20: Number(rv20.toFixed(4)),
          vrp_edge: vrpEdge,
          iv_rank: ivRank,
          eligible,
          reason: eligible
            ? "VRP edge & IV rank pass"
            : vrpEdge < minVrpEdge
            ? `VRP ${(vrpEdge * 100).toFixed(1)}% < ${(minVrpEdge * 100).toFixed(1)}% min`
            : `IVR ${ivRank} < ${minIvRank} min`,
        };
      })
    );

    return results.filter((x): x is UnderlyingSnapshot => x !== null);
  }

  private async getSpotPrice(symbol: string): Promise<number> {
    const cached = this.spotCache.get(symbol);
    if (cached && cached > 0) return cached;
    try {
      const snap = await this.request<{
        latestTrade?: { p?: number };
        latestQuote?: { bp?: number; ap?: number };
        dailyBar?: { c?: number };
        prevDailyBar?: { c?: number };
      }>(this.dataUrl, `/v2/stocks/${encodeURIComponent(symbol)}/snapshot?feed=iex`);
      const qMid =
        snap.latestQuote?.bp && snap.latestQuote?.ap
          ? (snap.latestQuote.bp + snap.latestQuote.ap) / 2
          : 0;
      const spot =
        Number(snap.latestTrade?.p ?? 0) ||
        qMid ||
        Number(snap.dailyBar?.c ?? 0) ||
        Number(snap.prevDailyBar?.c ?? 0);
      if (spot > 0) {
        this.spotCache.set(symbol, spot);
        return spot;
      }
    } catch {
      // Ignore and fall back to unfiltered chain
    }
    return 0;
  }

  async getOptionChain(
    symbol: string,
    minDte: number,
    maxDte: number
  ): Promise<OptionContract[]> {
    const cacheKey = `${symbol}:${minDte}:${maxDte}`;
    const cached = this.chainCache.get(cacheKey);
    if (cached) return cached;

    const now = new Date();
    const minExp = new Date(now.getTime() + minDte * 86_400_000).toISOString().slice(0, 10);
    const maxExp = new Date(now.getTime() + maxDte * 86_400_000).toISOString().slice(0, 10);
    const spot = await this.getSpotPrice(symbol);

    const strikeParams =
      spot > 0
        ? `&strike_price_gte=${Math.max(1, Math.floor(spot * 0.8))}&strike_price_lte=${Math.ceil(spot * 1.15)}`
        : "";

    const resp = await this.request<{
      snapshots?: Record<
        string,
        {
          latestQuote?: { bp?: number; ap?: number };
          greeks?: { delta?: number; gamma?: number; theta?: number; vega?: number };
          impliedVolatility?: number;
        }
      >;
    }>(
      this.dataUrl,
      `/v1beta1/options/snapshots/${encodeURIComponent(symbol)}?expiration_date_gte=${minExp}&expiration_date_lte=${maxExp}${strikeParams}&limit=1000&feed=indicative`
    );

    const todayIso = now.toISOString().slice(0, 10);
    const allContracts: OptionContract[] = [];

    for (const [occ, snap] of Object.entries(resp.snapshots ?? {})) {
      const match = /^([A-Z]+)(\d{6})([CP])(\d{8})$/.exec(occ);
      if (!match) continue;
      const yymmdd = match[2]!;
      const exp = `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;
      const kind = match[3] === "C" ? "call" : "put";
      const strike = Number(match[4]) / 1000;
      const bid = Number(snap.latestQuote?.bp ?? 0);
      const ask = Number(snap.latestQuote?.ap ?? 0);
      if (ask <= 0) continue;

      allContracts.push({
        symbol: occ,
        underlying: symbol,
        expiration: exp,
        dte: daysBetweenIso(todayIso, exp),
        strike,
        kind,
        bid,
        ask,
        mid: roundCents((bid + ask) / 2),
        iv: Number(snap.impliedVolatility ?? 0),
        delta: Number(snap.greeks?.delta ?? 0),
        gamma: Number(snap.greeks?.gamma ?? 0),
        theta: Number(snap.greeks?.theta ?? 0),
        vega: Number(snap.greeks?.vega ?? 0),
        open_interest: 1000,
      });
    }

    if (allContracts.length === 0) return [];

    // Select the single expiration closest to target DTE with the most liquid strikes
    const targetDte = (minDte + maxDte) / 2;
    const byExp = new Map<string, OptionContract[]>();
    for (const c of allContracts) {
      const list = byExp.get(c.expiration) ?? [];
      list.push(c);
      byExp.set(c.expiration, list);
    }

    const bestExp = Array.from(byExp.entries())
      .filter(([, list]) => list.length >= 4)
      .sort((a, b) => {
        const dteA = a[1][0]?.dte ?? 999;
        const dteB = b[1][0]?.dte ?? 999;
        return Math.abs(dteA - targetDte) - Math.abs(dteB - targetDte);
      })[0];

    const selected = bestExp ? bestExp[1] : allContracts;
    this.chainCache.set(cacheKey, selected);
    return selected;
  }

  async getOpenOptionSymbols(): Promise<Set<string> | null> {
    try {
      const positions = await this.request<Array<{ symbol?: string; asset_class?: string }>>(
        this.tradingUrl,
        "/v2/positions"
      );
      const set = new Set<string>();
      for (const p of positions) {
        if (p.symbol && (p.asset_class === "us_option" || /^[A-Z]+\d{6}[CP]\d{8}$/.test(p.symbol))) {
          set.add(p.symbol);
        }
      }
      return set;
    } catch {
      return null;
    }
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

    const dte = daysBetweenIso(new Date().toISOString().slice(0, 10), spread.expiration);
    if (legSymbols.length === 0) {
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

    const resp = await this.request<{
      snapshots?: Record<
        string,
        {
          latestQuote?: { bp?: number; ap?: number };
          greeks?: { delta?: number; gamma?: number; theta?: number; vega?: number };
        }
      >;
    }>(
      this.dataUrl,
      `/v1beta1/options/snapshots?symbols=${encodeURIComponent(legSymbols.join(","))}&feed=indicative`
    );

    const snaps = resp.snapshots ?? {};
    let missingQuote = false;

    const leg = (sym: string | null) => {
      if (!sym) return { mid: 0, delta: 0, gamma: 0, theta: 0, vega: 0 };
      const s = snaps[sym];
      const bp = Number(s?.latestQuote?.bp ?? 0);
      const ap = Number(s?.latestQuote?.ap ?? 0);
      if (!s || ap <= 0) {
        missingQuote = true;
        return { mid: 0, delta: 0, gamma: 0, theta: 0, vega: 0 };
      }
      return {
        mid: (bp + ap) / 2,
        delta: Number(s.greeks?.delta ?? 0),
        gamma: Number(s.greeks?.gamma ?? 0),
        theta: Number(s.greeks?.theta ?? 0),
        vega: Number(s.greeks?.vega ?? 0),
      };
    };

    const sp = leg(spread.short_put_symbol);
    const lp = leg(spread.long_put_symbol);
    const sc = leg(spread.short_call_symbol);
    const lc = leg(spread.long_call_symbol);

    // Guard against phantom $0.01 marks when indicative quotes temporarily drop out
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

    const mult = 100 * spread.quantity;
    return {
      current_mark: roundCents(
        Math.max(0.01, Math.min(spread.width, sp.mid - lp.mid + (sc.mid - lc.mid)))
      ),
      dte,
      net_delta: Number(((-sp.delta + lp.delta - sc.delta + lc.delta) * mult).toFixed(2)),
      net_gamma: Number(((-sp.gamma + lp.gamma - sc.gamma + lc.gamma) * mult).toFixed(3)),
      net_theta: Number(((-sp.theta + lp.theta - sc.theta + lc.theta) * mult).toFixed(2)),
      net_vega: Number(((-sp.vega + lp.vega - sc.vega + lc.vega) * mult).toFixed(2)),
      stale: false,
    };
  }

  private extractFillPrice(resp: {
    filled_avg_price?: string | number | null;
    legs?: Array<{ side?: string; filled_avg_price?: string | number | null }>;
  }): number | undefined {
    const parent = Number(resp.filled_avg_price);
    if (Number.isFinite(parent) && Math.abs(parent) > 0) {
      return roundCents(Math.abs(parent));
    }
    if (Array.isArray(resp.legs) && resp.legs.length > 0) {
      let net = 0;
      let allValid = true;
      for (const l of resp.legs) {
        const p = Number(l.filled_avg_price);
        if (!Number.isFinite(p) || p <= 0) {
          allValid = false;
          break;
        }
        net += l.side === "sell" ? p : -p;
      }
      if (allValid && Math.abs(net) > 0) {
        return roundCents(Math.abs(net));
      }
    }
    return undefined;
  }

  async placeSpreadOrder(params: {
    underlying: string;
    legs: OrderLegInput[];
    orderType: "credit" | "debit";
    limitPrice: number;
    naturalPrice: number;
  }): Promise<BrokerOrderResult> {
    // Alpaca mleg uses negative limit_price for net credit, positive for net debit
    const signedLimit =
      params.orderType === "credit"
        ? -Math.abs(roundCents(params.limitPrice))
        : Math.abs(roundCents(params.limitPrice));

    const qty = params.legs[0]?.quantity ?? 1;
    const body = {
      order_class: "mleg",
      qty: String(qty),
      type: "limit",
      time_in_force: "day",
      limit_price: signedLimit.toFixed(2),
      legs: params.legs.map((l) => ({
        symbol: l.symbol,
        ratio_qty: "1",
        side: l.side.startsWith("sell") ? "sell" : "buy",
        position_intent: l.side,
      })),
    };

    const resp = await this.request<{
      id: string;
      status: string;
      filled_avg_price?: string | null;
      legs?: Array<{ side?: string; filled_avg_price?: string | null }>;
    }>(this.tradingUrl, "/v2/orders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const filled = resp.status === "filled";
    return {
      broker_order_id: resp.id,
      status: filled ? "filled" : "working",
      fill_price: filled ? this.extractFillPrice(resp) ?? roundCents(params.limitPrice) : undefined,
    };
  }

  async getOrderStatus(
    brokerOrderId: string,
    _currentLimitPrice: number,
    _naturalPrice: number,
    _side: "open" | "close"
  ): Promise<BrokerOrderResult> {
    const resp = await this.request<{
      id: string;
      status: string;
      filled_avg_price?: string | null;
      legs?: Array<{ side?: string; filled_avg_price?: string | null }>;
    }>(this.tradingUrl, `/v2/orders/${brokerOrderId}`);
    const st = resp.status.toLowerCase();
    const mapped: BrokerOrderResult["status"] =
      st === "filled"
        ? "filled"
        : st === "canceled" || st === "expired" || st === "replaced"
        ? "cancelled"
        : st === "rejected"
        ? "rejected"
        : "working";
    return {
      broker_order_id: brokerOrderId,
      status: mapped,
      fill_price: mapped === "filled" ? this.extractFillPrice(resp) : undefined,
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
    const signedLimit =
      params.orderType === "credit"
        ? -Math.abs(roundCents(params.newLimitPrice))
        : Math.abs(roundCents(params.newLimitPrice));

    try {
      // Atomic limit-price replace avoids cancel+recreate race conditions and double-fills
      const resp = await this.request<{
        id: string;
        status: string;
        filled_avg_price?: string | null;
        legs?: Array<{ side?: string; filled_avg_price?: string | null }>;
      }>(this.tradingUrl, `/v2/orders/${params.brokerOrderId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limit_price: signedLimit.toFixed(2) }),
      });

      const filled = resp.status === "filled";
      return {
        broker_order_id: resp.id,
        status: filled ? "filled" : "working",
        fill_price: filled
          ? this.extractFillPrice(resp) ?? roundCents(params.newLimitPrice)
          : undefined,
      };
    } catch {
      // If PATCH fails (e.g. order already filled right before replace), return current broker status
      return this.getOrderStatus(
        params.brokerOrderId,
        params.newLimitPrice,
        params.naturalPrice,
        params.orderType === "credit" ? "open" : "close"
      );
    }
  }

  async cancelOrder(brokerOrderId: string): Promise<void> {
    try {
      await this.request(this.tradingUrl, `/v2/orders/${brokerOrderId}`, {
        method: "DELETE",
      });
    } catch {
      // Order may already be cancelled or filled
    }
  }
}
