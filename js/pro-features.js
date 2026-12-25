/**
 * Delta Trading Journal - Pro Workstation Suite (v4.3.0)
 * 1. Data Freshness & Kill-Switch Status Pill (visibility-aware polling)
 * 2. Command Palette (Ctrl+K / Cmd+K)
 * 3. Pre-Trade Interactive Checklist (enforces NO_ASIA, RVOL/ADX, 1:3 R:R, 2% risk)
 * 4. Behavioral Edge & Tilt Cost Calculator (INR cost of behavioral leaks)
 * 5. Backtest vs. Live Drift Monitor (adaptive_engine.json vs. 6-strategy ensemble)
 */
(function () {
  const esc = (s) => (window.DeltaUtils ? window.DeltaUtils.escapeHtml(s) : String(s || ''));
  const formatINR = (val) => {
    const num = Math.round(Number(val) || 0);
    return (num < 0 ? '-₹' : '₹') + Math.abs(num).toLocaleString('en-IN');
  };

  let lastHealth = { ok: false, ageMin: null, label: 'Checking…', details: [], errors: 0 };
  let healthPoller = null;

  // Backtest expectation anchors for our verified 6-strategy ensemble (OPT_12H | Raw 1:3 | NO_ASIA | 2% risk)
  const ENSEMBLE_EXPECT = {
    BTC: { name: 'SUPERTREND + ATR_THRUST', wr: 36.2, pf: 1.15, tpd: 1.61 },
    ETH: { name: 'MACD + ATR_THRUST', wr: 35.2, pf: 1.40, tpd: 1.35 },
    XAUT: { name: 'LIQ_SWEEP_REV + ZSCORE_MR_2', wr: 35.2, pf: 1.45, tpd: 1.10 },
  };

  function parseTs(val) {
    if (!val) return null;
    const str = String(val).replace(' ', 'T').replace(' UTC', 'Z');
    const ms = Date.parse(str);
    return Number.isNaN(ms) ? null : ms;
  }

  async function checkFeedFreshness() {
    const feeds = [
      { label: 'Journal', url: './data/manifest_data.json', field: 'generated_at' },
      { label: 'Kronos 4H', url: './data/kronos_forecast.json', field: 'updated_at' },
      { label: 'Macro', url: './data/macro_feed.json', field: 'updated_at' },
      { label: 'Adaptive', url: './data/adaptive_engine.json', field: 'updated_at' },
    ];
    const details = [];
    let oldestAgeMin = null;
    for (const f of feeds) {
      try {
        const res = await fetch(f.url + '?t=' + Date.now(), { cache: 'no-store' });
        if (!res.ok) {
          details.push({ label: f.label, ageMin: null, ok: false });
          continue;
        }
        const json = await res.json();
        const ms = parseTs(json && (json[f.field] || json.generated_at || json.updated_at));
        const ageMin = ms ? Math.max(0, (Date.now() - ms) / 60000) : null;
        if (ageMin !== null && (oldestAgeMin === null || ageMin > oldestAgeMin)) {
          oldestAgeMin = ageMin;
        }
        details.push({ label: f.label, ageMin, ok: true });
      } catch (err) {
        if (window.DeltaLog) window.DeltaLog.warn('Freshness', `${f.label} check failed`, err && err.message);
        details.push({ label: f.label, ageMin: null, ok: false });
      }
    }
    const errs = window.DeltaLog ? window.DeltaLog.getLogs(200).filter((l) => l.level === 'error').length : 0;
    const failedCount = details.filter((d) => !d.ok).length;
    lastHealth = {
      ok: failedCount === 0 && oldestAgeMin !== null && oldestAgeMin < 180,
      ageMin: oldestAgeMin,
      details,
      errors: errs,
      failedCount,
    };
    renderStatusPill();
  }

  function renderStatusPill() {
    let pill = document.getElementById('dtjProStatusPill');
    if (!pill) {
      pill = document.createElement('button');
      pill.id = 'dtjProStatusPill';
      pill.type = 'button';
      pill.title = 'Open Command Palette (Ctrl+K) — System Health & Pro Tools';
      pill.className = 'fixed bottom-16 sm:bottom-4 right-3 z-40 px-2.5 py-1.5 rounded-full border text-[10px] font-mono font-bold flex items-center gap-1.5 shadow-lg backdrop-blur transition-all hover:scale-105 cursor-pointer bg-slate-900/90 border-slate-700 text-slate-200';
      pill.addEventListener('click', openCommandPalette);
      document.body.appendChild(pill);
    }
    const a = lastHealth.ageMin;
    let dot = 'bg-slate-400';
    let txt = 'PRO · ⌘K';
    if (lastHealth.failedCount > 0) {
      dot = 'bg-rose-500';
      txt = `DEGRADED (${lastHealth.failedCount}) · ⌘K`;
    } else if (a !== null) {
      if (a <= 15) {
        dot = 'bg-emerald-400';
        txt = `LIVE ${Math.round(a)}m · ⌘K`;
      } else if (a <= 180) {
        dot = 'bg-amber-400';
        txt = `AGE ${Math.round(a)}m · ⌘K`;
      } else {
        dot = 'bg-rose-500';
        const hrs = Math.round(a / 60);
        txt = `STALE ${hrs}h · ⌘K`;
      }
    }
    const errBadge = lastHealth.errors > 0 ? ` <span class="text-rose-400">(${lastHealth.errors}!)</span>` : '';
    pill.innerHTML = `<span class="w-2 h-2 rounded-full ${dot}"></span><span>${esc(txt)}</span>${errBadge}`;
  }

  function closeModal() {
    const el = document.getElementById('dtjProModalBackdrop');
    if (el) el.remove();
  }

  function showModal(title, bodyHtml) {
    closeModal();
    const wrap = document.createElement('div');
    wrap.id = 'dtjProModalBackdrop';
    wrap.className = 'fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4';
    wrap.addEventListener('click', (e) => {
      if (e.target === wrap) closeModal();
    });
    wrap.innerHTML = `
      <div class="w-full max-w-lg rounded-2xl bg-[#0f1623] border border-slate-700/80 shadow-2xl overflow-hidden text-slate-100">
        <div class="flex items-center justify-between px-4 py-3 border-b border-slate-800">
          <h3 class="text-sm font-bold tracking-wide text-white">${esc(title)}</h3>
          <button type="button" id="dtjProModalClose" class="text-slate-400 hover:text-white text-xs px-2 py-1 rounded-lg bg-slate-800/80">ESC</button>
        </div>
        <div class="p-4 max-h-[75vh] overflow-y-auto text-xs space-y-3">${bodyHtml}</div>
      </div>
    `;
    document.body.appendChild(wrap);
    const closeBtn = document.getElementById('dtjProModalClose');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
  }

  function openChecklistModal() {
    const items = [
      'Outside Asia chop window (NOT 05:30–13:30 IST)',
      'Volume / Trend confirmed (RVOL ≥ 1.2 or ADX ≥ 20)',
      'Using 12h ATM option aligned with asset ensemble setup',
      'Asymmetric Raw 1:3 R:R (NO premature breakeven stop)',
      'Position risk strictly ≤ 2.0% of equity (max 30% premium)',
    ];
    const html = `
      <p class="text-slate-400">Complete this 10-second gate before placing any live intraday option trade:</p>
      <div class="space-y-2">
        ${items
          .map(
            (text, idx) => `
          <label class="flex items-start gap-2.5 p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 cursor-pointer hover:border-indigo-500/50">
            <input type="checkbox" class="dtj-chk mt-0.5 accent-emerald-500" data-idx="${idx}" />
            <span class="text-slate-200">${esc(text)}</span>
          </label>`
          )
          .join('')}
      </div>
      <div id="dtjChkVerdict" class="p-2.5 rounded-xl text-center font-mono font-bold bg-rose-500/10 border border-rose-500/30 text-rose-300">
        0 / ${items.length} — HOLD. Do NOT enter yet.
      </div>
    `;
    showModal('Pre-Trade Execution Checklist (Ensemble 2%)', html);
    const boxes = [...document.querySelectorAll('.dtj-chk')];
    const verdict = document.getElementById('dtjChkVerdict');
    boxes.forEach((b) =>
      b.addEventListener('change', () => {
        const done = boxes.filter((x) => x.checked).length;
        if (done === items.length) {
          verdict.className = 'p-2.5 rounded-xl text-center font-mono font-bold bg-emerald-500/15 border border-emerald-500/40 text-emerald-300';
          verdict.textContent = `${done} / ${items.length} — CLEARED. Execute with discipline.`;
        } else {
          verdict.className = 'p-2.5 rounded-xl text-center font-mono font-bold bg-rose-500/10 border border-rose-500/30 text-rose-300';
          verdict.textContent = `${done} / ${items.length} — HOLD. Do NOT enter yet.`;
        }
      })
    );
  }

  function openTiltCostModal() {
    const trades = window.DeltaDB && window.DeltaDB.getTrades ? window.DeltaDB.getTrades() : [];
    const leakTags = ['FOMO / Chasing', 'Revenge / Tilt', 'Theta Trap (Held Too Long)', 'Cut Winner Too Early'];
    const buckets = {};
    leakTags.forEach((t) => (buckets[t] = { count: 0, pnl: 0 }));
    let chopCount = 0;
    let chopPnl = 0;
    let totalLeakLoss = 0;

    trades.forEach((tr) => {
      const net = Number(tr.net_pnl ?? tr.netPnlInr ?? tr.net_pnl_inr ?? tr.netPnl ?? 0) || 0;
      const tags = Array.isArray(tr.tags) ? tr.tags : [];
      let matchedLeak = false;
      tags.forEach((tg) => {
        if (buckets[tg]) {
          buckets[tg].count += 1;
          buckets[tg].pnl += net;
          matchedLeak = true;
        }
      });
      // Count each trade at most once in total leak cost (even if tagged with multiple leaks)
      if (matchedLeak && net < 0) {
        totalLeakLoss += net;
      }
      const dt = new Date(tr.sortTime || tr.entryTime || tr.closedAt || 0);
      if (!Number.isNaN(dt.getTime())) {
        const istHr = (dt.getUTCHours() + 5 + (dt.getUTCMinutes() + 30) / 60) % 24;
        if (istHr >= 5.5 && istHr < 13.5) {
          chopCount += 1;
          chopPnl += net;
        }
      }
    });
    const rows = leakTags
      .map((t) => {
        const b = buckets[t];
        const cls = b.pnl < 0 ? 'text-rose-400' : b.pnl > 0 ? 'text-emerald-400' : 'text-slate-400';
        return `<div class="flex items-center justify-between p-2 rounded-lg bg-slate-900/70 border border-slate-800">
          <span>${esc(t)} <span class="text-slate-500 font-mono">(${b.count})</span></span>
          <span class="font-mono font-bold ${cls}">${esc(formatINR(b.pnl))}</span>
        </div>`;
      })
      .join('');

    const html = `
      <div class="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between">
        <span class="text-amber-200 font-semibold">Total Behavioral Leak Cost</span>
        <span class="font-mono font-bold text-amber-300 text-sm">${esc(formatINR(totalLeakLoss))}</span>
      </div>
      <div class="space-y-1.5">${rows}</div>
      <div class="flex items-center justify-between p-2.5 rounded-lg bg-slate-900/70 border border-slate-800">
        <span>Asia Chop Window (05:30–13:30 IST) <span class="text-slate-500 font-mono">(${chopCount} trades)</span></span>
        <span class="font-mono font-bold ${chopPnl < 0 ? 'text-rose-400' : 'text-emerald-400'}">${esc(formatINR(chopPnl))}</span>
      </div>
      <p class="text-[11px] text-slate-400">Computed locally from ${trades.length} journal trades. Tag trades with leak presets to track progress over time.</p>
    `;
    showModal('Behavioral Edge & Tilt Cost Calculator', html);
  }

  async function openDriftMonitorModal() {
    let adapt = null;
    try {
      const res = await fetch('./data/adaptive_engine.json?t=' + Date.now(), { cache: 'no-store' });
      if (res.ok) adapt = await res.json();
    } catch (err) {
      if (window.DeltaLog) window.DeltaLog.warn('DriftMonitor', 'Failed to load adaptive_engine.json', err && err.message);
    }
    const unavailable = !adapt || !adapt.stats;
    const stats = (adapt && adapt.stats) || {};
    const tot = Number(stats.total_reviewed || 0);
    const wins = Number(stats.wins || 0);
    const losses = Number(stats.losses || 0);
    const timeouts = Number(stats.timeouts || 0);
    const liveWr = tot > 0 ? ((wins / tot) * 100).toFixed(1) : '0.0';
    const decay = !unavailable && tot >= 15 && Number(liveWr) < 28.0;

    const rows = Object.entries(ENSEMBLE_EXPECT)
      .map(
        ([asset, ex]) => `
        <div class="p-2.5 rounded-xl bg-slate-900/80 border border-slate-800 flex items-center justify-between">
          <div>
            <div class="font-bold text-white">${esc(asset)} <span class="text-[10px] font-mono text-indigo-300">${esc(ex.name)}</span></div>
            <div class="text-[10px] text-slate-400 font-mono">Target: ${ex.tpd}/d · 1:3 R:R · 2% risk</div>
          </div>
          <div class="text-right font-mono">
            <div class="text-emerald-300 font-bold">WR ${ex.wr}%</div>
            <div class="text-[10px] text-slate-400">PF ${ex.pf.toFixed(2)}</div>
          </div>
        </div>`
      )
      .join('');

    const statusCls = unavailable
      ? 'bg-amber-500/15 border-amber-500/40 text-amber-200'
      : decay
      ? 'bg-rose-500/15 border-rose-500/40 text-rose-200'
      : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200';
    const statusTitle = unavailable
      ? '⚠️ Drift Data Unavailable'
      : decay
      ? '⚠️ Edge Decay Alert'
      : '✅ Tracking Within Expected Bounds';
    const statusBody = unavailable
      ? 'Could not load data/adaptive_engine.json. Retry when online.'
      : `Live Reviewed: ${tot} (W:${wins} / L:${losses} / T:${timeouts}) · Win Rate: ${liveWr}%`;

    const html = `
      <div class="p-3 rounded-xl border ${statusCls}">
        <div class="font-bold">${statusTitle}</div>
        <div class="font-mono text-[11px] mt-0.5">${statusBody}</div>
      </div>
      <div class="space-y-2">${rows}</div>
      <p class="text-[11px] text-slate-400">Benchmark: 90d walk-forward 6-strategy ensemble (+₹5,16,721 vs −₹66,410 old baseline on ₹3L pool).</p>
    `;
    showModal('Backtest vs. Live Drift Monitor', html);
  }

  function exportDiagnostics() {
    const data = window.DeltaLog ? window.DeltaLog.exportLogsJson() : '{}';
    const blob = new Blob([data], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `dtj_diagnostics_${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    closeModal();
  }

  function openCommandPalette() {
    const feedRows = lastHealth.details
      .map((d) => {
        const txt = d.ageMin === null ? 'offline' : d.ageMin < 60 ? `${Math.round(d.ageMin)}m ago` : `${(d.ageMin / 60).toFixed(1)}h ago`;
        const col = !d.ok ? 'text-rose-400' : d.ageMin <= 15 ? 'text-emerald-400' : d.ageMin <= 180 ? 'text-amber-400' : 'text-rose-400';
        return `<span class="px-2 py-0.5 rounded bg-slate-900 border border-slate-800 font-mono text-[10px]">${esc(d.label)}: <strong class="${col}">${esc(txt)}</strong></span>`;
      })
      .join(' ');

    const actions = [
      { id: 'checklist', label: 'Pre-Trade Execution Checklist (2% Ensemble Gate)', fn: openChecklistModal },
      { id: 'tilt', label: 'Behavioral Edge & Tilt Cost Calculator (₹)', fn: openTiltCostModal },
      { id: 'drift', label: 'Backtest vs. Live Drift Monitor', fn: openDriftMonitorModal },
      { id: 'insights', label: 'Go to Delta Insights', fn: () => { closeModal(); if (window.DeltaApp) window.DeltaApp.switchMainTab('INSIGHTS'); } },
      { id: 'btc', label: 'Go to BTC Chart & Ensemble', fn: () => { closeModal(); if (window.DeltaApp) window.DeltaApp.switchMainTab('BTC'); } },
      { id: 'eth', label: 'Go to ETH Chart & Ensemble', fn: () => { closeModal(); if (window.DeltaApp) window.DeltaApp.switchMainTab('ETH'); } },
      { id: 'xaut', label: 'Go to XAUT Gold Chart & Ensemble', fn: () => { closeModal(); if (window.DeltaApp) window.DeltaApp.switchMainTab('XAUT'); } },
      { id: 'popout', label: 'Open Full-Screen Chart (chart.html)', fn: () => { window.location.href = 'chart.html'; } },
      { id: 'diag', label: 'Export Diagnostics Log JSON', fn: exportDiagnostics },
    ];

    const html = `
      <div class="flex flex-wrap gap-1.5 pb-2 border-b border-slate-800">${feedRows || '<span class="text-slate-500">Checking feeds…</span>'}</div>
      <input id="dtjCmdSearch" type="text" placeholder="Type a command or asset…" class="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-xs text-white focus:outline-none focus:border-indigo-500" />
      <div id="dtjCmdList" class="space-y-1.5 pt-1">
        ${actions
          .map(
            (ac) => `<button type="button" data-cmd="${esc(ac.id)}" class="dtj-cmd-btn w-full text-left px-3 py-2 rounded-xl bg-slate-900/70 hover:bg-indigo-600/25 border border-slate-800 hover:border-indigo-500/40 text-slate-200 transition-colors">${esc(ac.label)}</button>`
          )
          .join('')}
      </div>
    `;
    showModal('Command Palette · System Health', html);

    const search = document.getElementById('dtjCmdSearch');
    const btns = [...document.querySelectorAll('.dtj-cmd-btn')];
    btns.forEach((btn) => {
      const target = actions.find((x) => x.id === btn.dataset.cmd);
      btn.addEventListener('click', () => target && target.fn());
    });
    if (search) {
      search.focus();
      search.addEventListener('input', () => {
        const q = search.value.trim().toLowerCase();
        btns.forEach((btn) => {
          btn.style.display = btn.textContent.toLowerCase().includes(q) ? '' : 'none';
        });
      });
    }
  }

  function init() {
    renderStatusPill();
    checkFeedFreshness();
    if (window.DeltaUtils && window.DeltaUtils.createSmartInterval) {
      healthPoller = window.DeltaUtils.createSmartInterval(checkFeedFreshness, 60000, {
        name: 'proFreshness',
        runOnVisible: true,
      });
    }
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openCommandPalette();
      } else if (e.key === 'Escape') {
        closeModal();
      }
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.DeltaPro = {
    openCommandPalette,
    openChecklistModal,
    openTiltCostModal,
    openDriftMonitorModal,
    checkFeedFreshness,
    getHealth: () => ({ ...lastHealth }),
  };
})();
