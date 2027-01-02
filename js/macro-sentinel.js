/**
 * Delta Trading Journal - Macro Sentinel & Economic Calendar Terminal
 * Fast first-party feed (data/macro_feed.json + Firestore GP_DTJ_settings/macro_feed)
 * with live IST Clock, Market Sessions, Hero Event Countdown, Upcoming/Past 15m Impact,
 * and scannable Crypto + Macro Market Wire.
 */

window.DeltaMacroSentinel = (function() {
  let currentCatalysts = [];
  let macroFeedData = {
    generated_at: null,
    generated_ts: 0,
    upcoming: [],
    past: [],
    wire: { crypto: [], macro: [] }
  };
  let lastScanTime = 0;
  let isScanning = false;
  let activeCatalystTab = 'UPCOMING'; // 'UPCOMING' | 'PAST' | 'WIRE'
  let liveClockTimer = null;

  const HIGH_IMPACT_DICTIONARY = [
    { keyword: 'fomc', category: 'Fed Rate Decision', bias: 'NEUTRAL', score: 10 },
    { keyword: 'federal reserve', category: 'Federal Reserve', bias: 'NEUTRAL', score: 9 },
    { keyword: 'interest rate', category: 'Interest Rate Policy', bias: 'NEUTRAL', score: 10 },
    { keyword: 'powell', category: 'Fed Chair Speech', bias: 'NEUTRAL', score: 9 },
    { keyword: 'cpi', category: 'US Inflation (CPI)', bias: 'NEUTRAL', score: 10 },
    { keyword: 'pce', category: 'US Inflation (PCE)', bias: 'NEUTRAL', score: 9 },
    { keyword: 'nonfarm', category: 'US Jobs (NFP)', bias: 'NEUTRAL', score: 9 },
    { keyword: 'nfp', category: 'US Jobs (NFP)', bias: 'NEUTRAL', score: 9 },
    { keyword: 'etf inflow', category: 'Institutional ETF Flow', bias: 'BULLISH', score: 9 },
    { keyword: 'etf outflow', category: 'Institutional ETF Flow', bias: 'BEARISH', score: 9 },
    { keyword: 'sec ', category: 'SEC Regulatory', bias: 'NEUTRAL', score: 8 },
    { keyword: 'hack', category: 'Exchange Security', bias: 'BEARISH', score: 10 },
    { keyword: 'exploit', category: 'Protocol Exploit', bias: 'BEARISH', score: 9 },
    { keyword: 'war', category: 'Geopolitical Escalation', bias: 'BEARISH', score: 9 },
    { keyword: 'tariff', category: 'Global Trade Tariff', bias: 'BEARISH', score: 8 },
    { keyword: 'rally', category: 'Market Momentum', bias: 'BULLISH', score: 7 },
    { keyword: 'surge', category: 'Market Momentum', bias: 'BULLISH', score: 7 },
    { keyword: 'crash', category: 'Market Selloff', bias: 'BEARISH', score: 8 },
    { keyword: 'plunge', category: 'Market Selloff', bias: 'BEARISH', score: 8 },
    { keyword: 'liquidation', category: 'Leverage Flush', bias: 'BEARISH', score: 7 }
  ];

  const BULLISH_WORDS = ['surge', 'rally', 'inflow', 'approve', 'cut', 'dovish', 'breakout', 'accumulate', 'record high', 'bullish'];
  const BEARISH_WORDS = ['crash', 'plunge', 'hack', 'ban', 'sue', 'outflow', 'hike', 'hawkish', 'liquidation', 'selloff', 'war', 'tariff'];

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(url) {
    const u = String(url || '').trim();
    return (u.startsWith('https://') || u.startsWith('http://')) ? u : '#';
  }

  function scoreHeadline(title, url, source, ts) {
    const lower = (title || '').toLowerCase();
    let bestMatch = null;
    for (const entry of HIGH_IMPACT_DICTIONARY) {
      if (lower.includes(entry.keyword)) {
        if (!bestMatch || entry.score > bestMatch.score) bestMatch = entry;
      }
    }
    if (!bestMatch) return null;

    let bias = bestMatch.bias;
    if (bias === 'NEUTRAL') {
      const bullHits = BULLISH_WORDS.filter(w => lower.includes(w)).length;
      const bearHits = BEARISH_WORDS.filter(w => lower.includes(w)).length;
      if (bullHits > bearHits) bias = 'BULLISH';
      else if (bearHits > bullHits) bias = 'BEARISH';
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec - (ts || nowSec) > 86400) return null;

    return {
      title,
      link: safeUrl(url),
      source: source || 'Wire',
      category: bestMatch.category,
      bias,
      impactScore: bestMatch.score,
      pubTs: ts || nowSec,
      timeAgoStr: formatRelativeAge(ts || nowSec),
      optionsAdvisory: bias === 'BULLISH'
        ? 'CALL Bias: Look for 15m Sweep + BOS confirmation'
        : (bias === 'BEARISH' ? 'PUT Bias: Watch for resistance rejection / breakdown' : 'High Volatility: Wait for 15m post-news structure')
    };
  }

  function formatRelativeAge(tsSec) {
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - (tsSec || 0));
    if (diff < 60) return `${diff}s`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
    return `${Math.floor(diff / 86400)}d`;
  }

  function getIstParts(nowDate = new Date()) {
    const istMs = nowDate.getTime() + (5.5 * 3600 * 1000);
    const d = new Date(istMs);
    return {
      dayOfWeek: d.getUTCDay(),
      hours: d.getUTCHours(),
      minutes: d.getUTCMinutes(),
      seconds: d.getUTCSeconds(),
      totalMinutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
      clockStr: nowDate.toLocaleTimeString('en-US', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
      }),
      dateStr: nowDate.toLocaleDateString('en-US', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
        day: 'numeric',
        month: 'short'
      }).toUpperCase()
    };
  }

  /**
   * Computes India, Tokyo, London, and New York session status & countdowns in IST (Mon-Fri only)
   */
  function getMarketSessionsStatus(nowDate = new Date()) {
    const { dayOfWeek, totalMinutes, seconds } = getIstParts(nowDate);
    const WEEK_SEC = 7 * 86400;
    const nowWeekSec = dayOfWeek * 86400 + totalMinutes * 60 + seconds;

    const sessions = [
      { name: 'India', short: 'IN', openMin: 9 * 60 + 15, closeMin: 15 * 60 + 30, label: '9:15 AM–3:30 PM' },
      { name: 'Tokyo', short: 'TYO', openMin: 5 * 60 + 30, closeMin: 14 * 60 + 30, label: '5:30 AM–2:30 PM' },
      { name: 'London', short: 'LDN', openMin: 13 * 60 + 30, closeMin: 22 * 60 + 30, label: '1:30 PM–10:30 PM' },
      { name: 'New York', short: 'NY', openMin: 18 * 60 + 30, closeMin: 27 * 60 + 30, label: '6:30 PM–3:30 AM' } // wraps past midnight
    ];

    return sessions.map(s => {
      const openSec = s.openMin * 60;
      const closeSec = s.closeMin * 60;
      let isOpen = false;
      let diffSec = WEEK_SEC;

      for (let d = 1; d <= 5; d++) {
        const start = d * 86400 + openSec;
        const end = d * 86400 + closeSec;
        const cur = (end > WEEK_SEC && nowWeekSec < (end - WEEK_SEC)) ? nowWeekSec + WEEK_SEC : nowWeekSec;
        if (cur >= start && cur < end) {
          isOpen = true;
          diffSec = end - cur;
          break;
        }
        const untilOpen = (start - nowWeekSec + WEEK_SEC) % WEEK_SEC;
        if (untilOpen > 0 && untilOpen < diffSec) {
          diffSec = untilOpen;
        }
      }

      const days = Math.floor(diffSec / 86400);
      const h = Math.floor((diffSec % 86400) / 3600);
      const m = Math.floor((diffSec % 3600) / 60);
      const countdown = days > 0 ? `${days}d ${h}h ${m}m` : `${h}h ${m}m`;
      const compactCountdown = countdown.replace(/\s+/g, '');
      return {
        name: s.name,
        short: s.short,
        label: s.label,
        isOpen,
        countdown,
        compactCountdown
      };
    });
  }

  function formatCountdownHms(targetTsSec) {
    const diff = Math.max(0, Math.floor(targetTsSec - Date.now() / 1000));
    const days = Math.floor(diff / 86400);
    const hrs = Math.floor((diff % 86400) / 3600);
    const mins = Math.floor((diff % 3600) / 60);
    const secs = diff % 60;
    return {
      diff,
      days,
      hrs: String(hrs).padStart(2, '0'),
      mins: String(mins).padStart(2, '0'),
      secs: String(secs).padStart(2, '0')
    };
  }

  /**
   * Loads fast pre-aggregated macro_feed.json + Firestore GP_DTJ_settings/macro_feed
   */
  async function fetchBreakingCatalysts(forceRefresh = false) {
    if (isScanning) return currentCatalysts;
    if (!forceRefresh && lastScanTime > 0 && (Date.now() - lastScanTime) < 60000) {
      return currentCatalysts;
    }

    isScanning = true;
    let bestFeed = null;

    // 1. Live GitHub Raw (prod) / local JSON (dev)
    const macroUrls = (window.DeltaConfig && DeltaConfig.getDataUrls)
      ? DeltaConfig.getDataUrls('macro_feed.json')
      : ['data/macro_feed.json?t=' + Date.now()];
    for (const u of macroUrls) {
      try {
        const localRes = await fetch(u, { cache: 'no-store' });
        if (localRes.ok) {
          const parsed = await localRes.json();
          if (parsed && (parsed.upcoming || parsed.wire)) {
            bestFeed = parsed;
            break;
          }
        }
      } catch (e) {}
    }

    // 2. Firestore GP_DTJ_settings/macro_feed (live 24/7 Cloud Sentinel updates)
    try {
      const cfg = (window.DeltaConfig && DeltaConfig.FIREBASE_CONFIG) || {};
      if (cfg.apiKey && cfg.projectId) {
        const fsUrl = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents/GP_DTJ_settings/macro_feed?key=${cfg.apiKey}`;
        const fsRes = await fetch(fsUrl, { cache: 'no-store' });
        if (fsRes.ok) {
          const doc = await fsRes.json();
          const rawJson = doc?.fields?.payloadJson?.stringValue;
          if (rawJson) {
            const parsedFs = JSON.parse(rawJson);
            if (!bestFeed || (parsedFs.generated_ts || 0) > (bestFeed.generated_ts || 0)) {
              bestFeed = parsedFs;
            }
          }
        }
      }
    } catch (e) {}

    if (bestFeed) {
      macroFeedData = {
        generated_at: bestFeed.generated_at || null,
        generated_ts: bestFeed.generated_ts || 0,
        upcoming: Array.isArray(bestFeed.upcoming) ? bestFeed.upcoming : [],
        past: Array.isArray(bestFeed.past) ? bestFeed.past : [],
        wire: bestFeed.wire || { crypto: [], macro: [] }
      };

      const allHeadlines = [
        ...(macroFeedData.wire.crypto || []),
        ...(macroFeedData.wire.macro || [])
      ];
      const scored = allHeadlines
        .map(h => scoreHeadline(h.title, h.url, h.source, h.ts))
        .filter(Boolean)
        .sort((a, b) => (b.impactScore - a.impactScore) || (b.pubTs - a.pubTs));
      currentCatalysts = scored;
    }

    lastScanTime = Date.now();
    isScanning = false;
    renderMacroBanner();
    return currentCatalysts;
  }

  function setCatalystTab(tab) {
    activeCatalystTab = tab;
    renderMacroBanner();
  }

  function updateHeaderClock(ist) {
    const headerClk = document.getElementById('headerIstClock');
    if (headerClk) {
      headerClk.textContent = `${ist.clockStr} · ${ist.dateStr} · IST`;
    }
  }

  function startLiveTimers() {
    if (liveClockTimer) clearInterval(liveClockTimer);
    updateHeaderClock(getIstParts());
    liveClockTimer = setInterval(() => {
      const ist = getIstParts();
      updateHeaderClock(ist);
      const clkEl = document.getElementById('macroIstClock');
      if (clkEl) {
        clkEl.textContent = `${ist.clockStr} · ${ist.dateStr} · IST`;
      }

      const cdWrap = document.getElementById('macroHeroCountdown');
      if (cdWrap && cdWrap.dataset.targetTs) {
        const targetTs = parseInt(cdWrap.dataset.targetTs, 10);
        if (!isNaN(targetTs)) {
          const cd = formatCountdownHms(targetTs);
          const dEl = document.getElementById('macroCdDays');
          const hEl = document.getElementById('macroCdHrs');
          const mEl = document.getElementById('macroCdMins');
          const sEl = document.getElementById('macroCdSecs');
          if (dEl) dEl.textContent = cd.days > 0 ? `${cd.days}d ` : '';
          if (hEl) hEl.textContent = cd.hrs;
          if (mEl) mEl.textContent = cd.mins;
          if (sEl) sEl.textContent = cd.secs;
        }
      }
    }, 1000);
  }

  function renderMacroBanner() {
    const el = document.getElementById('macroCatalystContainer');
    if (!el) return;

    const nowSec = Math.floor(Date.now() / 1000);
    const ist = getIstParts();
    const sessions = getMarketSessionsStatus();

    const upcoming = (macroFeedData.upcoming || []).filter(ev => ev.ts >= nowSec - 300);
    const nextHigh = upcoming.find(ev => ev.impact === 'HIGH') || upcoming[0] || null;
    const past = macroFeedData.past || [];
    const cryptoWire = (macroFeedData.wire && macroFeedData.wire.crypto) || [];
    const macroWire = (macroFeedData.wire && macroFeedData.wire.macro) || [];

    // Bundle concurrent upcoming releases by timestamp
    const bundledUpcoming = [];
    const byTs = new Map();
    upcoming.forEach(ev => {
      if (!byTs.has(ev.ts)) {
        const item = { ...ev, extras: [] };
        byTs.set(ev.ts, item);
        bundledUpcoming.push(item);
      } else {
        byTs.get(ev.ts).extras.push(ev);
      }
    });

    const cd = nextHigh ? formatCountdownHms(nextHigh.ts) : null;

    const sessionsHtml = sessions.map(s => `
      <div title="${s.name} (${s.label} IST): ${s.isOpen ? 'OPEN · closes' : 'Closed · opens'} in ${s.countdown}" class="flex items-center justify-center sm:justify-start gap-1 sm:gap-1.5 px-1.5 sm:px-2.5 py-1 rounded-lg border text-[9px] sm:text-[10px] font-mono min-w-0 whitespace-nowrap ${s.isOpen ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300' : 'bg-brandDark/70 border-borderDark text-slate-400'}">
        <span class="h-1.5 w-1.5 rounded-full shrink-0 ${s.isOpen ? 'bg-emerald-400 animate-pulse' : 'bg-slate-600'}"></span>
        <strong class="text-white sm:hidden">${s.short}</strong>
        <strong class="text-white hidden sm:inline">${s.name}</strong>
        <span class="sm:hidden text-[9px] font-bold ${s.isOpen ? 'text-emerald-300' : 'text-slate-300'}">${s.isOpen ? 'OPEN' : s.compactCountdown}</span>
        <span class="hidden sm:inline">${s.isOpen ? 'OPEN' : 'Closed'} · ${s.isOpen ? 'closes' : 'opens'} in <strong class="text-slate-200">${s.countdown}</strong></span>
      </div>
    `).join('');

    const heroHtml = nextHigh ? `
      <div class="p-3 sm:p-4 rounded-xl bg-gradient-to-r from-amber-500/10 via-brandDark/90 to-indigo-500/10 border border-amber-500/30 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div class="min-w-0 space-y-1">
          <div class="flex flex-wrap items-center gap-2 text-[10px] font-mono">
            <span class="px-2 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/30 font-bold uppercase tracking-wider">
              <i class="fa-solid fa-bolt mr-1"></i> Next ${escapeHtml(nextHigh.impact)} Impact
            </span>
            <span class="text-slate-400">${escapeHtml(nextHigh.dateIst)} · ${escapeHtml(nextHigh.timeIst)}</span>
          </div>
          <h3 class="text-sm sm:text-base font-bold text-white leading-snug">${escapeHtml(nextHigh.title)}</h3>
          <div class="flex flex-wrap gap-2 text-[10px] font-mono text-slate-300 pt-0.5">
            <span class="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20 text-emerald-300">${escapeHtml(nextHigh.lowerRule)}</span>
            <span class="px-2 py-0.5 rounded bg-rose-500/10 border border-rose-500/20 text-rose-300">${escapeHtml(nextHigh.higherRule)}</span>
          </div>
        </div>
        <div class="flex items-center gap-3 shrink-0">
          ${nextHigh.forecast || nextHigh.previous ? `
            <div class="flex gap-2 text-center font-mono">
              <div class="px-2.5 py-1.5 rounded-lg bg-brandDark/80 border border-borderDark">
                <span class="text-[9px] uppercase text-slate-500 block">Forecast</span>
                <span class="text-xs font-bold text-white">${escapeHtml(nextHigh.forecast || '--')}</span>
              </div>
              <div class="px-2.5 py-1.5 rounded-lg bg-brandDark/80 border border-borderDark">
                <span class="text-[9px] uppercase text-slate-500 block">Previous</span>
                <span class="text-xs font-bold text-slate-300">${escapeHtml(nextHigh.previous || '--')}</span>
              </div>
            </div>
          ` : ''}
          <div id="macroHeroCountdown" data-target-ts="${nextHigh.ts}" class="px-3 py-2 rounded-xl bg-brandDark border border-amber-500/40 font-mono text-center shadow-inner">
            <span class="text-[9px] uppercase tracking-wider text-amber-400/90 block">Countdown</span>
            <div class="text-base sm:text-lg font-bold text-amber-300 tabular-nums tracking-tight">
              <span id="macroCdDays">${cd.days > 0 ? `${cd.days}d ` : ''}</span><span id="macroCdHrs">${cd.hrs}</span>:<span id="macroCdMins">${cd.mins}</span>:<span id="macroCdSecs">${cd.secs}</span>
            </div>
          </div>
        </div>
      </div>
    ` : `
      <div class="p-3 rounded-xl bg-brandDark/70 border border-borderDark text-xs text-slate-400 flex items-center justify-between">
        <span><i class="fa-solid fa-calendar-check text-emerald-400 mr-1.5"></i> No high-impact US macro releases queued in the immediate window.</span>
        <span class="text-[10px] font-mono text-slate-500">Auto-refreshes via Cloud Sentinel</span>
      </div>
    `;

    let bodyHtml = '';
    if (activeCatalystTab === 'UPCOMING') {
      if (bundledUpcoming.length === 0) {
        bodyHtml = `<div class="py-6 text-center text-xs text-slate-500 font-mono">No upcoming USD High/Medium events loaded yet. Cloud Sentinel updates this feed automatically.</div>`;
      } else {
        bodyHtml = `
          <div class="overflow-x-auto max-h-[220px] overflow-y-auto custom-scroll">
            <table class="w-full text-left border-collapse text-xs font-mono">
              <thead class="sticky top-0 bg-cardDark text-[10px] uppercase text-slate-400 border-b border-borderDark">
                <tr>
                  <th class="py-1.5 px-2">Time (IST)</th>
                  <th class="py-1.5 px-2">US Macro Event</th>
                  <th class="py-1.5 px-2 text-right">Forecast</th>
                  <th class="py-1.5 px-2 text-right">Previous</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-borderDark/50">
                ${bundledUpcoming.slice(0, 15).map(ev => {
                  const impBadge = ev.impact === 'HIGH'
                    ? '<span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-rose-500/15 text-rose-400 border border-rose-500/30">HIGH</span>'
                    : '<span class="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">MED</span>';
                  const bundleTag = ev.extras.length > 0 ? `<span class="ml-1.5 px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 text-[9px]">+${ev.extras.length}</span>` : '';
                  return `
                    <tr class="hover:bg-panelDark/40">
                      <td class="py-2 px-2 whitespace-nowrap text-slate-300">${escapeHtml(ev.dateIst)} · <strong class="text-white">${escapeHtml(ev.timeIst)}</strong></td>
                      <td class="py-2 px-2 font-sans text-slate-100">${impBadge} <span class="ml-1 font-semibold">${escapeHtml(ev.title)}</span>${bundleTag}</td>
                      <td class="py-2 px-2 text-right text-indigo-300 font-bold">${escapeHtml(ev.forecast || '--')}</td>
                      <td class="py-2 px-2 text-right text-slate-400">${escapeHtml(ev.previous || '--')}</td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        `;
      }
    } else if (activeCatalystTab === 'PAST') {
      if (past.length === 0) {
        bodyHtml = `<div class="py-6 text-center text-xs text-slate-500 font-mono">Past release history with 15m BTC & XAUT reaction will appear after the next Cloud Sentinel sync.</div>`;
      } else {
        bodyHtml = `
          <div class="overflow-x-auto max-h-[220px] overflow-y-auto custom-scroll">
            <table class="w-full text-left border-collapse text-xs font-mono">
              <thead class="sticky top-0 bg-cardDark text-[10px] uppercase text-slate-400 border-b border-borderDark">
                <tr>
                  <th class="py-1.5 px-2">Time (IST)</th>
                  <th class="py-1.5 px-2">Release</th>
                  <th class="py-1.5 px-2 text-right">Actual</th>
                  <th class="py-1.5 px-2 text-right">Forecast</th>
                  <th class="py-1.5 px-2 text-right">BTC 15m</th>
                  <th class="py-1.5 px-2 text-right">XAUT 15m</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-borderDark/50">
                ${past.slice(0, 15).map(ev => {
                  const btcMove = typeof ev.btc15m === 'number'
                    ? `<span class="${ev.btc15m >= 0 ? 'text-winGreen' : 'text-lossRed'} font-bold">${ev.btc15m >= 0 ? '+' : ''}$${ev.btc15m}</span>`
                    : '<span class="text-slate-500">--</span>';
                  const xautMove = typeof ev.xaut15m === 'number'
                    ? `<span class="${ev.xaut15m >= 0 ? 'text-winGreen' : 'text-lossRed'} font-bold">${ev.xaut15m >= 0 ? '+' : ''}$${ev.xaut15m}</span>`
                    : '<span class="text-slate-500">--</span>';
                  return `
                    <tr class="hover:bg-panelDark/40">
                      <td class="py-2 px-2 whitespace-nowrap text-slate-400">${escapeHtml(ev.dateIst)} · ${escapeHtml(ev.timeIst)}</td>
                      <td class="py-2 px-2 font-sans font-semibold text-slate-100">${escapeHtml(ev.title)}</td>
                      <td class="py-2 px-2 text-right font-bold text-white">${escapeHtml(ev.actual || '--')}</td>
                      <td class="py-2 px-2 text-right text-slate-400">${escapeHtml(ev.forecast || '--')}</td>
                      <td class="py-2 px-2 text-right">${btcMove}</td>
                      <td class="py-2 px-2 text-right">${xautMove}</td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        `;
      }
    } else {
      const renderWireCol = (title, items, badgeClass) => `
        <div class="bg-brandDark/60 rounded-xl border border-borderDark p-2.5">
          <div class="text-[10px] font-mono font-bold uppercase tracking-wider text-slate-400 mb-2 flex items-center justify-between">
            <span>${title}</span>
            <span class="text-slate-500">${items.length} headlines</span>
          </div>
          <div class="space-y-1.5 max-h-[190px] overflow-y-auto custom-scroll pr-1">
            ${items.length === 0
              ? '<div class="text-xs text-slate-500 py-4 text-center font-mono">Waiting for next wire sync...</div>'
              : items.map(item => `
                <a href="${safeUrl(item.url)}" target="_blank" rel="noopener noreferrer" class="block p-2 rounded-lg hover:bg-panelDark/70 border border-transparent hover:border-borderDark transition-colors">
                  <div class="flex items-center justify-between gap-2 text-[10px] font-mono mb-0.5">
                    <span class="px-1.5 py-0.5 rounded ${badgeClass}">${escapeHtml(item.source || 'Wire')}</span>
                    <span class="text-slate-500">${formatRelativeAge(item.ts)} ago</span>
                  </div>
                  <div class="text-xs font-semibold text-slate-200 leading-snug line-clamp-2">${escapeHtml(item.title)}</div>
                </a>
              `).join('')}
          </div>
        </div>
      `;

      bodyHtml = `
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          ${renderWireCol('Crypto Market Wire', cryptoWire, 'bg-amber-500/15 text-amber-300 border border-amber-500/25')}
          ${renderWireCol('Macro, Gold & USD Wire', macroWire, 'bg-indigo-500/15 text-indigo-300 border border-indigo-500/25')}
        </div>
      `;
    }

    el.innerHTML = `
      <div class="bg-cardDark rounded-2xl border border-borderDark shadow-xl p-3.5 sm:p-4 space-y-3">
        <!-- Top Strip: Market Sessions + Tabs -->
        <div class="flex flex-col lg:flex-row lg:items-center justify-between gap-2 pb-2 border-b border-borderDark/70">
          <div class="grid grid-cols-4 gap-1 w-full lg:w-auto sm:flex sm:flex-wrap sm:items-center sm:gap-1.5">
            ${sessionsHtml}
          </div>

          <div class="flex items-center gap-1 bg-brandDark p-1 rounded-xl border border-borderDark text-[11px] font-bold">
            <button onclick="DeltaMacroSentinel.setCatalystTab('UPCOMING')" class="px-2.5 py-1 rounded-lg transition-colors ${activeCatalystTab === 'UPCOMING' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'}">
              Upcoming (${bundledUpcoming.length})
            </button>
            <button onclick="DeltaMacroSentinel.setCatalystTab('PAST')" class="px-2.5 py-1 rounded-lg transition-colors ${activeCatalystTab === 'PAST' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'}">
              Past 15m (${past.length})
            </button>
            <button onclick="DeltaMacroSentinel.setCatalystTab('WIRE')" class="px-2.5 py-1 rounded-lg transition-colors ${activeCatalystTab === 'WIRE' ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'}">
              Wire (${cryptoWire.length + macroWire.length})
            </button>
            <button onclick="DeltaMacroSentinel.fetchBreakingCatalysts(true)" title="Refresh News & Calendar" class="px-2 py-1 rounded-lg text-slate-400 hover:text-white hover:bg-panelDark transition-colors">
              <i class="fa-solid fa-rotate-right"></i>
            </button>
          </div>
        </div>

        <!-- Hero Next-Event Countdown -->
        ${heroHtml}

        <!-- Active Tab Content -->
        ${bodyHtml}
      </div>
    `;

    startLiveTimers();
  }

  function checkAndSendTelegramNews() {
    // Handled 24/7 by Cloud Sentinel
  }

  // Auto-scan only on pages that render #macroCatalystContainer
  setTimeout(() => {
    if (document.getElementById('macroCatalystContainer')) {
      fetchBreakingCatalysts();
      setInterval(() => fetchBreakingCatalysts(true), 180000);
    }
  }, 800);

  return {
    fetchBreakingCatalysts,
    renderMacroBanner,
    checkAndSendTelegramNews,
    setCatalystTab,
    getMarketSessionsStatus,
    getLatestCatalyst: () => currentCatalysts[0] || null
  };
})();
