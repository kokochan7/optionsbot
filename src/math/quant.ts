/**
 * Pure TypeScript quantitative finance module (<1ms CPU for Cloudflare Workers Free Tier).
 * Ports core options, volatility, sizing, and microstructure math from quant-trading-math:
 * - Black-Scholes pricing & analytical Greeks
 * - Implied volatility root-finder (Brent/bisection)
 * - Gamma P&L & 1-day break-even move
 * - Realized volatility & Volatility Risk Premium (VRP) edge
 * - Fractional Kelly sizing for defined-risk credit spreads
 * - Mid-price, spread bps, and stateless limit-order price walker
 */

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

/** Standard normal PDF phi(x). */
export function normPdf(x: number): number {
  return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
}

/**
 * Standard normal CDF N(x) via Abramowitz & Stegun 7.1.26 erf approximation
 * (max error < 1.5e-7).
 */
export function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t) *
      Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

export interface Greeks {
  price: number;
  delta: number;
  gamma: number;
  theta: number; // per calendar day (annual / 365)
  vega: number; // per 1 vol point (0.01 change in sigma)
}

/** Black-Scholes d1 and d2. */
export function d1d2(
  S: number,
  K: number,
  r: number,
  sigma: number,
  T: number
): [number, number] {
  if (S <= 0 || K <= 0 || sigma <= 0 || T <= 0) {
    throw new Error("S, K, sigma, and T must be positive");
  }
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  return [d1, d2];
}

/** European Black-Scholes price and per-day / per-vol-point Greeks. */
export function blackScholes(
  S: number,
  K: number,
  r: number,
  sigma: number,
  T: number,
  kind: "call" | "put"
): Greeks {
  if (T <= 0) {
    const intrinsic = kind === "call" ? Math.max(S - K, 0) : Math.max(K - S, 0);
    const delta =
      kind === "call" ? (S > K ? 1 : 0) : S < K ? -1 : 0;
    return { price: intrinsic, delta, gamma: 0, theta: 0, vega: 0 };
  }

  const [d1, d2] = d1d2(S, K, r, sigma, T);
  const sqrtT = Math.sqrt(T);
  const disc = Math.exp(-r * T);
  const pdf = normPdf(d1);

  const price =
    kind === "call"
      ? S * normCdf(d1) - K * disc * normCdf(d2)
      : K * disc * normCdf(-d2) - S * normCdf(-d1);

  const delta = kind === "call" ? normCdf(d1) : normCdf(d1) - 1;
  const gamma = pdf / (S * sigma * sqrtT);
  const vegaAnnual = S * pdf * sqrtT;

  const decay = -(S * pdf * sigma) / (2 * sqrtT);
  const thetaAnnual =
    kind === "call"
      ? decay - r * K * disc * normCdf(d2)
      : decay + r * K * disc * normCdf(-d2);

  return {
    price,
    delta,
    gamma,
    theta: thetaAnnual / 365,
    vega: vegaAnnual / 100,
  };
}

/** Implied volatility via safeguarded bisection (fast, guaranteed convergence in <45 iters). */
export function impliedVolatility(
  marketPrice: number,
  S: number,
  K: number,
  r: number,
  T: number,
  kind: "call" | "put"
): number {
  const disc = K * Math.exp(-r * T);
  const lower = kind === "call" ? Math.max(S - disc, 0) : Math.max(disc - S, 0);
  const upper = kind === "call" ? S : disc;
  if (!(marketPrice > lower && marketPrice < upper)) {
    throw new Error("Market price outside no-arbitrage bounds");
  }

  let lo = 1e-4;
  let hi = 5.0;
  for (let i = 0; i < 60; i++) {
    const mid = 0.5 * (lo + hi);
    const diff = blackScholes(S, K, r, mid, T, kind).price - marketPrice;
    if (Math.abs(diff) < 1e-7) return mid;
    if (diff > 0) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return 0.5 * (lo + hi);
}

/** Delta-hedged Gamma P&L approximation: 0.5 * Gamma * S^2 * (rv^2 - iv^2) * dt. */
export function gammaPnl(
  gamma: number,
  S: number,
  realizedVol: number,
  impliedVol: number,
  dt: number
): number {
  return 0.5 * gamma * S * S * (realizedVol * realizedVol - impliedVol * impliedVol) * dt;
}

/** One-day break-even move for a delta-hedged option position: S * iv * sqrt(dt). */
export function breakevenMove(impliedVol: number, S: number, dt = 1 / 252): number {
  return S * impliedVol * Math.sqrt(dt);
}

/** Annualized realized volatility from daily closing prices (log returns * sqrt(252)). */
export function realizedVolatility(closes: number[], annualization = 252): number {
  if (closes.length < 3) {
    throw new Error("Need at least 3 prices to compute realized volatility");
  }
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    const prev = closes[i - 1]!;
    const curr = closes[i]!;
    if (prev <= 0 || curr <= 0) throw new Error("Prices must be positive");
    returns.push(Math.log(curr / prev));
  }
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance =
    returns.reduce((acc, r) => acc + (r - mean) * (r - mean), 0) / (returns.length - 1);
  return Math.sqrt(variance * annualization);
}

/** Mid price and quoted spread in basis points. */
export function midPrice(bid: number, ask: number): number {
  return roundCents((bid + ask) / 2);
}

export function spreadBps(bid: number, ask: number): number {
  const m = (bid + ask) / 2;
  if (m <= 0) return Infinity;
  return ((ask - bid) / m) * 1e4;
}

/**
 * Kelly criterion fraction for a binary/credit-spread payoff:
 * Win probability p (approx 1 - |shortDelta| adjusted conservatively),
 * payoff ratio b = credit / maxLossPerShare.
 * Returns raw Kelly fraction clamped to [0, 1].
 */
export function creditSpreadKelly(
  winProb: number,
  creditPerShare: number,
  widthPerShare: number
): number {
  const maxLossPerShare = widthPerShare - creditPerShare;
  if (creditPerShare <= 0 || maxLossPerShare <= 0) return 0;
  const b = creditPerShare / maxLossPerShare;
  const q = 1 - winProb;
  const raw = (b * winProb - q) / b;
  return Math.max(0, Math.min(1, raw));
}

/**
 * Safe integer contract count for a defined-risk credit spread.
 * Combines fractional Kelly with a hard max-risk-per-trade % equity cap
 * and remaining buying power budget.
 */
export function sizeCreditSpreadContracts(params: {
  equity: number;
  availableBuyingPower: number;
  creditPerShare: number;
  widthPerShare: number;
  shortDeltaAbs: number;
  kellyFraction: number;
  maxRiskPerTradePct: number;
}): number {
  const {
    equity,
    availableBuyingPower,
    creditPerShare,
    widthPerShare,
    shortDeltaAbs,
    kellyFraction,
    maxRiskPerTradePct,
  } = params;

  const maxLossPerContract = (widthPerShare - creditPerShare) * 100;
  if (maxLossPerContract <= 0 || equity <= 0 || availableBuyingPower < maxLossPerContract) {
    return 0;
  }

  // Conservative win probability estimate: slightly discounted vs naive (1 - |delta|)
  const estimatedWinProb = Math.max(0.05, Math.min(0.95, 1 - shortDeltaAbs * 1.1));
  const fullKelly = creditSpreadKelly(estimatedWinProb, creditPerShare, widthPerShare);
  const kellyBudget = equity * fullKelly * kellyFraction;
  const hardRiskCap = equity * maxRiskPerTradePct;

  // Use the more conservative of fractional Kelly (when positive) and hard cap,
  // ensuring at least 1 contract if hard cap allows and edge passed VRP filters.
  const riskBudget = Math.min(
    availableBuyingPower,
    hardRiskCap,
    kellyBudget > 0 ? Math.max(kellyBudget, maxLossPerContract) : hardRiskCap
  );

  return Math.max(0, Math.floor(riskBudget / maxLossPerContract));
}

/**
 * Stateless limit-order price walker for Cloudflare Cron ticks.
 * - For opening a credit spread ("open"): starts at initialMid and walks DOWN by step toward naturalPrice (bid-ask worst).
 * - For closing a spread ("close"): starts at initialMid and walks UP by step toward naturalPrice.
 */
export function nextWalkedLimitPrice(params: {
  side: "open" | "close";
  currentLimit: number;
  naturalPrice: number;
  step: number;
}): number {
  const { side, currentLimit, naturalPrice, step } = params;
  if (side === "open") {
    return roundCents(Math.max(naturalPrice, currentLimit - step));
  }
  return roundCents(Math.min(naturalPrice, currentLimit + step));
}

export function roundCents(v: number): number {
  return Math.round(v * 100) / 100;
}

export function daysBetweenIso(fromIso: string, toIso: string): number {
  const a = Date.parse(fromIso);
  const b = Date.parse(toIso);
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

export function addDaysIsoDate(baseDate: Date, days: number): string {
  const d = new Date(baseDate.getTime() + days * 86_400_000);
  return d.toISOString().slice(0, 10);
}
