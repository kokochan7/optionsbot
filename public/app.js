(() => {
  "use strict";

  let currentState = null;
  let toastTimer = null;

  const $ = (id) => document.getElementById(id);

  function fmtMoney(v, signed = false) {
    const n = Number(v || 0);
    const abs = Math.abs(n).toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    if (signed) return `${n >= 0 ? "+" : "-"}$${abs}`;
    return n < 0 ? `-$${abs}` : `$${abs}`;
  }

  function fmtPct(v, digits = 1, signed = false) {
    const n = Number(v || 0) * 100;
    const prefix = signed && n > 0 ? "+" : "";
    return `${prefix}${n.toFixed(digits)}%`;
  }

  function fmtTime(iso) {
    if (!iso) return "--";
    try {
      const d = new Date(iso);
      return d.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      return iso;
    }
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  function showToast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3600);
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  }

  function spreadLabel(s) {
    const putPart =
      s.short_put_strike != null && s.long_put_strike != null
        ? `${s.short_put_strike}P/${s.long_put_strike}P`
        : "";
    const callPart =
      s.short_call_strike != null && s.long_call_strike != null
        ? ` + ${s.short_call_strike}C/${s.long_call_strike}C`
        : "";
    return `${s.underlying} ${putPart}${callPart}`;
  }

  function renderEquityChart(points) {
    const wrap = $("equity-chart-wrap");
    $("equity-points-label").textContent = `${points.length} snapshot${points.length === 1 ? "" : "s"}`;

    if (!points || points.length === 0) {
      wrap.innerHTML =
        '<div class="empty-state">Run a VRP cycle to start recording equity snapshots.</div>';
      return;
    }

    const W = 600;
    const H = 220;
    const padL = 62;
    const padR = 16;
    const padT = 18;
    const padB = 28;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const vals = points.map((p) => Number(p.equity));
    const minRaw = Math.min(...vals);
    const maxRaw = Math.max(...vals);
    const span = Math.max(250, maxRaw - minRaw);
    const minY = minRaw - span * 0.12;
    const maxY = maxRaw + span * 0.12;

    const xFor = (i) =>
      points.length === 1
        ? padL + plotW / 2
        : padL + (i / (points.length - 1)) * plotW;
    const yFor = (v) => padT + (1 - (v - minY) / (maxY - minY)) * plotH;

    const polyPoints = points.map((p, i) => `${xFor(i).toFixed(1)},${yFor(p.equity).toFixed(1)}`).join(" ");
    const first = vals[0];
    const last = vals[vals.length - 1];
    const lineColor = last >= first ? "#116b43" : "#b42318";
    const fillColor = last >= first ? "rgba(17,107,67,0.08)" : "rgba(180,35,24,0.08)";

    const areaPath =
      points.length > 1
        ? `M ${xFor(0).toFixed(1)} ${(padT + plotH).toFixed(1)} ` +
          points.map((p, i) => `L ${xFor(i).toFixed(1)} ${yFor(p.equity).toFixed(1)}`).join(" ") +
          ` L ${xFor(points.length - 1).toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
        : "";

    const ticks = [maxY, (maxY + minY) / 2, minY];
    const gridHtml = ticks
      .map((t) => {
        const y = yFor(t).toFixed(1);
        return `
          <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#eae7de" stroke-width="1" />
          <text x="${padL - 8}" y="${Number(y) + 4}" text-anchor="end" fill="#78746a" font-size="10.5" font-family="IBM Plex Mono, monospace">$${Math.round(t).toLocaleString()}</text>
        `;
      })
      .join("");

    const dotsHtml = points
      .map((p, i) => {
        const cx = xFor(i).toFixed(1);
        const cy = yFor(p.equity).toFixed(1);
        return `<circle cx="${cx}" cy="${cy}" r="${points.length > 35 ? 2 : 3}" fill="${lineColor}"><title>${fmtTime(p.ts)}: ${fmtMoney(p.equity)}</title></circle>`;
      })
      .join("");

    wrap.innerHTML = `
      <svg class="equity-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Account equity curve">
        ${gridHtml}
        ${areaPath ? `<path d="${areaPath}" fill="${fillColor}" />` : ""}
        ${points.length > 1 ? `<polyline fill="none" stroke="${lineColor}" stroke-width="2" points="${polyPoints}" />` : ""}
        ${dotsHtml}
      </svg>
    `;
  }

  function renderVrpScanner(state) {
    $("vrp-filter-label").textContent = `Min VRP ${fmtPct(state.config.min_vrp_edge, 1)} · IVR ≥ ${state.config.min_iv_rank}`;
    const body = $("vrp-table-body");
    if (!state.underlyings || state.underlyings.length === 0) {
      body.innerHTML = '<tr><td colspan="7" class="empty-cell">No underlyings configured.</td></tr>';
      return;
    }
    body.innerHTML = state.underlyings
      .map((u) => {
        const edgeClass = u.vrp_edge >= state.config.min_vrp_edge ? "pnl-pos" : "muted-sm";
        const badge = u.eligible
          ? '<span class="status-tag tag-positive">ELIGIBLE</span>'
          : `<span class="status-tag tag-neutral" title="${escapeHtml(u.reason)}">SKIP</span>`;
        return `
          <tr>
            <td class="mono"><strong>${escapeHtml(u.symbol)}</strong></td>
            <td class="num">${fmtMoney(u.spot)}</td>
            <td class="num">${fmtPct(u.iv, 1)}</td>
            <td class="num">${fmtPct(u.rv20, 1)}</td>
            <td class="num ${edgeClass}">${fmtPct(u.vrp_edge, 1, true)}</td>
            <td class="num">${u.iv_rank}</td>
            <td>${badge}</td>
          </tr>
        `;
      })
      .join("");
  }

  function renderActiveSpreads(state) {
    const body = $("open-spreads-body");
    const active = (state.spreads || []).filter(
      (s) => s.status === "open" || s.status === "pending_open" || s.status === "pending_close"
    );
    const workingBySpread = new Map();
    for (const w of state.working_orders || []) {
      if (w.status === "working") workingBySpread.set(w.spread_id, w);
    }

    if (active.length === 0) {
      body.innerHTML =
        '<tr><td colspan="10" class="empty-cell">No active spreads. Click "Run VRP Cycle" to scan and place passive mid-price orders.</td></tr>';
      return;
    }

    body.innerHTML = active
      .map((s) => {
        const pnlPct =
          s.entry_credit > 0
            ? ((s.entry_credit - s.current_mark) / s.entry_credit) * 100
            : 0;
        const pnlClass = s.unrealized_pnl >= 0 ? "pnl-pos" : "pnl-neg";
        const w = workingBySpread.get(s.id);
        let statusBadge = '<span class="status-tag tag-positive">OPEN</span>';
        if (s.status === "pending_open") {
          statusBadge = `<span class="status-tag tag-warn">WORKING OPEN ${w ? `(${w.walk_attempts}w)` : ""}</span>`;
        } else if (s.status === "pending_close") {
          statusBadge = `<span class="status-tag tag-info">WORKING CLOSE ${w ? `(${w.walk_attempts}w)` : ""}</span>`;
        }

        const actionBtn =
          s.status === "open"
            ? `<button class="btn btn-secondary btn-xs" data-close-spread="${escapeHtml(s.id)}" type="button">Close</button>`
            : '<span class="muted-sm">--</span>';

        return `
          <tr>
            <td class="mono"><strong>${escapeHtml(spreadLabel(s))}</strong></td>
            <td class="mono">${escapeHtml(s.expiration)}</td>
            <td class="num">${s.quantity}</td>
            <td class="num">$${Number(s.entry_credit).toFixed(2)}</td>
            <td class="num">$${Number(s.current_mark).toFixed(2)}</td>
            <td class="num ${pnlClass}">${fmtMoney(s.unrealized_pnl, true)} (${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(0)}%)</td>
            <td class="num">${fmtMoney(s.max_loss)}</td>
            <td class="num">Δ ${Number(s.net_delta).toFixed(1)} / Θ ${Number(s.net_theta).toFixed(1)}</td>
            <td>${statusBadge}</td>
            <td class="num">${actionBtn}</td>
          </tr>
        `;
      })
      .join("");
  }

  function renderClosedLedger(state) {
    const body = $("closed-spreads-body");
    const closed = (state.spreads || []).filter((s) => s.status === "closed");
    $("closed-summary-label").textContent = `${closed.length} closed trade${closed.length === 1 ? "" : "s"}`;

    if (closed.length === 0) {
      body.innerHTML =
        '<tr><td colspan="8" class="empty-cell">No closed spreads recorded yet.</td></tr>';
      return;
    }

    body.innerHTML = closed
      .map((s) => {
        const pnlClass = s.realized_pnl >= 0 ? "pnl-pos" : "pnl-neg";
        const vrp = s.entry_iv - s.entry_rv;
        return `
          <tr>
            <td class="mono muted-sm">${fmtTime(s.closed_at)}</td>
            <td class="mono"><strong>${escapeHtml(spreadLabel(s))}</strong></td>
            <td class="num">${s.quantity}</td>
            <td class="num">$${Number(s.entry_credit).toFixed(2)}</td>
            <td class="num">$${Number(s.current_mark).toFixed(2)}</td>
            <td class="num ${pnlClass}">${fmtMoney(s.realized_pnl, true)}</td>
            <td class="num">${fmtPct(vrp, 1, true)}</td>
            <td>${escapeHtml(s.close_reason || "Closed")}</td>
          </tr>
        `;
      })
      .join("");
  }

  function renderConfigForm(cfg) {
    $("cfg-strategy-type").value = cfg.strategy_type;
    $("cfg-underlyings").value = (cfg.underlyings || []).join(", ");
    $("cfg-min-dte").value = cfg.min_dte;
    $("cfg-max-dte").value = cfg.max_dte;
    $("cfg-manage-dte").value = cfg.manage_dte;
    $("cfg-target-delta").value = cfg.target_delta;
    $("cfg-spread-width").value = cfg.spread_width;
    $("cfg-min-vrp").value = cfg.min_vrp_edge;
    $("cfg-min-ivr").value = cfg.min_iv_rank;
    $("cfg-min-credit-pct").value = cfg.min_credit_pct_width;
    $("cfg-tp-pct").value = cfg.take_profit_pct;
    $("cfg-sl-mult").value = cfg.stop_loss_multiple;
    $("cfg-max-spreads").value = cfg.max_open_spreads;
    $("cfg-max-risk-pct").value = cfg.max_risk_per_trade_pct;
    $("cfg-max-bp-pct").value = cfg.max_buying_power_pct;
    $("cfg-kelly").value = cfg.kelly_fraction;
    $("cfg-walk-step").value = cfg.order_walk_step;
    $("cfg-walk-max").value = cfg.max_walk_attempts;
    $("config-updated-label").textContent = `Updated ${fmtTime(cfg.updated_at)}`;
  }

  function renderAuditLogs(state) {
    const filter = $("log-filter").value;
    const list = $("audit-log-list");
    const logs = (state.audit_logs || []).filter(
      (l) => filter === "ALL" || l.level === filter
    );
    if (logs.length === 0) {
      list.innerHTML = '<div class="empty-state">No log entries matching filter.</div>';
      return;
    }
    const levelTag = (lvl) => {
      if (lvl === "TRADE") return "tag-positive";
      if (lvl === "RISK" || lvl === "ERROR") return "tag-negative";
      if (lvl === "WARN") return "tag-warn";
      return "tag-neutral";
    };
    list.innerHTML = logs
      .map(
        (l) => `
      <div class="log-item">
        <div class="log-meta">
          <span class="status-tag ${levelTag(l.level)}">${escapeHtml(l.level)}</span>
          <span class="mono muted-sm">${escapeHtml(l.category)}</span>
          <span class="mono muted-sm">${fmtTime(l.ts)}</span>
        </div>
        <div class="log-msg">${escapeHtml(l.message)}</div>
      </div>`
      )
      .join("");
  }

  function renderChecklist(state) {
    const isLive = state.broker_mode === "tradier_live" || state.broker_mode === "alpaca_live";
    const items = [
      {
        label: "Cloudflare D1 Database",
        ok: true,
        text: "CONNECTED",
      },
      {
        label: "Broker Mode",
        ok: !isLive,
        text: state.broker_mode.toUpperCase().replaceAll("_", " "),
      },
      {
        label: "Live Trading Safety Lock",
        ok: !state.allow_live_trading,
        text: state.allow_live_trading ? "UNLOCKED" : "LOCKED (SAFE)",
      },
      {
        label: "Cloudflare Access (Zero Trust)",
        ok: state.auth_status.cf_access_enabled,
        text: state.auth_status.cf_access_enabled
          ? state.auth_status.cf_access_email || "PROTECTED"
          : "NOT ENABLED YET",
      },
      {
        label: "Cron Trigger Schedule",
        ok: true,
        text: "*/5 13-20 UTC MON-FRI",
      },
    ];

    $("checklist-items").innerHTML = items
      .map(
        (it) => `
      <li>
        <span>${escapeHtml(it.label)}</span>
        <span class="status-tag ${it.ok ? "tag-positive" : "tag-warn"}">${escapeHtml(it.text)}</span>
      </li>`
      )
      .join("");
  }

  function renderAll(state) {
    currentState = state;
    const isSim = state.broker_mode === "simulator";
    const isLive = state.broker_mode === "tradier_live" || state.broker_mode === "alpaca_live";

    // Top bar badges
    const modeBadge = $("broker-mode-badge");
    modeBadge.textContent = state.broker_mode.toUpperCase().replaceAll("_", " ");
    modeBadge.className = `status-tag ${isLive ? "tag-negative" : isSim ? "tag-warn" : "tag-info"}`;

    const clockBadge = $("market-clock-badge");
    clockBadge.textContent = `MARKET: ${state.market_clock.state.toUpperCase()}`;
    clockBadge.className = `status-tag ${state.market_clock.is_open ? "tag-positive" : "tag-neutral"}`;

    const simDayBadge = $("sim-day-badge");
    const simStepBtn = $("btn-sim-step");
    const simResetBlock = $("sim-reset-block");
    if (isSim) {
      simDayBadge.textContent = `SIM DAY +${state.account.sim_day_offset || 0}`;
      simDayBadge.classList.remove("hidden");
      simStepBtn.classList.remove("hidden");
      simResetBlock.classList.remove("hidden");
    } else {
      simDayBadge.classList.add("hidden");
      simStepBtn.classList.add("hidden");
      simResetBlock.classList.add("hidden");
    }

    // Kill switch button + alert banner
    const ksBtn = $("btn-kill-switch");
    const banner = $("banner-alert");
    if (state.config.bot_enabled) {
      ksBtn.textContent = "Pause Bot (Kill Switch)";
      ksBtn.className = "btn btn-danger";
      ksBtn.setAttribute("aria-pressed", "false");
      if (!state.auth_status.cf_access_enabled && isLive) {
        banner.textContent =
          "Warning: Live broker mode is active without Cloudflare Access Zero Trust detected on this request.";
        banner.className = "banner banner-risk";
      } else {
        banner.className = "banner hidden";
      }
    } else {
      ksBtn.textContent = "Resume Bot (Paused)";
      ksBtn.className = "btn btn-positive";
      ksBtn.setAttribute("aria-pressed", "true");
      banner.textContent =
        "KILL SWITCH ENGAGED — New VRP entries are paused. Existing open spreads are still monitored for stop-loss and pin-risk exits.";
      banner.className = "banner banner-risk";
    }

    // KPI strip
    const totalPnl = Number(state.account.realized_pnl) + Number(state.account.unrealized_pnl);
    $("kpi-equity").textContent = fmtMoney(state.account.equity);
    $("kpi-cash").textContent = `Cash ${fmtMoney(state.account.cash)} · BP ${fmtMoney(state.account.buying_power)}`;

    const pnlEl = $("kpi-total-pnl");
    pnlEl.textContent = fmtMoney(totalPnl, true);
    pnlEl.className = `kpi-value mono ${totalPnl >= 0 ? "pnl-pos" : "pnl-neg"}`;
    $("kpi-pnl-split").textContent = `Realized ${fmtMoney(state.account.realized_pnl, true)} · Open ${fmtMoney(state.account.unrealized_pnl, true)}`;

    const bpPct = state.stats.buying_power_used_pct;
    const bpCapDollars = state.account.equity * state.config.max_buying_power_pct;
    $("kpi-bp-pct").textContent = `${bpPct.toFixed(1)}%`;
    const bpBar = $("kpi-bp-bar");
    bpBar.style.width = `${Math.min(100, bpPct)}%`;
    bpBar.className = `bp-bar-fill ${bpPct >= state.config.max_buying_power_pct * 90 ? "bp-high" : ""}`;
    $("kpi-bp-dollars").textContent = `${fmtMoney(state.account.buying_power_used)} / ${fmtMoney(bpCapDollars)} cap`;

    const g = state.portfolio_greeks;
    $("kpi-theta").textContent = `Θ ${g.net_theta >= 0 ? "+" : ""}$${g.net_theta.toFixed(1)}/d`;
    $("kpi-greeks-sub").textContent = `Δ ${g.net_delta.toFixed(1)} · ν ${g.net_vega.toFixed(1)} · Γ ${g.net_gamma.toFixed(2)}`;

    $("kpi-spreads").textContent = `${state.stats.open_spreads} / ${state.config.max_open_spreads}`;
    const wr = state.stats.win_rate === null ? "--" : `${(state.stats.win_rate * 100).toFixed(0)}%`;
    $("kpi-winrate").textContent = `Win Rate ${wr} · ${state.stats.working_orders} working`;

    renderEquityChart(state.equity_curve);
    renderVrpScanner(state);
    renderActiveSpreads(state);
    renderClosedLedger(state);
    renderConfigForm(state.config);
    renderAuditLogs(state);
    renderChecklist(state);

    const verEl = $("app-version");
    if (verEl && state.version) {
      verEl.textContent = `OptionsBot v${state.version} · Worker API`;
    }
    const syncEl = $("app-synced-at");
    if (syncEl) {
      syncEl.textContent = `Auto-refresh 60s · Synced ${fmtTime(state.ts)}`;
    }
  }

  async function loadState() {
    try {
      const state = await api("/api/state");
      renderAll(state);
    } catch (err) {
      const banner = $("banner-alert");
      banner.textContent = `API Error: ${err.message}`;
      banner.className = "banner banner-warn";
    }
  }

  // Event bindings
  document.querySelectorAll(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      $(btn.dataset.panel).classList.add("active");
    });
  });

  $("btn-refresh").addEventListener("click", () => {
    loadState().then(() => showToast("Refreshed state from D1"));
  });

  let cycleBusy = false;
  function setCycleBusy(busy) {
    cycleBusy = busy;
    $("btn-run-cycle").disabled = busy;
    $("btn-sim-step").disabled = busy;
  }

  $("btn-run-cycle").addEventListener("click", async () => {
    if (cycleBusy) return;
    setCycleBusy(true);
    try {
      const res = await api("/api/run-cycle", { method: "POST", body: JSON.stringify({}) });
      const r = res.report;
      showToast(
        `Cycle done: ${r.positions_opened} opened, ${r.positions_closed} closed, ${r.orders_walked} walked`
      );
      await loadState();
    } catch (err) {
      showToast(`Error: ${err.message}`);
    } finally {
      setCycleBusy(false);
    }
  });

  $("btn-sim-step").addEventListener("click", async () => {
    if (cycleBusy) return;
    setCycleBusy(true);
    try {
      const res = await api("/api/run-cycle", {
        method: "POST",
        body: JSON.stringify({ advance_days: 1 }),
      });
      const r = res.report;
      showToast(
        `Advanced +1 sim day: ${r.positions_opened} opened, ${r.positions_closed} closed, ${r.orders_filled} filled`
      );
      await loadState();
    } catch (err) {
      showToast(`Error: ${err.message}`);
    } finally {
      setCycleBusy(false);
    }
  });

  $("btn-kill-switch").addEventListener("click", async () => {
    if (!currentState) return;
    const nextEnabled = !currentState.config.bot_enabled;
    try {
      await api("/api/kill-switch", {
        method: "POST",
        body: JSON.stringify({ bot_enabled: nextEnabled, close_all: false }),
      });
      showToast(nextEnabled ? "Bot resumed" : "Kill Switch engaged — entries paused");
      await loadState();
    } catch (err) {
      showToast(`Error: ${err.message}`);
    }
  });

  $("btn-close-all").addEventListener("click", async () => {
    if (!confirm("Engage Kill Switch and submit closing orders for all open spreads?")) return;
    try {
      const res = await api("/api/kill-switch", {
        method: "POST",
        body: JSON.stringify({ bot_enabled: false, close_all: true }),
      });
      showToast(`Kill Switch engaged. Initiated close on ${res.closed_initiated} spread(s).`);
      await loadState();
    } catch (err) {
      showToast(`Error: ${err.message}`);
    }
  });

  $("btn-reset-sim").addEventListener("click", async () => {
    if (!confirm("Reset simulator back to $50,000.00 and clear simulated trades?")) return;
    try {
      await api("/api/reset-simulator", { method: "POST" });
      showToast("Simulator reset to $50,000.00");
      await loadState();
    } catch (err) {
      showToast(`Error: ${err.message}`);
    }
  });

  $("open-spreads-body").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-close-spread]");
    if (!btn) return;
    const spreadId = btn.dataset.closeSpread;
    btn.disabled = true;
    try {
      await api("/api/close-position", {
        method: "POST",
        body: JSON.stringify({ spread_id: spreadId }),
      });
      showToast(`Close order submitted for ${spreadId}`);
      await loadState();
    } catch (err) {
      showToast(`Close failed: ${err.message}`);
      btn.disabled = false;
    }
  });

  $("config-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const underlyings = $("cfg-underlyings")
      .value.split(",")
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const payload = {
      strategy_type: $("cfg-strategy-type").value,
      underlyings,
      min_dte: Number($("cfg-min-dte").value),
      max_dte: Number($("cfg-max-dte").value),
      manage_dte: Number($("cfg-manage-dte").value),
      target_delta: Number($("cfg-target-delta").value),
      spread_width: Number($("cfg-spread-width").value),
      min_vrp_edge: Number($("cfg-min-vrp").value),
      min_iv_rank: Number($("cfg-min-ivr").value),
      min_credit_pct_width: Number($("cfg-min-credit-pct").value),
      take_profit_pct: Number($("cfg-tp-pct").value),
      stop_loss_multiple: Number($("cfg-sl-mult").value),
      max_open_spreads: Number($("cfg-max-spreads").value),
      max_risk_per_trade_pct: Number($("cfg-max-risk-pct").value),
      max_buying_power_pct: Number($("cfg-max-bp-pct").value),
      kelly_fraction: Number($("cfg-kelly").value),
      order_walk_step: Number($("cfg-walk-step").value),
      max_walk_attempts: Number($("cfg-walk-max").value),
    };

    try {
      await api("/api/config", { method: "POST", body: JSON.stringify(payload) });
      showToast("Strategy parameters saved to D1");
      await loadState();
    } catch (err) {
      showToast(`Save failed: ${err.message}`);
    }
  });

  $("btn-reset-config").addEventListener("click", async () => {
    if (!confirm("Reset all VRP strategy parameters back to original defaults?")) return;
    try {
      await api("/api/config/reset", { method: "POST" });
      showToast("Strategy parameters reset to defaults");
      await loadState();
    } catch (err) {
      showToast(`Reset failed: ${err.message}`);
    }
  });

  $("log-filter").addEventListener("change", () => {
    if (currentState) renderAuditLogs(currentState);
  });

  loadState();

  setInterval(() => {
    if (document.visibilityState === "visible" && !cycleBusy) {
      loadState();
    }
  }, 60_000);
})();
