import { checkRequestAuth } from "./auth";
import { createBroker, resolveBrokerMode } from "./brokers/factory";
import {
  addAuditLog,
  countVrpHistory,
  DEFAULT_CONFIG,
  enrichSnapshotsWithHistoricalIvRank,
  getConfig,
  getSpreadById,
  listAuditLogs,
  listEquitySnapshots,
  listSpreads,
  listVrpHistory,
  listWorkingOrders,
  saveConfig,
} from "./db/repository";
import { closeSpreadOrder, runVrpCycle } from "./strategy/vrp";
import type { BotConfig, DashboardState, Env } from "./types";
import { APP_VERSION } from "./version";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function buildDashboardState(
  request: Request,
  env: Env
): Promise<DashboardState> {
  const auth = checkRequestAuth(request, env);
  const broker = createBroker(env);
  const config = await getConfig(env.DB);
  const spreads = await listSpreads(env.DB, broker.mode, 80);
  const workingOrders = await listWorkingOrders(env.DB, false);
  const equityCurve = await listEquitySnapshots(env.DB, broker.mode, 90);
  const auditLogs = await listAuditLogs(env.DB, 60);
  const marketClock = await broker.getMarketClock();
  const account = await broker.getAccount(spreads);
  const rawUnderlyings = await broker.getUnderlyingSnapshots(
    config.underlyings,
    config.min_vrp_edge,
    config.min_iv_rank
  );
  const underlyings = await enrichSnapshotsWithHistoricalIvRank(
    env.DB,
    broker.mode,
    rawUnderlyings,
    config.min_vrp_edge,
    config.min_iv_rank
  );
  const vrpHistoryRows = await countVrpHistory(env.DB, broker.mode);

  const openSpreads = spreads.filter((s) => s.status === "open");
  const closedSpreads = spreads.filter((s) => s.status === "closed");
  const wins = closedSpreads.filter((s) => s.realized_pnl > 0).length;

  const netDelta = Number(openSpreads.reduce((a, s) => a + s.net_delta, 0).toFixed(2));
  const netGamma = Number(openSpreads.reduce((a, s) => a + s.net_gamma, 0).toFixed(3));
  const netTheta = Number(openSpreads.reduce((a, s) => a + s.net_theta, 0).toFixed(2));
  const netVega = Number(openSpreads.reduce((a, s) => a + s.net_vega, 0).toFixed(2));

  return {
    version: APP_VERSION,
    ts: new Date().toISOString(),
    broker_mode: broker.mode,
    allow_live_trading: env.ALLOW_LIVE_TRADING === "true",
    auth_status: {
      cf_access_enabled: auth.cfAccessEnabled,
      cf_access_email: auth.cfAccessEmail,
      token_auth_enabled: auth.tokenAuthEnabled,
    },
    market_clock: marketClock,
    config,
    account,
    portfolio_greeks: {
      net_delta: netDelta,
      net_gamma: netGamma,
      net_theta: netTheta,
      net_vega: netVega,
    },
    stats: {
      open_spreads: openSpreads.length,
      working_orders: workingOrders.filter((w) => w.status === "working").length,
      closed_spreads: closedSpreads.length,
      win_rate: closedSpreads.length > 0 ? Number((wins / closedSpreads.length).toFixed(4)) : null,
      buying_power_used_pct:
        account.equity > 0
          ? Number(((account.buying_power_used / account.equity) * 100).toFixed(1))
          : 0,
      vrp_history_rows: vrpHistoryRows,
    },
    underlyings,
    spreads,
    working_orders: workingOrders,
    equity_curve: equityCurve,
    audit_logs: auditLogs,
  };
}

async function handleApi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  if (path === "/api/health") {
    return json({
      ok: true,
      service: "optionsbot",
      version: APP_VERSION,
      broker_mode: resolveBrokerMode(env),
      has_db: Boolean(env.DB),
      ts: new Date().toISOString(),
    });
  }

  if (!env.DB) {
    return json(
      {
        error:
          "D1 database binding `DB` is not configured. Run `npx wrangler d1 create optionsbot-db` and set database_id in wrangler.jsonc.",
      },
      500
    );
  }

  const auth = checkRequestAuth(request, env);
  if (!auth.authorized) {
    return json({ error: auth.reason ?? "Unauthorized" }, 401);
  }

  try {
    if (path === "/api/state" && method === "GET") {
      const state = await buildDashboardState(request, env);
      return json(state);
    }

    if (path === "/api/config" && method === "POST") {
      const patch = (await request.json()) as Partial<BotConfig>;
      const updated = await saveConfig(env.DB, patch);
      await addAuditLog(
        env.DB,
        "INFO",
        "CONFIG",
        `Updated strategy parameters (${updated.strategy_type}, ${updated.min_dte}-${updated.max_dte} DTE, Δ=${updated.target_delta})`,
        patch as Record<string, unknown>
      );
      return json({ ok: true, config: updated });
    }

    if (path === "/api/config/reset" && method === "POST") {
      const current = await getConfig(env.DB);
      const reset = await saveConfig(env.DB, {
        ...DEFAULT_CONFIG,
        bot_enabled: current.bot_enabled,
      });
      await addAuditLog(
        env.DB,
        "INFO",
        "CONFIG",
        `Reset VRP strategy parameters to defaults (${reset.strategy_type}, ${reset.min_dte}-${reset.max_dte} DTE, Δ=${reset.target_delta})`
      );
      return json({ ok: true, config: reset });
    }

    if (path === "/api/kill-switch" && method === "POST") {
      const body = (await request.json()) as {
        bot_enabled?: boolean;
        close_all?: boolean;
      };
      const enabled = Boolean(body.bot_enabled);
      const updated = await saveConfig(env.DB, { bot_enabled: enabled });
      await addAuditLog(
        env.DB,
        enabled ? "INFO" : "RISK",
        "KILL_SWITCH",
        enabled
          ? "Kill switch released — automated VRP entries resumed"
          : "KILL SWITCH ENGAGED — automated VRP entries paused",
        { close_all: Boolean(body.close_all) }
      );

      let closedCount = 0;
      if (!enabled && body.close_all) {
        const broker = createBroker(env);
        const spreads = await listSpreads(env.DB, broker.mode, 100);
        for (const s of spreads.filter((x) => x.status === "open")) {
          await closeSpreadOrder(env, broker, s, "Kill switch emergency close-all");
          closedCount++;
        }
      }

      return json({ ok: true, config: updated, closed_initiated: closedCount });
    }

    if (path === "/api/run-cycle" && method === "POST") {
      let body: { advance_days?: number } = {};
      try {
        body = (await request.json()) as { advance_days?: number };
      } catch {
        // Optional empty body
      }
      const broker = createBroker(env);
      const report = await runVrpCycle(env, broker, {
        advanceSimDays:
          broker.mode === "simulator" && body.advance_days
            ? Math.max(0, Math.min(10, Math.round(body.advance_days)))
            : 0,
        triggerSource: "manual",
      });
      return json({ ok: true, report });
    }

    if (path === "/api/close-position" && method === "POST") {
      const body = (await request.json()) as { spread_id?: string };
      if (!body.spread_id) {
        return json({ error: "Missing spread_id" }, 400);
      }
      const spread = await getSpreadById(env.DB, body.spread_id);
      if (!spread) {
        return json({ error: "Spread not found" }, 404);
      }
      if (spread.status !== "open") {
        return json({ error: `Spread is not open (status=${spread.status})` }, 400);
      }
      const broker = createBroker(env);
      const res = await closeSpreadOrder(env, broker, spread, "Manual dashboard close");
      return json({ ok: true, ...res });
    }

    if (path === "/api/reset-simulator" && method === "POST") {
      const broker = createBroker(env);
      if (broker.mode !== "simulator" || !broker.resetSimulation) {
        return json({ error: "Reset is only allowed in simulator mode" }, 400);
      }
      await broker.resetSimulation();
      await addAuditLog(
        env.DB,
        "INFO",
        "SIMULATOR",
        "Reset simulator account to $50,000.00 and cleared simulated trades"
      );
      return json({ ok: true });
    }

    if (path === "/api/export/vrp.csv" && method === "GET") {
      const mode = resolveBrokerMode(env);
      const rows = await listVrpHistory(env.DB, mode, 5000);
      const header = "ts,broker_mode,symbol,spot,iv,rv20,vrp_edge,iv_rank";
      const lines = rows.map(
        (r) =>
          `${r.ts},${r.broker_mode},${r.symbol},${r.spot},${r.iv},${r.rv20},${r.vrp_edge},${r.iv_rank}`
      );
      return new Response([header, ...lines].join("\n"), {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="optionsbot-vrp-${mode}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }

    if (path === "/api/export/trades.csv" && method === "GET") {
      const mode = resolveBrokerMode(env);
      const rows = await listSpreads(env.DB, mode, 1000);
      const header =
        "id,broker_mode,underlying,strategy_type,expiration,short_put,long_put,short_call,long_call,qty,entry_credit,current_mark,max_loss,realized_pnl,unrealized_pnl,status,close_reason,opened_at,closed_at";
      const csvCell = (v: unknown) => `"${String(v ?? "").replaceAll('"', '""')}"`;
      const lines = rows.map((s) =>
        [
          s.id,
          s.broker_mode,
          s.underlying,
          s.strategy_type,
          s.expiration,
          s.short_put_strike ?? "",
          s.long_put_strike ?? "",
          s.short_call_strike ?? "",
          s.long_call_strike ?? "",
          s.quantity,
          s.entry_credit,
          s.current_mark,
          s.max_loss,
          s.realized_pnl,
          s.unrealized_pnl,
          s.status,
          csvCell(s.close_reason),
          s.opened_at,
          s.closed_at ?? "",
        ].join(",")
      );
      return new Response([header, ...lines].join("\n"), {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="optionsbot-trades-${mode}.csv"`,
          "Cache-Control": "no-store",
        },
      });
    }

    return json({ error: `Not found: ${method} ${path}` }, 404);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await addAuditLog(env.DB, "ERROR", "API", `${method} ${path} failed: ${message}`);
    } catch {
      // Ignore secondary logging error
    }
    return json({ error: message }, 500);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      return handleApi(request, env);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response("OptionsBot Worker running. Static assets binding not mounted.", {
      status: 200,
    });
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        if (!env.DB) return;
        try {
          const broker = createBroker(env);
          await runVrpCycle(env, broker, { triggerSource: "cron" });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          await addAuditLog(env.DB, "ERROR", "CRON", `Scheduled cycle error: ${message}`);
        }
      })()
    );
  },
};
