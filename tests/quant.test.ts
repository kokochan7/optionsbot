import { describe, expect, it } from "vitest";
import {
  blackScholes,
  breakevenMove,
  creditSpreadKelly,
  gammaPnl,
  impliedVolatility,
  nextWalkedLimitPrice,
  realizedVolatility,
  sizeCreditSpreadContracts,
} from "../src/math/quant";

describe("quant math module (cross-checked with quant-trading-math benchmarks)", () => {
  it("matches classic Black-Scholes call & put prices and Greeks (S=K=100, r=5%, sigma=20%, T=1)", () => {
    const call = blackScholes(100, 100, 0.05, 0.2, 1, "call");
    const put = blackScholes(100, 100, 0.05, 0.2, 1, "put");

    expect(call.price).toBeCloseTo(10.4506, 3);
    expect(put.price).toBeCloseTo(5.5735, 3);
    expect(call.delta).toBeCloseTo(0.6368, 3);
    expect(put.delta).toBeCloseTo(-0.3632, 3);
    expect(call.gamma).toBeCloseTo(0.0188, 4);
    expect(call.vega).toBeCloseTo(0.3752, 3); // per 1 vol point
    expect(call.theta * 365).toBeCloseTo(-6.414, 2); // annualized theta
  });

  it("recovers implied volatility accurately via bisection", () => {
    const iv = impliedVolatility(10.4506, 100, 100, 0.05, 1, "call");
    expect(iv).toBeCloseTo(0.2, 3);
  });

  it("computes Gamma P&L and 1-day break-even move", () => {
    expect(gammaPnl(0.0188, 100, 0.3, 0.2, 1 / 252)).toBeCloseTo(0.01865, 4);
    expect(breakevenMove(0.2, 100, 1 / 252)).toBeCloseTo(1.26, 2);
  });

  it("computes annualized realized volatility from daily closes", () => {
    // Alternating +1% / -1% log moves -> ~15.87% annualized vol
    const closes = [100];
    for (let i = 1; i <= 20; i++) {
      const mult = i % 2 === 0 ? Math.exp(0.01) : Math.exp(-0.01);
      closes.push(closes[i - 1]! * mult);
    }
    const rv = realizedVolatility(closes);
    expect(rv).toBeGreaterThan(0.14);
    expect(rv).toBeLessThan(0.18);
  });

  it("sizes defined-risk credit spreads safely under fractional Kelly & hard risk cap", () => {
    const rawKelly = creditSpreadKelly(0.82, 1.0, 5.0); // b=0.25, p=0.82 -> (0.205-0.18)/0.25 = 0.10
    expect(rawKelly).toBeCloseTo(0.1, 3);

    const qty = sizeCreditSpreadContracts({
      equity: 50_000,
      availableBuyingPower: 20_000,
      creditPerShare: 1.0,
      widthPerShare: 5.0, // $400 max loss per contract
      shortDeltaAbs: 0.2,
      kellyFraction: 0.25,
      maxRiskPerTradePct: 0.03, // $1,500 hard cap -> max 3 contracts
    });
    expect(qty).toBeGreaterThanOrEqual(1);
    expect(qty).toBeLessThanOrEqual(3);

    // Zero contracts when buying power is insufficient for 1 spread
    const zeroQty = sizeCreditSpreadContracts({
      equity: 50_000,
      availableBuyingPower: 250,
      creditPerShare: 1.0,
      widthPerShare: 5.0,
      shortDeltaAbs: 0.2,
      kellyFraction: 0.25,
      maxRiskPerTradePct: 0.03,
    });
    expect(zeroQty).toBe(0);
  });

  it("walks limit prices safely toward natural price without crossing bounds", () => {
    expect(
      nextWalkedLimitPrice({ side: "open", currentLimit: 1.15, naturalPrice: 1.12, step: 0.01 })
    ).toBe(1.14);
    expect(
      nextWalkedLimitPrice({ side: "open", currentLimit: 1.12, naturalPrice: 1.12, step: 0.01 })
    ).toBe(1.12);
    expect(
      nextWalkedLimitPrice({ side: "close", currentLimit: 0.52, naturalPrice: 0.55, step: 0.01 })
    ).toBe(0.53);
    expect(
      nextWalkedLimitPrice({ side: "close", currentLimit: 0.55, naturalPrice: 0.55, step: 0.01 })
    ).toBe(0.55);
  });
});
