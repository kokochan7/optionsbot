import { describe, expect, it } from "vitest";
import { checkRequestAuth } from "../src/auth";
import { createBroker } from "../src/brokers/factory";
import { DEFAULT_CONFIG } from "../src/db/repository";
import { blackScholes, roundCents } from "../src/math/quant";
import { selectCandidateSpread } from "../src/strategy/vrp";
import type { BotConfig, Env, OptionContract } from "../src/types";

function buildMockChain(spot = 500, iv = 0.22, dte = 38): OptionContract[] {
  const T = dte / 365;
  const contracts: OptionContract[] = [];
  for (let strike = 440; strike <= 560; strike += 5) {
    for (const kind of ["put", "call"] as const) {
      const g = blackScholes(spot, strike, 0.045, iv, T, kind);
      const bid = roundCents(Math.max(0.05, g.price - 0.04));
      const ask = roundCents(bid + 0.08);
      contracts.push({
        symbol: `SPY270115${kind === "call" ? "C" : "P"}${String(strike * 1000).padStart(8, "0")}`,
        underlying: "SPY",
        expiration: "2027-01-15",
        dte,
        strike,
        kind,
        bid,
        ask,
        mid: roundCents((bid + ask) / 2),
        iv,
        delta: g.delta,
        gamma: g.gamma,
        theta: g.theta,
        vega: g.vega,
        open_interest: 3000,
      });
    }
  }
  return contracts;
}

describe("VRP spread selection & safety locks", () => {
  const baseConfig: BotConfig = {
    ...DEFAULT_CONFIG,
    min_credit_pct_width: 0.1,
    updated_at: new Date().toISOString(),
  };

  it("selects a valid ~20-delta Put Credit Spread with $5 width", () => {
    const chain = buildMockChain(500, 0.24, 38);
    const { candidate } = selectCandidateSpread(chain, baseConfig);
    expect(candidate).not.toBeNull();
    expect(candidate!.width).toBe(5);
    expect(candidate!.shortPut.strike - candidate!.longPut.strike).toBe(5);
    expect(Math.abs(candidate!.shortPut.delta)).toBeGreaterThan(0.12);
    expect(Math.abs(candidate!.shortPut.delta)).toBeLessThan(0.28);
    expect(candidate!.shortCall).toBeNull();
    expect(candidate!.midCredit).toBeGreaterThan(0.5);
  });

  it("selects a balanced Iron Condor when strategy_type is iron_condor", () => {
    const chain = buildMockChain(500, 0.24, 38);
    const { candidate } = selectCandidateSpread(chain, {
      ...baseConfig,
      strategy_type: "iron_condor",
    });
    expect(candidate).not.toBeNull();
    expect(candidate!.shortCall).not.toBeNull();
    expect(candidate!.longCall).not.toBeNull();
    expect(candidate!.longCall!.strike - candidate!.shortCall!.strike).toBe(5);
    expect(candidate!.shortCall!.strike).toBeGreaterThan(candidate!.shortPut.strike);
  });

  it("rejects illiquid option chains with wide leg bid-ask spreads", () => {
    const chain = buildMockChain(500, 0.24, 38).map((c) => ({
      ...c,
      ask: roundCents(c.bid + 0.9),
      mid: roundCents(c.bid + 0.45),
    }));
    const { candidate, reason } = selectCandidateSpread(chain, {
      ...baseConfig,
      max_leg_spread_dollars: 0.35,
    });
    expect(candidate).toBeNull();
    expect(reason).toContain("bid-ask spread");
  });

  it("refuses live broker mode unless ALLOW_LIVE_TRADING is explicitly true", () => {
    const env = {
      DB: {} as D1Database,
      BROKER_MODE: "tradier_live",
      ALLOW_LIVE_TRADING: "false",
      TRADIER_API_TOKEN: "tok",
      TRADIER_ACCOUNT_ID: "acc",
    } as Env;

    expect(() => createBroker(env)).toThrow(/Safety lock/);
  });

  it("enforces Cloudflare Access or Bearer token when REQUIRE_AUTH=true", () => {
    const env = {
      DB: {} as D1Database,
      REQUIRE_AUTH: "true",
      DASHBOARD_ADMIN_TOKEN: "super-secret-token",
    } as Env;

    const anonReq = new Request("https://optionsbot.kennykao.workers.dev/api/state");
    expect(checkRequestAuth(anonReq, env).authorized).toBe(false);

    const tokenReq = new Request("https://optionsbot.kennykao.workers.dev/api/state", {
      headers: { Authorization: "Bearer super-secret-token" },
    });
    expect(checkRequestAuth(tokenReq, env).authorized).toBe(true);

    const cfReq = new Request("https://optionsbot.kennykao.workers.dev/api/state", {
      headers: {
        "Cf-Access-Authenticated-User-Email": "kenny@example.com",
        "Cf-Access-Jwt-Assertion": "valid-edge-jwt",
      },
    });
    const cfRes = checkRequestAuth(cfReq, env);
    expect(cfRes.authorized).toBe(true);
    expect(cfRes.cfAccessEnabled).toBe(true);
  });
});
