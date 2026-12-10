import type { BrokerMode, Env } from "../types";
import { AlpacaBroker } from "./alpaca";
import type { BrokerAdapter } from "./interface";
import { SimulatorBroker } from "./simulator";
import { TradierBroker } from "./tradier";

export function resolveBrokerMode(env: Env): BrokerMode {
  const raw = (env.BROKER_MODE ?? "simulator").toLowerCase().trim();
  if (
    raw === "tradier_sandbox" ||
    raw === "alpaca_paper" ||
    raw === "tradier_live" ||
    raw === "alpaca_live"
  ) {
    return raw;
  }
  return "simulator";
}

export function createBroker(env: Env): BrokerAdapter {
  const mode = resolveBrokerMode(env);
  const allowLive = env.ALLOW_LIVE_TRADING === "true";

  if ((mode === "tradier_live" || mode === "alpaca_live") && !allowLive) {
    throw new Error(
      `Safety lock: BROKER_MODE=${mode} requires ALLOW_LIVE_TRADING="true". Refusing to trade live funds.`
    );
  }

  if (mode === "tradier_sandbox" || mode === "tradier_live") {
    if (!env.TRADIER_API_TOKEN || !env.TRADIER_ACCOUNT_ID) {
      throw new Error(
        "Missing TRADIER_API_TOKEN or TRADIER_ACCOUNT_ID Worker secret for Tradier mode."
      );
    }
    return new TradierBroker(
      env.TRADIER_API_TOKEN,
      env.TRADIER_ACCOUNT_ID,
      mode === "tradier_live"
    );
  }

  if (mode === "alpaca_paper" || mode === "alpaca_live") {
    if (!env.ALPACA_API_KEY || !env.ALPACA_API_SECRET) {
      throw new Error(
        "Missing ALPACA_API_KEY or ALPACA_API_SECRET Worker secret for Alpaca mode."
      );
    }
    return new AlpacaBroker(
      env.ALPACA_API_KEY,
      env.ALPACA_API_SECRET,
      mode === "alpaca_live"
    );
  }

  return new SimulatorBroker(env.DB);
}
