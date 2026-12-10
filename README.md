# OptionsBot — Systematic Volatility Risk Premium (VRP) Bot

A zero-server-maintenance **Systematic Volatility Risk Premium (VRP)** options trading bot and web dashboard built in **TypeScript** for **Cloudflare Workers + Static Assets + D1 + Cron Triggers**.

Designed to deploy directly to **`optionsbot.kennykao.workers.dev`** on Cloudflare's free tier.

---

## Architecture

```text
[ Dashboard GUI (Cloudflare Static Assets) ] <---> [ Worker API (/api/*) ]
                                                            |
                                                            v
                                                    [ Cloudflare D1 ]
                                              (config, spreads, orders, logs)
                                                            ^
                                                            |
[ Cron Trigger (*/5 13-20 UTC Mon-Fri) ] ---> [ Stateless VRP Engine ] <---> [ Simulator / Tradier / Alpaca ]
```

### What's included
* **Pure TypeScript quant engine (`src/math/quant.ts`)** — Runs in `<1ms` CPU (well under Cloudflare Free Tier's 10ms limit): Black-Scholes pricing & analytical Greeks, implied volatility solver, 20-day realized volatility, VRP spread (`IV - RV`), fractional Kelly contract sizing capped by max-risk-per-trade, and stateless limit-order price walking.
* **Stateless Cron VRP State Machine (`src/strategy/vrp.ts`)**:
  1. Checks and walks any active passive mid-price limit orders (`$0.01`/cycle up to `max_walk_attempts`).
  2. Marks all open spreads and automates **50% take-profit**, **2x credit stop-loss**, and **21 DTE / 1 DTE pin-risk closes**.
  3. Enforces **Kill Switch**, max open spreads, and buying-power utilization caps.
  4. Scans liquid ETFs (`SPY`, `QQQ`, `IWM`, `TLT`, `GLD`) for eligible VRP edge + IV Rank and opens defined-risk **Put Credit Spreads** or **Iron Condors**.
* **Three Broker Modes (`src/brokers/`)**:
  * `simulator` *(default)* — Built-in D1-backed Black-Scholes VRP paper simulator (`$50,000` starting cash, realistic skew + spreads, interactive `+1 Day` stepping) so the dashboard works immediately before adding API keys.
  * `tradier_sandbox` / `tradier_live` — Tradier REST API with native ORATS Greeks and `class=multileg` spreads.
  * `alpaca_paper` / `alpaca_live` — Alpaca Trading v2 (`order_class: "mleg"`) and Options Market Data snapshots.
  * Live modes are **hard-locked** unless `ALLOW_LIVE_TRADING="true"` is explicitly set.
* **Web Dashboard GUI (`public/`)** — Live KPIs, SVG equity curve, VRP scanner table, open spreads + manual close, closed trade ledger, D1-backed strategy parameter editor, Kill Switch / Emergency Close-All, and filterable audit log.

---

## Quick Start (Local Development)

```bash
npm install
npm run db:migrate:local
npm run dev
```

Open the local URL printed by Wrangler to test the dashboard and VRP simulator immediately.

Run tests and typechecks:

```bash
npm run typecheck
npm test
```

---

## Deploy to `optionsbot.kennykao.workers.dev`

### 1. Create the Cloudflare D1 database
```bash
npx wrangler login
npx wrangler d1 create optionsbot-db
```
Copy the returned `database_id` into `wrangler.jsonc` under `d1_databases[0].database_id`.

### 2. Apply the D1 schema & deploy
```bash
npm run db:migrate:remote
npm run deploy
```

Your unified dashboard + API + Cron Trigger will be live at **`https://optionsbot.kennykao.workers.dev`**.

---

## Connecting a Real Paper Broker

### Option A: Tradier Sandbox (Recommended for multi-leg options)
1. Get a free sandbox token and account ID at [developer.tradier.com](https://developer.tradier.com/).
2. Store secrets in Cloudflare (never commit them to git):
   ```bash
   npx wrangler secret put TRADIER_API_TOKEN
   npx wrangler secret put TRADIER_ACCOUNT_ID
   ```
3. In `wrangler.jsonc`, set `"BROKER_MODE": "tradier_sandbox"` and redeploy (`npm run deploy`).

### Option B: Alpaca Paper
1. Get free paper API keys at [app.alpaca.markets](https://app.alpaca.markets/) (enable Level 3 options for credit spreads).
2. Store secrets in Cloudflare:
   ```bash
   npx wrangler secret put ALPACA_API_KEY
   npx wrangler secret put ALPACA_API_SECRET
   ```
3. In `wrangler.jsonc`, set `"BROKER_MODE": "alpaca_paper"` and redeploy (`npm run deploy`).

### Optional: Trade Alerts (Discord / Slack / Webhook)
```bash
npx wrangler secret put ALERT_WEBHOOK_URL
```

---

## Locking Down the Dashboard (Recommended Before Paper/Live Keys)

1. Open **Cloudflare Zero Trust → Access → Applications → Add an Application → Self-Hosted**.
2. Set the application domain to **`optionsbot.kennykao.workers.dev`**.
3. Add an **Allow** policy restricted to your own email address (OTP, Google, or GitHub login).
4. Optional defense-in-depth: set `"REQUIRE_AUTH": "true"` in `wrangler.jsonc` (and optionally `npx wrangler secret put DASHBOARD_ADMIN_TOKEN`).

---

## Disclaimer
Educational and experimental software, **not financial advice**. Options trading involves substantial risk of loss. Always validate thoroughly in `simulator` and broker paper/sandbox modes before ever considering live capital.
