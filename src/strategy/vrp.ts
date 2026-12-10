import type { BrokerAdapter } from "../brokers/interface";
import {
  addAuditLog,
  enrichSnapshotsWithHistoricalIvRank,
  getConfig,
  getDayStartEquity,
  getSpreadById,
  listSpreads,
  listWorkingOrders,
  pruneAuditLogs,
  recordEquitySnapshot,
  recordVrpSnapshots,
  upsertSpread,
  upsertWorkingOrder,
} from "../db/repository";
import {
  nextWalkedLimitPrice,
  roundCents,
  sizeCreditSpreadContracts,
} from "../math/quant";
import type {
  BotConfig,
  CycleReport,
  Env,
  OptionContract,
  OrderLegInput,
  SpreadRecord,
  WorkingOrderRecord,
} from "../types";

async function sendAlert(env: Env, title: string, detail: string): Promise<void> {
  if (!env.ALERT_WEBHOOK_URL) return;
  try {
    await fetch(env.ALERT_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: `**[OptionsBot] ${title}**\n${detail}`,
        text: `[OptionsBot] ${title}: ${detail}`,
      }),
    });
  } catch {
    // Non-fatal: never break trading cycle on webhook failure
  }
}

export function buildLegsForSpread(
  spread: SpreadRecord,
  action: "open" | "close"
): OrderLegInput[] {
  const legs: OrderLegInput[] = [];
  const qty = spread.quantity;
  if (action === "open") {
    if (spread.short_put_symbol) {
      legs.push({ symbol: spread.short_put_symbol, side: "sell_to_open", quantity: qty });
    }
    if (spread.long_put_symbol) {
      legs.push({ symbol: spread.long_put_symbol, side: "buy_to_open", quantity: qty });
    }
    if (spread.short_call_symbol) {
      legs.push({ symbol: spread.short_call_symbol, side: "sell_to_open", quantity: qty });
    }
    if (spread.long_call_symbol) {
      legs.push({ symbol: spread.long_call_symbol, side: "buy_to_open", quantity: qty });
    }
  } else {
    if (spread.short_put_symbol) {
      legs.push({ symbol: spread.short_put_symbol, side: "buy_to_close", quantity: qty });
    }
    if (spread.long_put_symbol) {
      legs.push({ symbol: spread.long_put_symbol, side: "sell_to_close", quantity: qty });
    }
    if (spread.short_call_symbol) {
      legs.push({ symbol: spread.short_call_symbol, side: "buy_to_close", quantity: qty });
    }
    if (spread.long_call_symbol) {
      legs.push({ symbol: spread.long_call_symbol, side: "sell_to_close", quantity: qty });
    }
  }
  return legs;
}

interface CandidateSpread {
  shortPut: OptionContract;
  longPut: OptionContract;
  shortCall: OptionContract | null;
  longCall: OptionContract | null;
  width: number;
  midCredit: number;
  naturalCredit: number;
  shortDeltaAbs: number;
  maxLegSpread: number;
}

/**
 * Selects a defined-risk Put Credit Spread or Iron Condor from an option chain.
 */
export function selectCandidateSpread(
  chain: OptionContract[],
  config: BotConfig
): { candidate: CandidateSpread | null; reason: string } {
  if (chain.length === 0) {
    return { candidate: null, reason: "Empty option chain in target DTE window" };
  }

  const puts = chain.filter((c) => c.kind === "put" && c.bid > 0 && c.ask > c.bid);
  if (puts.length < 2) {
    return { candidate: null, reason: "Insufficient liquid put strikes" };
  }

  const minPutStrike = Math.min(...puts.map((p) => p.strike));
  const eligibleShortPuts = puts.filter((p) => p.strike > minPutStrike);
  if (eligibleShortPuts.length === 0) {
    return { candidate: null, reason: "No protective long put strike available" };
  }

  // Pick short put closest to -target_delta (leaving room for a lower protective strike)
  const sortedPuts = [...eligibleShortPuts].sort(
    (a, b) =>
      Math.abs(Math.abs(a.delta) - config.target_delta) -
      Math.abs(Math.abs(b.delta) - config.target_delta)
  );
  const shortPut = sortedPuts[0]!;
  const targetLongPutStrike = shortPut.strike - config.spread_width;
  const longPuts = puts
    .filter((p) => p.expiration === shortPut.expiration && p.strike < shortPut.strike)
    .sort(
      (a, b) =>
        Math.abs(a.strike - targetLongPutStrike) - Math.abs(b.strike - targetLongPutStrike)
    );
  const longPut = longPuts[0];
  if (!longPut) {
    return { candidate: null, reason: "No protective long put strike available" };
  }

  const putWidth = roundCents(shortPut.strike - longPut.strike);
  if (putWidth <= 0) {
    return { candidate: null, reason: "Invalid put spread width" };
  }

  let shortCall: OptionContract | null = null;
  let longCall: OptionContract | null = null;

  if (config.strategy_type === "iron_condor") {
    const calls = chain.filter(
      (c) =>
        c.kind === "call" &&
        c.expiration === shortPut.expiration &&
        c.bid > 0 &&
        c.ask > c.bid &&
        c.strike > shortPut.strike
    );
    if (calls.length < 2) {
      return { candidate: null, reason: "Insufficient liquid call strikes for Iron Condor" };
    }
    const maxCallStrike = Math.max(...calls.map((c) => c.strike));
    const eligibleShortCalls = calls.filter((c) => c.strike < maxCallStrike);
    if (eligibleShortCalls.length === 0) {
      return { candidate: null, reason: "No protective long call strike available" };
    }
    const sortedCalls = [...eligibleShortCalls].sort(
      (a, b) =>
        Math.abs(Math.abs(a.delta) - config.target_delta) -
        Math.abs(Math.abs(b.delta) - config.target_delta)
    );
    shortCall = sortedCalls[0]!;
    const targetLongCallStrike = shortCall.strike + putWidth;
    const longCalls = calls
      .filter((c) => c.strike > shortCall!.strike)
      .sort(
        (a, b) =>
          Math.abs(a.strike - targetLongCallStrike) - Math.abs(b.strike - targetLongCallStrike)
      );
    longCall = longCalls[0] ?? null;
    if (!longCall) {
      return { candidate: null, reason: "No protective long call strike available" };
    }
  }

  const legs = [shortPut, longPut, shortCall, longCall].filter(
    (x): x is OptionContract => x !== null
  );
  const maxLegSpread = Math.max(...legs.map((l) => roundCents(l.ask - l.bid)));
  if (maxLegSpread > config.max_leg_spread_dollars) {
    return {
      candidate: null,
      reason: `Leg bid-ask spread $${maxLegSpread.toFixed(2)} > $${config.max_leg_spread_dollars.toFixed(2)} cap`,
    };
  }

  const putMidCredit = shortPut.mid - longPut.mid;
  const putNatCredit = shortPut.bid - longPut.ask;
  const callMidCredit = shortCall && longCall ? shortCall.mid - longCall.mid : 0;
  const callNatCredit = shortCall && longCall ? shortCall.bid - longCall.ask : 0;

  const midCredit = roundCents(putMidCredit + callMidCredit);
  const naturalCredit = roundCents(Math.max(0.05, putNatCredit + callNatCredit));
  const width =
    shortCall && longCall
      ? Math.max(putWidth, roundCents(longCall.strike - shortCall.strike))
      : putWidth;

  if (midCredit < width * config.min_credit_pct_width) {
    return {
      candidate: null,
      reason: `Credit $${midCredit.toFixed(2)} < ${(config.min_credit_pct_width * 100).toFixed(0)}% of $${width} width`,
    };
  }

  return {
    candidate: {
      shortPut,
      longPut,
      shortCall,
      longCall,
      width,
      midCredit,
      naturalCredit,
      shortDeltaAbs: Math.abs(shortPut.delta) + (shortCall ? Math.abs(shortCall.delta) : 0),
      maxLegSpread,
    },
    reason: "Selected candidate spread",
  };
}

/**
 * Initiates a closing limit order for a single open spread (used by both auto-exit and manual UI close).
 */
export async function closeSpreadOrder(
  env: Env,
  broker: BrokerAdapter,
  spread: SpreadRecord,
  reason: string
): Promise<{ closedImmediately: boolean; order: WorkingOrderRecord }> {
  const mark = await broker.markSpread(spread);
  const legs = buildLegsForSpread(spread, "close");
  const limitPrice = roundCents(Math.max(0.01, mark.current_mark));
  const naturalPrice = roundCents(Math.min(spread.width, limitPrice + 0.08));

  const res = await broker.placeSpreadOrder({
    underlying: spread.underlying,
    legs,
    orderType: "debit",
    limitPrice,
    naturalPrice,
  });

  const now = new Date().toISOString();
  const order: WorkingOrderRecord = {
    id: `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    spread_id: spread.id,
    broker_order_id: res.broker_order_id,
    side: "close",
    limit_price: limitPrice,
    initial_mid: limitPrice,
    natural_price: naturalPrice,
    walk_attempts: 0,
    status: res.status,
    created_at: now,
    updated_at: now,
  };
  await upsertWorkingOrder(env.DB, order);

  if (res.status === "filled") {
    const fillDebit = res.fill_price ?? limitPrice;
    const realized = roundCents((spread.entry_credit - fillDebit) * 100 * spread.quantity);
    await upsertSpread(env.DB, {
      ...spread,
      current_mark: fillDebit,
      realized_pnl: realized,
      unrealized_pnl: 0,
      net_delta: 0,
      net_gamma: 0,
      net_theta: 0,
      net_vega: 0,
      status: "closed",
      close_reason: reason,
      closed_at: now,
      updated_at: now,
    });
    if (broker.onSpreadClosed) {
      await broker.onSpreadClosed(realized);
    }
    await addAuditLog(
      env.DB,
      "TRADE",
      "EXIT",
      `Closed ${spread.underlying} spread (${reason}) @ $${fillDebit.toFixed(2)} debit | P&L ${realized >= 0 ? "+" : ""}$${realized.toFixed(2)}`,
      { spread_id: spread.id, realized_pnl: realized, reason }
    );
    await sendAlert(
      env,
      `Closed ${spread.underlying}`,
      `${reason} @ $${fillDebit.toFixed(2)} | P&L: $${realized.toFixed(2)}`
    );
    return { closedImmediately: true, order };
  }

  await upsertSpread(env.DB, {
    ...spread,
    current_mark: mark.current_mark,
    status: "pending_close",
    close_reason: reason,
    updated_at: now,
  });
  await addAuditLog(
    env.DB,
    "TRADE",
    "ORDER",
    `Working close limit for ${spread.underlying} (${reason}) @ $${limitPrice.toFixed(2)} debit`,
    { spread_id: spread.id, order_id: order.id }
  );
  return { closedImmediately: false, order };
}

/**
 * Executes one complete stateless Cloudflare Cron VRP cycle:
 * 1. Walk/check any working orders
 * 2. Mark all open spreads & evaluate exits (take-profit, stop-loss, DTE pin-risk guard)
 * 3. Enforce Kill Switch & daily drawdown risk cap
 * 4. Scan eligible underlyings for new VRP entries
 * 5. Persist equity & portfolio-Greeks snapshot to D1
 */
export async function runVrpCycle(
  env: Env,
  broker: BrokerAdapter,
  options?: { advanceSimDays?: number; triggerSource?: "cron" | "manual" }
): Promise<CycleReport> {
  const ts = new Date().toISOString();
  const config = await getConfig(env.DB);
  const skippedReasons: string[] = [];

  if (options?.advanceSimDays && options.advanceSimDays > 0 && broker.advanceSimulation) {
    await broker.advanceSimulation(options.advanceSimDays);
  }

  const clock = await broker.getMarketClock();
  let ordersWalked = 0;
  let ordersFilled = 0;
  let positionsClosed = 0;
  let positionsOpened = 0;

  if (!clock.is_open) {
    const spreads = await listSpreads(env.DB, broker.mode, 100);
    const account = await broker.getAccount(spreads);
    skippedReasons.push(`Market is ${clock.state}`);
    return {
      ts,
      broker_mode: broker.mode,
      bot_enabled: config.bot_enabled,
      market_open: false,
      orders_walked: 0,
      orders_filled: 0,
      positions_closed: 0,
      positions_opened: 0,
      skipped_reasons: skippedReasons,
      account,
    };
  }

  // STEP 1: Process active working orders in parallel (stateless limit-order walker)
  const workingOrders = await listWorkingOrders(env.DB, true);
  const orderContexts = (
    await Promise.all(
      workingOrders.map(async (ord) => {
        const spread = await getSpreadById(env.DB, ord.spread_id);
        if (!spread || spread.broker_mode !== broker.mode) return null;
        const status = await broker.getOrderStatus(
          ord.broker_order_id,
          ord.limit_price,
          ord.natural_price,
          ord.side
        );
        return { ord, spread, status };
      })
    )
  ).filter((x): x is NonNullable<typeof x> => x !== null);

  for (const { ord, spread, status } of orderContexts) {
    const now = new Date().toISOString();

    if (status.status === "filled") {
      ordersFilled++;
      const fillPrice =
        status.fill_price && status.fill_price > 0 ? status.fill_price : ord.limit_price;
      await upsertWorkingOrder(env.DB, { ...ord, status: "filled", updated_at: now });

      if (ord.side === "open") {
        const mark = await broker.markSpread(spread);
        const maxLoss = roundCents((spread.width - fillPrice) * 100 * spread.quantity);
        await upsertSpread(env.DB, {
          ...spread,
          entry_credit: fillPrice,
          current_mark: mark.current_mark,
          max_loss: maxLoss,
          unrealized_pnl: roundCents((fillPrice - mark.current_mark) * 100 * spread.quantity),
          net_delta: mark.net_delta,
          net_gamma: mark.net_gamma,
          net_theta: mark.net_theta,
          net_vega: mark.net_vega,
          status: "open",
          updated_at: now,
        });
        await addAuditLog(
          env.DB,
          "TRADE",
          "FILL",
          `Filled open ${spread.underlying} spread x${spread.quantity} @ $${fillPrice.toFixed(2)} credit`,
          { spread_id: spread.id, fill_price: fillPrice }
        );
      } else {
        const realized = roundCents((spread.entry_credit - fillPrice) * 100 * spread.quantity);
        await upsertSpread(env.DB, {
          ...spread,
          current_mark: fillPrice,
          realized_pnl: realized,
          unrealized_pnl: 0,
          net_delta: 0,
          net_gamma: 0,
          net_theta: 0,
          net_vega: 0,
          status: "closed",
          closed_at: now,
          updated_at: now,
        });
        if (broker.onSpreadClosed) await broker.onSpreadClosed(realized);
        positionsClosed++;
        await addAuditLog(
          env.DB,
          "TRADE",
          "FILL",
          `Filled close ${spread.underlying} spread @ $${fillPrice.toFixed(2)} debit | P&L ${realized >= 0 ? "+" : ""}$${realized.toFixed(2)}`,
          { spread_id: spread.id, realized_pnl: realized }
        );
      }
      continue;
    }

    if (status.status === "cancelled" || status.status === "rejected") {
      await upsertWorkingOrder(env.DB, { ...ord, status: status.status, updated_at: now });
      if (ord.side === "open") {
        await upsertSpread(env.DB, { ...spread, status: "cancelled", updated_at: now });
      } else {
        await upsertSpread(env.DB, { ...spread, status: "open", updated_at: now });
      }
      continue;
    }

    // Still working: walk limit price by 1 step toward natural price, or cancel if exceeded attempts
    if (ord.walk_attempts >= config.max_walk_attempts) {
      await broker.cancelOrder(ord.broker_order_id);
      await upsertWorkingOrder(env.DB, { ...ord, status: "cancelled", updated_at: now });
      if (ord.side === "open") {
        await upsertSpread(env.DB, { ...spread, status: "cancelled", updated_at: now });
        await addAuditLog(
          env.DB,
          "WARN",
          "WALKER",
          `Cancelled unfilled ${spread.underlying} entry after ${ord.walk_attempts} price walks`,
          { spread_id: spread.id, last_limit: ord.limit_price }
        );
      } else {
        await upsertSpread(env.DB, { ...spread, status: "open", updated_at: now });
        await addAuditLog(
          env.DB,
          "WARN",
          "WALKER",
          `Reset unfilled ${spread.underlying} close order after ${ord.walk_attempts} walks (will retry next cycle)`,
          { spread_id: spread.id }
        );
      }
      continue;
    }

    const nextPrice = nextWalkedLimitPrice({
      side: ord.side,
      currentLimit: ord.limit_price,
      naturalPrice: ord.natural_price,
      step: config.order_walk_step,
    });
    const replaced = await broker.replaceSpreadOrder({
      brokerOrderId: ord.broker_order_id,
      underlying: spread.underlying,
      legs: buildLegsForSpread(spread, ord.side),
      orderType: ord.side === "open" ? "credit" : "debit",
      newLimitPrice: nextPrice,
      naturalPrice: ord.natural_price,
    });
    ordersWalked++;

    await upsertWorkingOrder(env.DB, {
      ...ord,
      broker_order_id: replaced.broker_order_id,
      limit_price: nextPrice,
      walk_attempts: ord.walk_attempts + 1,
      status: replaced.status,
      updated_at: now,
    });
    await addAuditLog(
      env.DB,
      "INFO",
      "WALKER",
      `Walked ${ord.side} limit for ${spread.underlying}: $${ord.limit_price.toFixed(2)} -> $${nextPrice.toFixed(2)} (attempt ${ord.walk_attempts + 1})`,
      { spread_id: spread.id, status: replaced.status }
    );

    if (replaced.status === "filled") {
      ordersFilled++;
      const fillPrice =
        replaced.fill_price && replaced.fill_price > 0 ? replaced.fill_price : nextPrice;
      if (ord.side === "open") {
        const mark = await broker.markSpread(spread);
        await upsertSpread(env.DB, {
          ...spread,
          entry_credit: fillPrice,
          current_mark: mark.current_mark,
          max_loss: roundCents((spread.width - fillPrice) * 100 * spread.quantity),
          unrealized_pnl: roundCents((fillPrice - mark.current_mark) * 100 * spread.quantity),
          net_delta: mark.net_delta,
          net_gamma: mark.net_gamma,
          net_theta: mark.net_theta,
          net_vega: mark.net_vega,
          status: "open",
          updated_at: now,
        });
      } else {
        const realized = roundCents((spread.entry_credit - fillPrice) * 100 * spread.quantity);
        await upsertSpread(env.DB, {
          ...spread,
          current_mark: fillPrice,
          realized_pnl: realized,
          unrealized_pnl: 0,
          net_delta: 0,
          net_gamma: 0,
          net_theta: 0,
          net_vega: 0,
          status: "closed",
          closed_at: now,
          updated_at: now,
        });
        if (broker.onSpreadClosed) await broker.onSpreadClosed(realized);
        positionsClosed++;
      }
    }
  }

  // STEP 2: Reconcile broker positions, mark all open spreads in parallel & evaluate exits
  let allSpreads = await listSpreads(env.DB, broker.mode, 100);
  const openSpreads = allSpreads.filter((s) => s.status === "open");
  const brokerOpenSymbols =
    openSpreads.length > 0 && broker.getOpenOptionSymbols
      ? await broker.getOpenOptionSymbols()
      : null;

  const activeForMark: SpreadRecord[] = [];
  for (const spread of openSpreads) {
    if (brokerOpenSymbols) {
      const legs = [
        spread.short_put_symbol,
        spread.long_put_symbol,
        spread.short_call_symbol,
        spread.long_call_symbol,
      ].filter((s): s is string => Boolean(s));
      const anyLegOpen = legs.some((sym) => brokerOpenSymbols.has(sym));
      if (legs.length > 0 && !anyLegOpen) {
        const now = new Date().toISOString();
        await upsertSpread(env.DB, {
          ...spread,
          unrealized_pnl: 0,
          net_delta: 0,
          net_gamma: 0,
          net_theta: 0,
          net_vega: 0,
          status: "closed",
          close_reason: "Reconciled: closed externally at broker",
          closed_at: now,
          updated_at: now,
        });
        positionsClosed++;
        await addAuditLog(
          env.DB,
          "WARN",
          "RECONCILE",
          `Marked ${spread.underlying} spread ${spread.id} closed (no open legs found at broker)`,
          { spread_id: spread.id }
        );
        continue;
      }
    }
    activeForMark.push(spread);
  }

  const markedSpreads = await Promise.all(
    activeForMark.map(async (spread) => ({
      spread,
      mark: await broker.markSpread(spread),
    }))
  );

  for (const { spread, mark } of markedSpreads) {
    const unrealized = roundCents(
      (spread.entry_credit - mark.current_mark) * 100 * spread.quantity
    );
    const now = new Date().toISOString();
    const updated: SpreadRecord = {
      ...spread,
      current_mark: mark.current_mark,
      unrealized_pnl: unrealized,
      net_delta: mark.net_delta,
      net_gamma: mark.net_gamma,
      net_theta: mark.net_theta,
      net_vega: mark.net_vega,
      updated_at: now,
    };
    await upsertSpread(env.DB, updated);

    const profitPct =
      spread.entry_credit > 0
        ? (spread.entry_credit - mark.current_mark) / spread.entry_credit
        : 0;
    const lossMultiple =
      spread.entry_credit > 0
        ? (mark.current_mark - spread.entry_credit) / spread.entry_credit
        : 0;

    let exitReason: string | null = null;
    if (mark.dte <= 1) {
      exitReason = `Pin-risk emergency close (${mark.dte} DTE)`;
    } else if (mark.stale) {
      // Never trigger price-based take-profit or stop-loss on missing/zero quotes
      skippedReasons.push(`${spread.underlying}: stale option quote, skipped exit check`);
    } else if (profitPct >= config.take_profit_pct) {
      exitReason = `Take profit (${(profitPct * 100).toFixed(0)}% of credit)`;
    } else if (lossMultiple >= config.stop_loss_multiple) {
      exitReason = `Stop loss (${lossMultiple.toFixed(1)}x credit)`;
    } else if (mark.dte <= config.manage_dte) {
      exitReason = `DTE management (${mark.dte} <= ${config.manage_dte} DTE)`;
    }

    if (exitReason) {
      const res = await closeSpreadOrder(env, broker, updated, exitReason);
      if (res.closedImmediately) positionsClosed++;
    }
  }

  // Refresh spread list & account metrics after exits
  allSpreads = await listSpreads(env.DB, broker.mode, 100);
  const account = await broker.getAccount(allSpreads);
  const activeSpreads = allSpreads.filter(
    (s) => s.status === "open" || s.status === "pending_open" || s.status === "pending_close"
  );

  // STEP 3: Kill Switch, Daily Loss Circuit Breaker & Portfolio Risk Gates
  const todayPrefix = ts.slice(0, 10);
  const dayStartEquity = await getDayStartEquity(env.DB, broker.mode, todayPrefix);
  const dailyDrawdownPct =
    dayStartEquity && dayStartEquity > 0
      ? (dayStartEquity - account.equity) / dayStartEquity
      : 0;
  const dailyLossTripped = dailyDrawdownPct >= config.daily_loss_limit_pct;

  const bpUsedPct = account.equity > 0 ? account.buying_power_used / account.equity : 1;
  const maxBpDollars = account.equity * config.max_buying_power_pct;
  const remainingBpBudget = Math.max(
    0,
    Math.min(account.buying_power, maxBpDollars - account.buying_power_used)
  );

  const canOpenNew =
    config.bot_enabled &&
    !dailyLossTripped &&
    activeSpreads.length < config.max_open_spreads &&
    bpUsedPct < config.max_buying_power_pct &&
    remainingBpBudget >= 100;

  if (!config.bot_enabled) {
    skippedReasons.push("Bot is paused via Kill Switch (monitoring exits only)");
  } else if (dailyLossTripped) {
    const msg = `Daily loss limit hit (-${(dailyDrawdownPct * 100).toFixed(2)}% >= ${(config.daily_loss_limit_pct * 100).toFixed(1)}% cap)`;
    skippedReasons.push(msg);
    await addAuditLog(env.DB, "RISK", "DAILY_LOSS", msg, {
      day_start_equity: dayStartEquity,
      current_equity: account.equity,
    });
  } else if (activeSpreads.length >= config.max_open_spreads) {
    skippedReasons.push(
      `At max open spreads (${activeSpreads.length}/${config.max_open_spreads})`
    );
  } else if (bpUsedPct >= config.max_buying_power_pct) {
    skippedReasons.push(
      `Buying power cap reached (${(bpUsedPct * 100).toFixed(1)}% >= ${(config.max_buying_power_pct * 100).toFixed(0)}%)`
    );
  }

  // STEP 4: VRP Snapshot Logging & Entry Scanner
  const rawSnapshots = await broker.getUnderlyingSnapshots(
    config.underlyings,
    config.min_vrp_edge,
    config.min_iv_rank
  );
  const snapshots = await enrichSnapshotsWithHistoricalIvRank(
    env.DB,
    broker.mode,
    rawSnapshots,
    config.min_vrp_edge,
    config.min_iv_rank
  );
  await recordVrpSnapshots(env.DB, broker.mode, ts, snapshots);

  if (canOpenNew) {
    // Prioritize highest VRP edge first
    const eligible = snapshots
      .filter((u) => u.eligible)
      .sort((a, b) => b.vrp_edge - a.vrp_edge);

    const EQUITY_BUCKET = new Set([
      "SPY",
      "QQQ",
      "IWM",
      "DIA",
      "VTI",
      "VOO",
      "XLK",
      "XLF",
      "XLE",
      "SMH",
    ]);

    const openUnderlyings = new Set(activeSpreads.map((s) => s.underlying));
    let openEquityCount = activeSpreads.filter((s) => EQUITY_BUCKET.has(s.underlying)).length;
    let slotsLeft = config.max_open_spreads - activeSpreads.length;
    let bpLeft = remainingBpBudget;

    for (const u of eligible) {
      if (slotsLeft <= 0 || bpLeft < 100) break;
      if (openUnderlyings.has(u.symbol)) {
        skippedReasons.push(`${u.symbol}: already has an active spread`);
        continue;
      }
      if (EQUITY_BUCKET.has(u.symbol) && openEquityCount >= config.max_equity_spreads) {
        skippedReasons.push(
          `${u.symbol}: equity-bucket cap reached (${openEquityCount}/${config.max_equity_spreads})`
        );
        continue;
      }

      const chain = await broker.getOptionChain(u.symbol, config.min_dte, config.max_dte);
      const { candidate, reason } = selectCandidateSpread(chain, config);
      if (!candidate) {
        skippedReasons.push(`${u.symbol}: ${reason}`);
        continue;
      }

      const qty = sizeCreditSpreadContracts({
        equity: account.equity,
        availableBuyingPower: bpLeft,
        creditPerShare: candidate.midCredit,
        widthPerShare: candidate.width,
        shortDeltaAbs: candidate.shortDeltaAbs,
        kellyFraction: config.kelly_fraction,
        maxRiskPerTradePct: config.max_risk_per_trade_pct,
      });

      if (qty <= 0) {
        skippedReasons.push(`${u.symbol}: position sizing returned 0 contracts under risk cap`);
        continue;
      }

      const now = new Date().toISOString();
      const spreadId = `SPR-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      const maxLoss = roundCents((candidate.width - candidate.midCredit) * 100 * qty);

      const newSpread: SpreadRecord = {
        id: spreadId,
        broker_mode: broker.mode,
        underlying: u.symbol,
        strategy_type: config.strategy_type,
        expiration: candidate.shortPut.expiration,
        short_put_symbol: candidate.shortPut.symbol,
        long_put_symbol: candidate.longPut.symbol,
        short_call_symbol: candidate.shortCall?.symbol ?? null,
        long_call_symbol: candidate.longCall?.symbol ?? null,
        short_put_strike: candidate.shortPut.strike,
        long_put_strike: candidate.longPut.strike,
        short_call_strike: candidate.shortCall?.strike ?? null,
        long_call_strike: candidate.longCall?.strike ?? null,
        width: candidate.width,
        quantity: qty,
        entry_credit: candidate.midCredit,
        current_mark: candidate.midCredit,
        max_loss: maxLoss,
        realized_pnl: 0,
        unrealized_pnl: 0,
        net_delta: 0,
        net_gamma: 0,
        net_theta: 0,
        net_vega: 0,
        entry_iv: u.iv,
        entry_rv: u.rv20,
        status: "pending_open",
        close_reason: null,
        opened_at: now,
        closed_at: null,
        updated_at: now,
      };

      const orderRes = await broker.placeSpreadOrder({
        underlying: u.symbol,
        legs: buildLegsForSpread(newSpread, "open"),
        orderType: "credit",
        limitPrice: candidate.midCredit,
        naturalPrice: candidate.naturalCredit,
      });

      const orderRecord: WorkingOrderRecord = {
        id: `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
        spread_id: spreadId,
        broker_order_id: orderRes.broker_order_id,
        side: "open",
        limit_price: candidate.midCredit,
        initial_mid: candidate.midCredit,
        natural_price: candidate.naturalCredit,
        walk_attempts: 0,
        status: orderRes.status,
        created_at: now,
        updated_at: now,
      };

      if (orderRes.status === "filled") {
        const fillCredit = orderRes.fill_price ?? candidate.midCredit;
        const mark = await broker.markSpread(newSpread);
        newSpread.entry_credit = fillCredit;
        newSpread.current_mark = mark.current_mark;
        newSpread.max_loss = roundCents((candidate.width - fillCredit) * 100 * qty);
        newSpread.unrealized_pnl = roundCents((fillCredit - mark.current_mark) * 100 * qty);
        newSpread.net_delta = mark.net_delta;
        newSpread.net_gamma = mark.net_gamma;
        newSpread.net_theta = mark.net_theta;
        newSpread.net_vega = mark.net_vega;
        newSpread.status = "open";
        ordersFilled++;
      }

      await upsertSpread(env.DB, newSpread);
      await upsertWorkingOrder(env.DB, orderRecord);

      const label =
        config.strategy_type === "iron_condor" && candidate.shortCall && candidate.longCall
          ? `${candidate.shortPut.strike}P/${candidate.longPut.strike}P + ${candidate.shortCall.strike}C/${candidate.longCall.strike}C`
          : `${candidate.shortPut.strike}P/${candidate.longPut.strike}P`;

      await addAuditLog(
        env.DB,
        "TRADE",
        "ENTRY",
        `${orderRes.status === "filled" ? "Opened" : "Placed mid limit for"} ${u.symbol} ${candidate.shortPut.expiration} ${label} x${qty} @ $${newSpread.entry_credit.toFixed(2)} credit (VRP +${(u.vrp_edge * 100).toFixed(1)}%)`,
        {
          spread_id: spreadId,
          status: orderRes.status,
          vrp_edge: u.vrp_edge,
          iv_rank: u.iv_rank,
          max_loss: newSpread.max_loss,
        }
      );

      await sendAlert(
        env,
        `${orderRes.status === "filled" ? "Opened" : "Working"} ${u.symbol} ${label}`,
        `Qty ${qty} @ $${newSpread.entry_credit.toFixed(2)} credit | Max Risk $${newSpread.max_loss.toFixed(0)} | VRP +${(u.vrp_edge * 100).toFixed(1)}%`
      );

      positionsOpened++;
      slotsLeft--;
      bpLeft -= newSpread.max_loss;
      openUnderlyings.add(u.symbol);
      if (EQUITY_BUCKET.has(u.symbol)) openEquityCount++;
    }
  }

  // STEP 5: Snapshot final portfolio equity & Greeks to D1
  const finalSpreads = await listSpreads(env.DB, broker.mode, 100);
  const finalAccount = await broker.getAccount(finalSpreads);
  const finalOpen = finalSpreads.filter((s) => s.status === "open");
  const netDelta = Number(finalOpen.reduce((a, s) => a + s.net_delta, 0).toFixed(2));
  const netTheta = Number(finalOpen.reduce((a, s) => a + s.net_theta, 0).toFixed(2));
  const netVega = Number(finalOpen.reduce((a, s) => a + s.net_vega, 0).toFixed(2));

  await recordEquitySnapshot(env.DB, {
    ts,
    broker_mode: broker.mode,
    equity: finalAccount.equity,
    cash: finalAccount.cash,
    buying_power_used: finalAccount.buying_power_used,
    realized_pnl: finalAccount.realized_pnl,
    unrealized_pnl: finalAccount.unrealized_pnl,
    net_delta: netDelta,
    net_theta: netTheta,
    net_vega: netVega,
    open_spreads: finalOpen.length,
  });

  if (
    positionsOpened === 0 &&
    positionsClosed === 0 &&
    ordersWalked === 0 &&
    ordersFilled === 0
  ) {
    await addAuditLog(
      env.DB,
      "INFO",
      "CYCLE",
      `Cycle (${options?.triggerSource ?? "cron"}) completed — no new orders (${skippedReasons.length > 0 ? skippedReasons.join(" · ") : "all filters checked"})`,
      { skipped_reasons: skippedReasons }
    );
  }

  await pruneAuditLogs(env.DB, 1500);

  return {
    ts,
    broker_mode: broker.mode,
    bot_enabled: config.bot_enabled,
    market_open: true,
    orders_walked: ordersWalked,
    orders_filled: ordersFilled,
    positions_closed: positionsClosed,
    positions_opened: positionsOpened,
    skipped_reasons: skippedReasons,
    account: finalAccount,
  };
}
