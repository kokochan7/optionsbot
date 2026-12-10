(() => {
  "use strict";

  let currentState = null;
  let toastTimer = null;
  let cycleBusy = false;
  let configDirty = false;

  const $ = (id) => document.getElementById(id);

  function isDark() {
    return document.documentElement.getAttribute("data-theme") === "dark";
  }

  function syncThemeIcon() {
    const icon = $("theme-icon");
    if (icon) icon.textContent = isDark() ? "☀" : "☾";
  }

  function toggleTheme() {
    const nextDark = !isDark();
    if (nextDark) {
      document.documentElement.setAttribute("data-theme", "dark");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    try {
      localStorage.setItem("optionsbot-theme", nextDark ? "dark" : "light");
    } catch {}
    syncThemeIcon();
    if (currentState) renderEquityChart(currentState.equity_curve);
  }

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
    toastTimer = setTimeout(() => el.classList.add("hidden"), 3400);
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

  function fmtAxisTime(iso, sameDay) {
    if (!iso) return "";
    try {
      const d = new Date(iso);
      if (sameDay) {
        return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
      }
      return d.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    } catch {
      return "";
    }
  }

  function renderEquityChart(points) {
    const wrap = $("equity-chart-wrap");
    $("equity-points-label").textContent = `${points.length} snapshot${points.length === 1 ? "" : "s"}`;

    if (!points || points.length === 0) {
      wrap.innerHTML =
        '<div class="empty-state">Run a VRP cycle to start recording equity snapshots.</div>';
      return;
    }

    const dark = isDark();
    const gridStroke = dark ? "rgba(255,255,255,0.08)" : "rgba(0,0,0,0.07)";
    const crossStroke = dark ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.22)";
    const labelColor = dark ? "#8e8e93" : "#86868b";

    const W = 600;
    const H = 205;
    const padL = 62;
    const padR = 16;
    const padT = 14;
    const padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const vals = points.map((p) => Number(p.equity));
    const minRaw = Math.min(...vals);
    const maxRaw = Math.max(...vals);
    const span = Math.max(120, maxRaw - minRaw);
    const minY = minRaw - span * 0.14;
    const maxY = maxRaw + span * 0.14;

    const xFor = (i) =>
      points.length === 1
        ? padL + plotW / 2
        : padL + (i / (points.length - 1)) * plotW;
    const yFor = (v) => padT + (1 - (v - minY) / (maxY - minY)) * plotH;

    const polyPoints = points.map((p, i) => `${xFor(i).toFixed(1)},${yFor(p.equity).toFixed(1)}`).join(" ");
    const first = vals[0];
    const last = vals[vals.length - 1];
    const up = last >= first;
    const lineColor = up ? (dark ? "#30d158" : "#1e7e34") : (dark ? "#ff453a" : "#d70015");
    const gradId = up ? "eqGradUp" : "eqGradDown";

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
          <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="${gridStroke}" stroke-width="1" />
          <text x="${padL - 8}" y="${Number(y) + 4}" text-anchor="end" fill="${labelColor}" font-size="10.5" font-family="ui-monospace, SF Mono, Menlo, monospace">$${Math.round(t).toLocaleString()}</text>
        `;
      })
      .join("");

    // X-axis date/time ticks (start, mid, end)
    const firstDay = String(points[0].ts || "").slice(0, 10);
    const lastDay = String(points[points.length - 1].ts || "").slice(0, 10);
    const sameDay = firstDay === lastDay;
    const xTickIndices =
      points.length === 1
        ? [0]
        : points.length === 2
        ? [0, 1]
        : [0, Math.floor((points.length - 1) / 2), points.length - 1];

    const xAxisHtml = xTickIndices
      .map((idx, pos) => {
        const x = xFor(idx).toFixed(1);
        const anchor = pos === 0 ? "start" : pos === xTickIndices.length - 1 ? "end" : "middle";
        return `<text x="${x}" y="${H - 8}" text-anchor="${anchor}" fill="${labelColor}" font-size="10" font-family="ui-monospace, SF Mono, Menlo, monospace">${escapeHtml(fmtAxisTime(points[idx].ts, sameDay))}</text>`;
      })
      .join("");

    const dotsHtml = points
      .map((p, i) => {
        const cx = xFor(i).toFixed(1);
        const cy = yFor(p.equity).toFixed(1);
        return `<circle cx="${cx}" cy="${cy}" r="${points.length > 35 ? 2 : 2.8}" fill="${lineColor}" />`;
      })
      .join("");

    wrap.innerHTML = `
      <svg id="equity-svg" class="equity-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Account equity curve">
        <defs>
          <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="${lineColor}" stop-opacity="0.22" />
            <stop offset="100%" stop-color="${lineColor}" stop-opacity="0.01" />
          </linearGradient>
        </defs>
        ${gridHtml}
        ${xAxisHtml}
        ${areaPath ? `<path d="${areaPath}" fill="url(#${gradId})" />` : ""}
        ${points.length > 1 ? `<polyline fill="none" stroke="${lineColor}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" points="${polyPoints}" />` : ""}
        ${dotsHtml}
        <line id="eq-crosshair" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="${crossStroke}" stroke-width="1" stroke-dasharray="3 3" style="display:none" />
        <circle id="eq-halo" cx="0" cy="0" r="7" fill="${lineColor}" fill-opacity="0.22" style="display:none" />
        <circle id="eq-active-dot" cx="0" cy="0" r="4" fill="${lineColor}" stroke="${dark ? "#1c1c1e" : "#ffffff"}" stroke-width="1.8" style="display:none" />
        <rect id="eq-hit" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="transparent" style="cursor:crosshair" />
      </svg>
      <div id="eq-tooltip" class="chart-tooltip hidden"></div>
    `;

    const svg = $("equity-svg");
    const hit = $("eq-hit");
    const crosshair = $("eq-crosshair");
    const halo = $("eq-halo");
    const activeDot = $("eq-active-dot");
    const tooltip = $("eq-tooltip");

    function showAtClientX(clientX) {
      const rect = svg.getBoundingClientRect();
      if (rect.width <= 0) return;
      const svgX = ((clientX - rect.left) / rect.width) * W;
      let idx = 0;
      if (points.length > 1) {
        const ratio = Math.max(0, Math.min(1, (svgX - padL) / plotW));
        idx = Math.round(ratio * (points.length - 1));
      }
      const pt = points[idx];
      const px = xFor(idx);
      const py = yFor(pt.equity);
      const diff = Number(pt.equity) - first;
      const diffClass = diff >= 0 ? "pnl-pos" : "pnl-neg";

      crosshair.setAttribute("x1", px.toFixed(1));
      crosshair.setAttribute("x2", px.toFixed(1));
      crosshair.style.display = "";

      halo.setAttribute("cx", px.toFixed(1));
      halo.setAttribute("cy", py.toFixed(1));
      halo.style.display = "";

      activeDot.setAttribute("cx", px.toFixed(1));
      activeDot.setAttribute("cy", py.toFixed(1));
      activeDot.style.display = "";

      tooltip.innerHTML = `
        <div class="chart-tooltip-val">${fmtMoney(pt.equity)} <span class="${diffClass}" style="font-size:11px;font-weight:600">${fmtMoney(diff, true)}</span></div>
        <div class="chart-tooltip-meta">${escapeHtml(fmtTime(pt.ts))}</div>
      `;
      tooltip.classList.remove("hidden");

      const wrapRect = wrap.getBoundingClientRect();
      const leftPx = ((px / W) * rect.width) + (rect.left - wrapRect.left);
      const topPx = ((py / H) * rect.height) + (rect.top - wrapRect.top) - 10;
      const clampedLeft = Math.max(76, Math.min(wrapRect.width - 76, leftPx));
      const clampedTop = Math.max(46, topPx);
      tooltip.style.left = `${clampedLeft}px`;
      tooltip.style.top = `${clampedTop}px`;
    }

    function hideTooltip() {
      crosshair.style.display = "none";
      halo.style.display = "none";
      activeDot.style.display = "none";
      tooltip.classList.add("hidden");
    }

    hit.addEventListener("mousemove", (e) => showAtClientX(e.clientX));
    hit.addEventListener("mouseleave", hideTooltip);
    hit.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches[0]) showAtClientX(e.touches[0].clientX);
      },
      { passive: true }
    );
    hit.addEventListener(
      "touchmove",
      (e) => {
        if (e.touches[0]) showAtClientX(e.touches[0].clientX);
      },
      { passive: true }
    );
    hit.addEventListener("touchend", hideTooltip);
  }

  function renderVrpScanner(state) {
    $("vrp-filter-label").textContent = `Min VRP ${fmtPct(state.config.min_vrp_edge, 1)} · IVR ≥ ${state.config.min_iv_rank}`;
    const histBadge = $("vrp-history-badge");
    if (histBadge) {
      histBadge.textContent = `${state.stats.vrp_history_rows || 0} logged`;
    }
    const body = $("vrp-table-body");
    if (!state.underlyings || state.underlyings.length === 0) {
      body.innerHTML = '<tr><td colspan="7" class="empty-cell">No underlyings configured.</td></tr>';
      return;
    }
    body.innerHTML = state.underlyings
      .map((u) => {
        const edgeClass = u.vrp_edge >= state.config.min_vrp_edge ? "pnl-pos" : "";
        const badge = u.eligible
          ? '<span class="pill pill-positive">ELIGIBLE</span>'
          : `<span class="pill pill-neutral" title="${escapeHtml(u.reason)}">SKIP</span>`;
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
        '<tr><td colspan="10" class="empty-cell">No active spreads. Bot checks automatically every 5 min during market hours.</td></tr>';
      return;
    }

    const simOffsetDays =
      state.broker_mode === "simulator" ? Number(state.account.sim_day_offset || 0) : 0;
    const refNowMs = Date.now() + simOffsetDays * 86_400_000;
    const tpTargetPct = Math.max(1, Number(state.config.take_profit_pct || 0.5) * 100);
    const slTargetPct = Math.max(10, Number(state.config.stop_loss_multiple || 2.0) * 100);
    const manageDte = Number(state.config.manage_dte || 21);

    body.innerHTML = active
      .map((s) => {
        const pnlPct =
          s.entry_credit > 0
            ? ((s.entry_credit - s.current_mark) / s.entry_credit) * 100
            : 0;
        const pnlClass = s.unrealized_pnl >= 0 ? "pnl-pos" : "pnl-neg";
        const expMs = Date.parse(`${s.expiration}T20:00:00Z`);
        const dte = Number.isFinite(expMs)
          ? Math.max(0, Math.round((expMs - refNowMs) / 86_400_000))
          : null;
        const dtePillClass =
          dte === null
            ? "pill-neutral"
            : dte <= 5
            ? "pill-negative"
            : dte <= manageDte + 3
            ? "pill-warn"
            : "pill-neutral";
        const dteBadge =
          dte !== null
            ? `<span class="pill ${dtePillClass}" title="Days to expiration (auto-manage at ${manageDte} DTE)">${dte}d</span>`
            : "";

        const progressRatio =
          pnlPct >= 0
            ? Math.min(100, Math.max(0, (pnlPct / tpTargetPct) * 100))
            : Math.min(100, Math.max(0, (Math.abs(pnlPct) / slTargetPct) * 100));
        const barTitle =
          pnlPct >= 0
            ? `${Math.round(progressRatio)}% of ${tpTargetPct.toFixed(0)}% take-profit target`
            : `${Math.round(progressRatio)}% toward ${slTargetPct.toFixed(0)}% stop-loss`;

        const w = workingBySpread.get(s.id);
        let statusBadge = '<span class="pill pill-positive">OPEN</span>';
        if (s.status === "pending_open") {
          statusBadge = `<span class="pill pill-warn">WORKING ${w ? `(${w.walk_attempts}w)` : ""}</span>`;
        } else if (s.status === "pending_close") {
          statusBadge = `<span class="pill pill-info">CLOSING ${w ? `(${w.walk_attempts}w)` : ""}</span>`;
        }

        const actionBtn =
          s.status === "open"
            ? `<button class="btn btn-secondary btn-xs" data-close-spread="${escapeHtml(s.id)}" type="button">Close</button>`
            : '<span class="card-sub">--</span>';

        return `
          <tr>
            <td class="mono"><strong>${escapeHtml(spreadLabel(s))}</strong></td>
            <td class="mono"><span class="exp-cell">${escapeHtml(s.expiration)}${dteBadge}</span></td>
            <td class="num">${s.quantity}</td>
            <td class="num">$${Number(s.entry_credit).toFixed(2)}</td>
            <td class="num">$${Number(s.current_mark).toFixed(2)}</td>
            <td class="num">
              <div class="pnl-cell" title="${escapeHtml(barTitle)}">
                <span class="${pnlClass}">${fmtMoney(s.unrealized_pnl, true)} (${pnlPct >= 0 ? "+" : ""}${pnlPct.toFixed(0)}%)</span>
                <div class="tp-track"><div class="tp-fill ${pnlPct >= 0 ? "tp-pos" : "tp-neg"}" style="width:${progressRatio.toFixed(0)}%"></div></div>
              </div>
            </td>
            <td class="num">${fmtMoney(s.max_loss)}</td>
            <td class="num hide-sm">Δ ${Number(s.net_delta).toFixed(1)} / Θ ${Number(s.net_theta).toFixed(1)}</td>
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
            <td class="mono">${fmtTime(s.closed_at)}</td>
            <td class="mono"><strong>${escapeHtml(spreadLabel(s))}</strong></td>
            <td class="num">${s.quantity}</td>
            <td class="num">$${Number(s.entry_credit).toFixed(2)}</td>
            <td class="num">$${Number(s.current_mark).toFixed(2)}</td>
            <td class="num ${pnlClass}">${fmtMoney(s.realized_pnl, true)}</td>
            <td class="num hide-sm">${fmtPct(vrp, 1, true)}</td>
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
    $("cfg-max-eq-spreads").value = cfg.max_equity_spreads;
    $("cfg-max-risk-pct").value = cfg.max_risk_per_trade_pct;
    $("cfg-max-bp-pct").value = cfg.max_buying_power_pct;
    $("cfg-daily-loss").value = cfg.daily_loss_limit_pct;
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
      if (lvl === "TRADE") return "pill-positive";
      if (lvl === "RISK" || lvl === "ERROR") return "pill-negative";
      if (lvl === "WARN") return "pill-warn";
      return "pill-neutral";
    };
    list.innerHTML = logs
      .map(
        (l) => `
      <div class="log-item">
        <div class="log-meta">
          <span class="pill ${levelTag(l.level)}">${escapeHtml(l.level)}</span>
          <span class="mono card-sub">${escapeHtml(l.category)}</span>
          <span class="mono card-sub">${fmtTime(l.ts)}</span>
        </div>
        <div class="log-msg">${escapeHtml(l.message)}</div>
      </div>`
      )
      .join("");
  }

  function renderChecklist(state) {
    const isLive = state.broker_mode === "tradier_live" || state.broker_mode === "alpaca_live";
    const items = [
      { label: "Cloudflare D1 Database", ok: true, text: "CONNECTED" },
      { label: "VRP History Logged", ok: true, text: `${state.stats.vrp_history_rows || 0} ROWS` },
      { label: "Broker Mode", ok: !isLive, text: state.broker_mode.toUpperCase().replaceAll("_", " ") },
      { label: "Live Safety Lock", ok: !state.allow_live_trading, text: state.allow_live_trading ? "UNLOCKED" : "LOCKED" },
      {
        label: "Cloudflare Zero Trust",
        ok: state.auth_status.cf_access_enabled,
        text: state.auth_status.cf_access_enabled
          ? state.auth_status.cf_access_email || "PROTECTED"
          : "NOT DETECTED",
      },
      { label: "Cron Schedule", ok: true, text: "EVERY 5M M-F" },
    ];

    $("checklist-items").innerHTML = items
      .map(
        (it) => `
      <li>
        <span>${escapeHtml(it.label)}</span>
        <span class="pill ${it.ok ? "pill-positive" : "pill-warn"}">${escapeHtml(it.text)}</span>
      </li>`
      )
      .join("");
  }

  function renderAll(state) {
    currentState = state;
    const isSim = state.broker_mode === "simulator";
    const isLive = state.broker_mode === "tradier_live" || state.broker_mode === "alpaca_live";

    const modeBadge = $("broker-mode-badge");
    modeBadge.textContent = state.broker_mode.toUpperCase().replaceAll("_", " ");
    modeBadge.className = `pill ${isLive ? "pill-negative" : isSim ? "pill-warn" : "pill-info"}`;

    const clockBadge = $("market-clock-badge");
    clockBadge.textContent = state.market_clock.is_open ? "OPEN" : state.market_clock.state.toUpperCase();
    clockBadge.className = `pill ${state.market_clock.is_open ? "pill-positive" : "pill-neutral"}`;

    const simDayBadge = $("sim-day-badge");
    const simStepBtn = $("btn-sim-step");
    const simResetBlock = $("sim-reset-block");
    if (isSim) {
      simDayBadge.textContent = `DAY +${state.account.sim_day_offset || 0}`;
      simDayBadge.classList.remove("hidden");
      simStepBtn.classList.remove("hidden");
      simResetBlock.classList.remove("hidden");
    } else {
      simDayBadge.classList.add("hidden");
      simStepBtn.classList.add("hidden");
      simResetBlock.classList.add("hidden");
    }

    const ksBtn = $("btn-kill-switch");
    const banner = $("banner-alert");
    if (state.config.bot_enabled) {
      ksBtn.textContent = "Pause";
      ksBtn.className = "btn btn-danger";
      ksBtn.setAttribute("aria-pressed", "false");
      if (!state.auth_status.cf_access_enabled && isLive) {
        banner.textContent =
          "Warning: Live broker mode is active without Cloudflare Access Zero Trust detected.";
        banner.className = "banner banner-risk";
      } else {
        banner.className = "banner hidden";
      }
    } else {
      ksBtn.textContent = "Resume";
      ksBtn.className = "btn btn-positive";
      ksBtn.setAttribute("aria-pressed", "true");
      banner.textContent =
        "KILL SWITCH ENGAGED — Automated entries paused. Open spreads remain monitored for exits.";
      banner.className = "banner banner-risk";
    }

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
    $("kpi-bp-dollars").textContent = `${fmtMoney(state.account.buying_power_used)} / ${fmtMoney(bpCapDollars)}`;

    const g = state.portfolio_greeks;
    $("kpi-theta").textContent = `Θ ${g.net_theta >= 0 ? "+" : ""}$${g.net_theta.toFixed(1)}/d`;
    $("kpi-greeks-sub").textContent = `Δ ${g.net_delta.toFixed(1)} · ν ${g.net_vega.toFixed(1)} · Γ ${g.net_gamma.toFixed(2)}`;

    $("kpi-spreads").textContent = `${state.stats.open_spreads} / ${state.config.max_open_spreads}`;
    const wr = state.stats.win_rate === null ? "--" : `${(state.stats.win_rate * 100).toFixed(0)}%`;
    $("kpi-winrate").textContent = `Win ${wr} · ${state.stats.working_orders} working`;

    renderEquityChart(state.equity_curve);
    renderVrpScanner(state);
    renderActiveSpreads(state);
    renderClosedLedger(state);
    const formEl = $("config-form");
    const isEditingForm = formEl && formEl.contains(document.activeElement);
    if (!configDirty && !isEditingForm) {
      renderConfigForm(state.config);
    }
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

  function setCycleBusy(busy) {
    cycleBusy = busy;
    $("btn-run-cycle").disabled = busy;
    $("btn-sim-step").disabled = busy;
  }

  // Segmented control navigation
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".seg-btn").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      document.querySelectorAll(".panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      $(btn.dataset.panel).classList.add("active");
    });
  });

  $("btn-theme").addEventListener("click", toggleTheme);

  $("btn-refresh").addEventListener("click", () => {
    loadState().then(() => showToast("Refreshed from D1"));
  });

  $("btn-run-cycle").addEventListener("click", async () => {
    if (cycleBusy) return;
    setCycleBusy(true);
    try {
      const res = await api("/api/run-cycle", { method: "POST", body: JSON.stringify({}) });
      const r = res.report;
      showToast(
        `Cycle: ${r.positions_opened} opened, ${r.positions_closed} closed, ${r.orders_walked} walked`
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
        `+1 Day: ${r.positions_opened} opened, ${r.positions_closed} closed, ${r.orders_filled} filled`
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
      showToast(nextEnabled ? "Bot resumed" : "Kill Switch engaged");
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
      showToast(`Paused & initiated close on ${res.closed_initiated} spread(s).`);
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

  $("config-form").addEventListener("input", () => {
    configDirty = true;
  });
  $("config-form").addEventListener("change", () => {
    configDirty = true;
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
      max_equity_spreads: Number($("cfg-max-eq-spreads").value),
      max_risk_per_trade_pct: Number($("cfg-max-risk-pct").value),
      max_buying_power_pct: Number($("cfg-max-bp-pct").value),
      daily_loss_limit_pct: Number($("cfg-daily-loss").value),
      kelly_fraction: Number($("cfg-kelly").value),
      order_walk_step: Number($("cfg-walk-step").value),
      max_walk_attempts: Number($("cfg-walk-max").value),
    };

    try {
      await api("/api/config", { method: "POST", body: JSON.stringify(payload) });
      configDirty = false;
      showToast("Strategy parameters saved");
      await loadState();
    } catch (err) {
      showToast(`Save failed: ${err.message}`);
    }
  });

  $("btn-reset-config").addEventListener("click", async () => {
    if (!confirm("Reset all VRP strategy parameters back to original defaults?")) return;
    try {
      await api("/api/config/reset", { method: "POST" });
      configDirty = false;
      showToast("Parameters reset to defaults");
      await loadState();
    } catch (err) {
      showToast(`Reset failed: ${err.message}`);
    }
  });

  $("log-filter").addEventListener("change", () => {
    if (currentState) renderAuditLogs(currentState);
  });

  syncThemeIcon();
  loadState();

  setInterval(() => {
    if (document.visibilityState === "visible" && !cycleBusy) {
      loadState();
    }
  }, 60_000);
})();
