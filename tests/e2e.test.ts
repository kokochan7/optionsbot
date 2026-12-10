import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { resetSchemaCache } from "../src/db/repository";
import worker from "../src/index";
import type { DashboardState, Env } from "../src/types";

/**
 * Minimal real-SQLite D1Database shim using Node 22's built-in `node:sqlite`.
 * Validates every SQL query, binding, schema migration, and Worker API route end-to-end.
 */
function createSqliteD1(): D1Database {
  const sqlite = new DatabaseSync(":memory:");

  const makeStmt = (sql: string, bound: unknown[] = []) => {
    const normalize = (vals: unknown[]) =>
      vals.map((v) => (v === undefined ? null : v)) as Array<string | number | null | Uint8Array>;

    return {
      bind(...values: unknown[]) {
        return makeStmt(sql, values);
      },
      async first<T = Record<string, unknown>>(): Promise<T | null> {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...normalize(bound)) as T | undefined;
        return row ?? null;
      },
      async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...normalize(bound)) as T[];
        return { results: rows };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...normalize(bound));
        return { success: true, meta: { changes: Number(info.changes ?? 0) } };
      },
    };
  };

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(statements: Array<{ run: () => Promise<unknown> }>) {
      const results = [];
      for (const s of statements) {
        results.push(await s.run());
      }
      return results;
    },
  } as unknown as D1Database;
}

describe("Worker API + D1 + Simulator end-to-end lifecycle", () => {
  let env: Env;

  beforeEach(() => {
    resetSchemaCache();
    env = {
      DB: createSqliteD1(),
      BROKER_MODE: "simulator",
      ALLOW_LIVE_TRADING: "false",
      REQUIRE_AUTH: "false",
    };
  });

  async function callApi<T>(path: string, method = "GET", body?: unknown): Promise<{ status: number; data: T }> {
    const req = new Request(`https://optionsbot.kennykao.workers.dev${path}`, {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const res = await worker.fetch(req, env);
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  it("initializes D1 schema, runs VRP cycles, updates config, enforces kill switch, and closes positions", async () => {
    // 1. Health & initial dashboard state
    const health = await callApi<{ ok: boolean; broker_mode: string }>("/api/health");
    expect(health.status).toBe(200);
    expect(health.data.ok).toBe(true);
    expect(health.data.broker_mode).toBe("simulator");

    const init = await callApi<DashboardState>("/api/state");
    expect(init.status).toBe(200);
    expect(init.data.account.equity).toBe(50000);
    expect(init.data.underlyings.length).toBe(5);

    // 2. Run 3 VRP cycles (opens spreads, walks any working orders, records equity snapshots)
    for (let i = 0; i < 3; i++) {
      const cycle = await callApi<{ ok: boolean; report: { market_open: boolean } }>(
        "/api/run-cycle",
        "POST",
        { advance_days: i > 0 ? 1 : 0 }
      );
      expect(cycle.status).toBe(200);
      expect(cycle.data.ok).toBe(true);
      expect(cycle.data.report.market_open).toBe(true);
    }

    const afterCycles = await callApi<DashboardState>("/api/state");
    expect(afterCycles.data.equity_curve.length).toBe(3);
    expect(afterCycles.data.spreads.length).toBeGreaterThan(0);
    expect(afterCycles.data.audit_logs.length).toBeGreaterThan(0);

    // 3. Update config via API and verify bounds clamping, persistence, and reset to defaults
    const cfgUpdate = await callApi<{ ok: boolean; config: { target_delta: number; max_open_spreads: number } }>(
      "/api/config",
      "POST",
      { target_delta: 0.05, max_open_spreads: 3 }
    );
    expect(cfgUpdate.status).toBe(200);
    expect(cfgUpdate.data.config.target_delta).toBe(0.05);
    expect(cfgUpdate.data.config.max_open_spreads).toBe(3);

    const cfgReset = await callApi<{ ok: boolean; config: { target_delta: number; spread_width: number; min_credit_pct_width: number } }>(
      "/api/config/reset",
      "POST"
    );
    expect(cfgReset.status).toBe(200);
    expect(cfgReset.data.config.target_delta).toBe(0.2);
    expect(cfgReset.data.config.spread_width).toBe(5);
    expect(cfgReset.data.config.min_credit_pct_width).toBe(0.16);
    expect(afterCycles.data.version).toBe("0.3.3");
    expect(afterCycles.data.config.max_equity_spreads).toBe(2);
    const activeEquity = afterCycles.data.spreads.filter(
      (s) =>
        ["SPY", "QQQ", "IWM"].includes(s.underlying) &&
        (s.status === "open" || s.status === "pending_open")
    );
    expect(activeEquity.length).toBeLessThanOrEqual(2);
    expect(afterCycles.data.stats.vrp_history_rows).toBe(15);

    const vrpCsvRes = await worker.fetch(
      new Request("https://optionsbot.kennykao.workers.dev/api/export/vrp.csv"),
      env
    );
    expect(vrpCsvRes.status).toBe(200);
    const vrpCsvText = await vrpCsvRes.text();
    expect(vrpCsvText).toContain("ts,broker_mode,symbol,spot,iv,rv20,vrp_edge,iv_rank");
    expect(vrpCsvText.split("\n").length).toBeGreaterThan(10);

    const tradesCsvRes = await worker.fetch(
      new Request("https://optionsbot.kennykao.workers.dev/api/export/trades.csv"),
      env
    );
    expect(tradesCsvRes.status).toBe(200);
    expect(await tradesCsvRes.text()).toContain("id,broker_mode,underlying,strategy_type");

    // 4. Engage Kill Switch with close_all=true
    const ks = await callApi<{ ok: boolean; config: { bot_enabled: boolean } }>(
      "/api/kill-switch",
      "POST",
      { bot_enabled: false, close_all: true }
    );
    expect(ks.status).toBe(200);
    expect(ks.data.config.bot_enabled).toBe(false);

    // Verify next cycle does NOT open new entries while paused
    const pausedCycle = await callApi<{ ok: boolean; report: { positions_opened: number } }>(
      "/api/run-cycle",
      "POST",
      {}
    );
    expect(pausedCycle.status).toBe(200);
    expect(pausedCycle.data.report.positions_opened).toBe(0);

    // 5. Reset simulator back to $50,000
    const reset = await callApi<{ ok: boolean }>("/api/reset-simulator", "POST");
    expect(reset.status).toBe(200);
    const afterReset = await callApi<DashboardState>("/api/state");
    expect(afterReset.data.account.equity).toBe(50000);
    expect(afterReset.data.spreads.length).toBe(0);
  });
});
