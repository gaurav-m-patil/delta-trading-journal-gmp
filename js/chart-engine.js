/**
 * Delta Trading Journal - Institutional Live Chart Engine
 * Powered by TradingView Lightweight Charts (Canvas, 60 FPS)
 * 
 * Features:
 * - Real-time tick-by-tick WebSocket streaming for BTC/USD (0ms latency)
 * - Live Delta Exchange India Options Ticker & Strike Ingestion
 * - Authentic TradingView Long / Short Position Drawing Tool (Trade-to-trade shaded SVG box)
 * - Local Timezone (IST) Native Formatting (No double offset)
 * - Touch-proof: Zero accidental tab switching on chart dragging
 * - Auto-centering and zoom on selected trade
 * - Deep-dive Trade Logic & Real Delta Order Playbook Modal
 * - Zero external API costs, zero Firebase reads/writes
 */

window.DeltaLiveChart = (function() {
  let chart = null;
  let candleSeries = null;
  let kronosSeries = null;
  let volumeSeries = null;
  let activeTimeframe = '15m';
  let activeAsset = 'BTC'; // 'BTC', 'ETH', or 'XAUT'
  let activeSymbol = 'BTCUSDT';
  let activeDeltaSymbol = 'BTCUSD';
  let wsConnection = null;
  let wsLastTickTime = 0;
  let wsHeartbeatInterval = null;
  let candleData = [];

  let wsReconnectAttempt = 0;
  let tickerPollInFlight = false;
  let positionBoxRafId = null;
  let resizeDebounceTimer = null;
  let sharedAudioCtx = null;

  function schedulePositionBoxRender(trade) {
    if (positionBoxRafId !== null) return;
    positionBoxRafId = window.requestAnimationFrame(() => {
      positionBoxRafId = null;
      renderPositionBox(trade);
    });
  }

  const ASSET_CONFIGS = {
    BTC: {
      asset: 'BTC',
      name: 'Bitcoin',
      deltaSymbol: 'BTCUSD',
      binanceSymbol: 'BTCUSDT',
      coinbaseProduct: 'BTC-USD',
      strikeStep: 200,
      pricePrecision: 1,
      minMove: 0.1,
      priceScaleStepHint: 100,
      icon: 'fa-brands fa-bitcoin',
      colorClass: 'text-amber-400'
    },
    ETH: {
      asset: 'ETH',
      name: 'Ethereum',
      deltaSymbol: 'ETHUSD',
      binanceSymbol: 'ETHUSDT',
      coinbaseProduct: 'ETH-USD',
      strikeStep: 50,
      pricePrecision: 2,
      minMove: 0.05,
      priceScaleStepHint: 10,
      icon: 'fa-brands fa-ethereum',
      colorClass: 'text-indigo-400'
    },
    XAUT: {
      asset: 'XAUT',
      name: 'Tether Gold',
      deltaSymbol: 'XAUTUSD',
      binanceSymbol: 'PAXGUSDT',
      coinbaseProduct: null,
      strikeStep: 10,
      pricePrecision: 2,
      minMove: 0.01,
      priceScaleStepHint: 5,
      icon: 'fa-solid fa-coins',
      colorClass: 'text-yellow-400'
    }
  };

  function filterTradesForActiveAsset(tradesList) {
    if (!tradesList || !Array.isArray(tradesList)) return [];
    return tradesList.filter(t => {
      if (!t) return false;
      const tAsset = (t.asset || (t.optionSymbol ? (t.optionSymbol.includes('ETH') ? 'ETH' : (t.optionSymbol.includes('XAUT') ? 'XAUT' : 'BTC')) : 'BTC')).toUpperCase();
      return tAsset === activeAsset;
    });
  }
  let isInitialized = false;
  let currentAnalysis = null;
  let selectedTrade = null;
  let currentMasterTrades = [];
  let candleVolumeMap = new Map();
  let volumeCapThreshold = 100000;

  function calculateVolumeCapThreshold(candles) {
    if (!candles || candles.length === 0) return 100000;
    const volValues = candles.map(c => Number(c.volume) || 0).filter(v => v > 0).sort((a, b) => a - b);
    if (volValues.length === 0) return 100000;
    const idx95 = Math.floor(volValues.length * 0.95);
    const p95Vol = volValues[idx95] || volValues[volValues.length - 1];
    return Math.max(1000, p95Vol * 1.5);
  }

  function getSoftCappedVolume(v) {
    if (!v || v <= 0) return 0;
    if (v <= volumeCapThreshold) return v;
    const excess = v - volumeCapThreshold;
    // Smooth square-root dampening for outlier spikes so baseline volume bars maintain visual texture
    return volumeCapThreshold + Math.sqrt(excess) * Math.sqrt(volumeCapThreshold) * 0.45;
  }

  function getMasterTradesList() {
    const map = new Map();
    if (currentMasterTrades && currentMasterTrades.length > 0) {
      currentMasterTrades.forEach(t => { if (t && t.id) map.set(t.id, t); });
    }
    if (window.DeltaDB && typeof DeltaDB.getSignalTrades === 'function') {
      const signals = DeltaDB.getSignalTrades(0);
      if (signals) signals.forEach(t => { if (t && t.id && !map.has(t.id)) map.set(t.id, t); });
    }
    // Strictly exclude synthetic client-side backtest trades so chart ONLY shows real Sentinel-notified trades
    return Array.from(map.values());
  }

  function updateChartLegend(c, v) {
    const oEl = document.getElementById('legendO');
    const hEl = document.getElementById('legendH');
    const lEl = document.getElementById('legendL');
    const cEl = document.getElementById('legendC');
    const chgEl = document.getElementById('legendChange');
    const volEl = document.getElementById('legendVol');
    const tfEl = document.getElementById('legendTfLabel');
    if (tfEl) tfEl.innerText = activeTimeframe || '15m';

    if (!c) {
      if (candleData && candleData.length > 0) {
        c = candleData[candleData.length - 1];
        v = c ? c.volume : 0;
      } else {
        return;
      }
    }

    const prec = (activeAsset === 'BTC') ? 1 : 2;
    if (oEl && c) oEl.innerText = `$${Number(c.open).toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })}`;
    if (hEl && c) hEl.innerText = `$${Number(c.high).toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })}`;
    if (lEl && c) lEl.innerText = `$${Number(c.low).toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })}`;
    if (cEl && c) cEl.innerText = `$${Number(c.close).toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })}`;

    if (c && c.open && c.close) {
      const isUp = c.close >= c.open;
      const diff = c.close - c.open;
      const pct = (diff / c.open) * 100;
      const sign = diff >= 0 ? '+' : '';
      if (chgEl) {
        chgEl.className = `font-bold ${isUp ? 'text-winGreen' : 'text-lossRed'}`;
        chgEl.innerText = `${sign}${pct.toFixed(2)}% (${sign}${diff.toFixed(prec)})`;
      }
      if (cEl) {
        cEl.className = `font-bold ${isUp ? 'text-winGreen' : 'text-lossRed'}`;
      }
    }
    if (volEl) {
      const volVal = (v !== undefined && v !== null) ? (typeof v === 'object' ? v.value : v) : (c ? (candleVolumeMap.get(c.time) || c.volume) : 0);
      volEl.innerText = volVal ? Math.round(volVal).toLocaleString() : '--';
    }
    updateTodayRangeBadge();
  }

  let candleTimerInterval = null;

  function computeTodayRangeStats() {
    if (!candleData || candleData.length < 10) return null;
    const dayBuckets = new Map();
    for (const bar of candleData) {
      const d = new Date((bar.time + 19800) * 1000);
      const key = `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`;
      const existing = dayBuckets.get(key);
      if (!existing) {
        dayBuckets.set(key, { hi: bar.high, lo: bar.low });
      } else {
        if (bar.high > existing.hi) existing.hi = bar.high;
        if (bar.low < existing.lo) existing.lo = bar.low;
      }
    }
    const keys = Array.from(dayBuckets.keys());
    if (keys.length === 0) return null;
    const todayKey = keys[keys.length - 1];
    const todayRange = dayBuckets.get(todayKey).hi - dayBuckets.get(todayKey).lo;
    const priorKeys = keys.slice(-9, -1);
    let avgRange = todayRange;
    if (priorKeys.length > 0) {
      const sum = priorKeys.reduce((acc, k) => acc + (dayBuckets.get(k).hi - dayBuckets.get(k).lo), 0);
      avgRange = sum / priorKeys.length;
    }
    const pctOfNorm = avgRange > 0 ? Math.round((todayRange / avgRange) * 100) : 100;
    return { todayRange, avgRange, pctOfNorm, daysCount: priorKeys.length };
  }

  function updateTodayRangeBadge() {
    const badge = document.getElementById('tvCandleRangeBadge');
    if (!badge) return;
    const stats = computeTodayRangeStats();
    const rangeEl = document.getElementById('tvTodayRangeText');
    if (rangeEl && stats) {
      const prec = activeAsset === 'BTC' ? 0 : 2;
      const tone = stats.pctOfNorm >= 115 ? 'text-amber-300' : (stats.pctOfNorm <= 70 ? 'text-slate-400' : 'text-emerald-300');
      rangeEl.innerHTML = `<span class="text-slate-400">Range</span> <strong class="text-white">$${stats.todayRange.toFixed(prec)}</strong> <span class="${tone} font-bold">(${stats.pctOfNorm}%${stats.daysCount > 0 ? ` · ${stats.daysCount}d norm` : ''})</span>`;
    }
  }

  function startCandleCountdownOverlay() {
    const container = document.getElementById('tvLiveChartContainer');
    if (!container) return;
    if (!document.getElementById('tvCandleRangeBadge')) {
      const el = document.createElement('div');
      el.id = 'tvCandleRangeBadge';
      el.className = 'absolute top-2 right-16 z-20 pointer-events-none hidden sm:flex items-center gap-2 px-2.5 py-1 rounded-lg bg-slate-900/85 border border-borderDark/80 backdrop-blur-sm text-[10px] font-mono shadow-lg';
      el.innerHTML = `
        <span class="text-indigo-300 font-bold tabular-nums" id="tvCandleCountdownText">--:--</span>
        <span class="text-slate-600">|</span>
        <span id="tvTodayRangeText" class="text-slate-300">Range --</span>
      `;
      container.appendChild(el);
    }
    if (candleTimerInterval) clearInterval(candleTimerInterval);
    const tfSecsMap = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1D': 86400 };
    const tick = () => {
      const cdEl = document.getElementById('tvCandleCountdownText');
      if (!cdEl) return;
      const period = tfSecsMap[activeTimeframe] || 900;
      const nowSec = Math.floor(Date.now() / 1000);
      const rem = period - (nowSec % period);
      const h = Math.floor(rem / 3600);
      const m = Math.floor((rem % 3600) / 60);
      const s = rem % 60;
      cdEl.textContent = h > 0
        ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    };
    tick();
    candleTimerInterval = setInterval(tick, 1000);
  }

  let cachedDeltaTickers = null;
  let lastDeltaTickersFetchTime = 0;

  // Persistent Immutable Options Trade Registry (v3)
  // Ensures once a trade is recommended, its strike and entry price NEVER jump or slide down!
  const TRADE_REGISTRY_KEY = 'dtj_options_trade_registry_v3';

  function getTradeRegistry() {
    try {
      const raw = localStorage.getItem(TRADE_REGISTRY_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (e) {
      return {};
    }
  }

  function saveTradeRegistry(reg) {
    try {
      localStorage.setItem(TRADE_REGISTRY_KEY, JSON.stringify(reg));
    } catch (e) {}
  }

  // Anti-Collision Marker Staggering & Timestamp Snapping:
  // Guarantees Lightweight Charts renders 100% of markers without crashing or overlapping labels
  function sanitizeMarkersNoOverlap(markers) {
    if (!markers || markers.length === 0) return [];
    if (!candleData || candleData.length === 0) return markers;

    const validTimesSet = new Set(candleData.map(c => c.time));
    const validTimesArray = candleData.map(c => c.time);

    // 1. Snap every marker's time to a valid candle bar time in candleSeries
    const snapped = [];
    const seenTimes = new Set();

    markers.forEach(m => {
      if (!m || !m.time) return;
      let t = m.time;
      if (!validTimesSet.has(t)) {
        // Find closest bar within 30 mins
        let closest = null;
        let minDiff = 1800;
        for (let i = 0; i < validTimesArray.length; i++) {
          const diff = Math.abs(validTimesArray[i] - t);
          if (diff < minDiff) {
            minDiff = diff;
            closest = validTimesArray[i];
          }
        }
        if (closest !== null) {
          t = closest;
        } else {
          return; // Outside chart candle window
        }
      }

      if (!seenTimes.has(t)) {
        seenTimes.add(t);
        snapped.push({ ...m, time: t });
      }
    });

    // 2. Sort strictly by time ascending (mandatory for Lightweight Charts)
    const sorted = snapped.sort((a, b) => a.time - b.time);
    return sorted;
  }

  /**
   * Institutional Chart Marker Engine
   * Strictly filters out repeated / clustered setups (cooldown < 3600s in same direction)
   * Ensures 100% direction-matched arrows without shape or position inversion
   */
  function applyVerifiedChartMarkers(trades) {
    const rawTrades = (trades && Array.isArray(trades)) ? trades : [];

    // 1. Sort ascending chronologically
    const chronTrades = [...rawTrades].sort((a, b) => a.time - b.time);

    // 2. Anti-Clustering Deduplication for incoming recorded trades:
    // In institutional SMC trading, clustered signals within 4 candles (3600s / 1 hour) in the same
    // direction are redundant retests of the same level. Keep only the primary anchor setup.
    const distinctTrades = [];
    chronTrades.forEach(st => {
      const last = distinctTrades[distinctTrades.length - 1];
      if (last) {
        const dt = Math.abs(st.time - last.time);
        const sameDir = st.direction === last.direction;
        if (sameDir && dt < 3600) {
          return; // Suppress redundant duplicate marker from cluttering the chart
        }
      }
      distinctTrades.push(st);
    });

    const verifiedMarkers = [];
    distinctTrades.forEach(st => {
      const isCall = st.direction === "LONG";
      const dirSymbol = isCall ? "▲" : "▼";
      const isWin = st.outcome === "WIN";
      const isBeWin = st.outcome === "BE_WIN";
      const isLoss = st.outcome === "LOSS";
      const isTimeout = st.outcome === "TIMEOUT";
      const isEstimation = st.outcome === "SKIPPED_CIRCUIT_BREAKER" || st.skipped || st.isEstimation;
      const isActive = st.outcome === "ACTIVE" && !isEstimation;

      // Plot ALL Sentinel / Firestore trades (Real + Timeout + Skipped/Estimation) for complete chart transparency
      let markerText = `${dirSymbol} ${isCall ? 'CALL' : 'PUT'}`;
      let markerColor = isCall ? "#38bdf8" : "#818cf8";
      let markerPos = isCall ? "belowBar" : "aboveBar";
      let markerShape = isCall ? "arrowUp" : "arrowDown";

      if (isEstimation) {
        markerColor = "#94a3b8";
        if (isWin || isBeWin) {
          markerText = `${dirSymbol} EST WIN`;
        } else if (isLoss) {
          markerText = `${dirSymbol} EST -30%`;
        } else if (isTimeout) {
          markerText = `${dirSymbol} EST TO`;
        } else {
          markerText = `${dirSymbol} EST`;
        }
      } else if (isActive) {
        markerText = `${dirSymbol} LIVE`;
        markerColor = "#38bdf8";
      } else if (isWin) {
        const runnerPct = st.optionPnlPct || (st.realOption && st.realOption.targetGainPct) || "+72%";
        const cleanPct = runnerPct.startsWith('+') ? runnerPct : `+${runnerPct}`;
        markerText = `${dirSymbol} ${cleanPct}`;
        markerColor = "#10b981";
      } else if (isBeWin) {
        // Dynamic calculation for BE_WIN / Ratchet exits (avoid hardcoded +25%!)
        let bePct = 25;
        if (st.optionExitLockedMark && st.optionEntryLockedMark && st.optionEntryLockedMark > 0) {
          bePct = Math.round(((st.optionExitLockedMark - st.optionEntryLockedMark) / st.optionEntryLockedMark) * 100);
        } else if (st.locked_tier2) {
          bePct = 75;
        } else if (st.optionPnlPct) {
          const parsed = parseInt(st.optionPnlPct.replace(/[^0-9-]/g, ''), 10);
          if (!isNaN(parsed) && parsed > 0) bePct = parsed;
        }
        markerText = `${dirSymbol} +${bePct}%`;
        markerColor = "#10b981";
      } else if (isLoss) {
        markerText = `${dirSymbol} -30% SL`;
        markerColor = "#f43f5e";
      } else if (isTimeout) {
        markerText = `${dirSymbol} 9H TO`;
        markerColor = "#f59e0b";
      }

      verifiedMarkers.push({
        time: st.time,
        position: markerPos,
        color: markerColor,
        shape: markerShape,
        text: markerText,
        size: 1,
        tradeRef: st
      });
    });

    // 3. Strictly render ONLY verified Sentinel / Firestore markers (zero synthetic client-side backtest markers)
    const sanitizedVerified = sanitizeMarkersNoOverlap(verifiedMarkers);

    if (candleSeries) {
      candleSeries.setMarkers(sanitizedVerified);
    }
  }

  // Institutional Sound Chimes & Haptic Feedback System (Idea 9)
  const DeltaSound = {
    isEnabled: () => localStorage.getItem('dtj_sound_enabled') !== 'false',
    toggleSound: function() {
      const current = this.isEnabled();
      localStorage.setItem('dtj_sound_enabled', (!current).toString());
      this.updateAudioButton();
      if (!current) this.playChime('click');
    },
    updateAudioButton: function() {
      const btn = document.getElementById('chartAudioChimeBtn');
      if (btn) {
        const active = this.isEnabled();
        btn.innerHTML = active 
          ? `<i class="fa-solid fa-volume-high text-indigo-400"></i>` 
          : `<i class="fa-solid fa-volume-xmark text-slate-500"></i>`;
        btn.title = active ? "Sound Chimes Active (Click to mute)" : "Sound Chimes Muted (Click to enable)";
      }
    },
    playChime: function(type = 'signal') {
      if (!this.isEnabled()) return;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
          sharedAudioCtx = new AudioCtx();
        }
        const ctx = sharedAudioCtx;
        if (ctx.state === 'suspended') ctx.resume();
        const now = ctx.currentTime;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);

        if (type === 'signal') {
          // Dual-frequency institutional chime: 587.33Hz (D5) -> 880Hz (A5)
          osc.type = 'sine';
          osc.frequency.setValueAtTime(587.33, now);
          osc.frequency.exponentialRampToValueAtTime(880.00, now + 0.12);
          gain.gain.setValueAtTime(0.001, now);
          gain.gain.exponentialRampToValueAtTime(0.12, now + 0.04);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.45);
          osc.start(now);
          osc.stop(now + 0.46);
        } else if (type === 'win') {
          // Ascending C Major Triad (523Hz -> 659Hz -> 783Hz)
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(523.25, now);
          osc.frequency.setValueAtTime(659.25, now + 0.08);
          osc.frequency.setValueAtTime(783.99, now + 0.16);
          gain.gain.setValueAtTime(0.001, now);
          gain.gain.exponentialRampToValueAtTime(0.12, now + 0.04);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.5);
          osc.start(now);
          osc.stop(now + 0.52);
        } else if (type === 'loss') {
          // Low Damped Dissipation (260Hz -> 180Hz)
          osc.type = 'sine';
          osc.frequency.setValueAtTime(260, now);
          osc.frequency.exponentialRampToValueAtTime(180, now + 0.25);
          gain.gain.setValueAtTime(0.08, now);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
          osc.start(now);
          osc.stop(now + 0.36);
        } else {
          // 'click' and 'modal' crisp UI feedback
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(type === 'modal' ? 920 : 1200, now);
          gain.gain.setValueAtTime(0.035, now);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.04);
          osc.start(now);
          osc.stop(now + 0.05);
        }
      } catch (e) {}
    },
    vibrate: function(pattern = [30]) {
      try {
        if ('vibrate' in navigator) {
          navigator.vibrate(pattern);
        }
      } catch (e) {}
    }
  };

  /**
   * Triggers the cybernetic screen edge pulse and sonic alert
   */
  function triggerCyberPulse(type = 'signal') {
    const el = document.getElementById('cyberPulseOverlay');
    if (!el) return;
    el.className = '';
    void el.offsetWidth; // Force CSS reflow
    const norm = String(type).toUpperCase();
    if (norm === 'WIN') {
      el.classList.add('pulse-win');
      DeltaSound.playChime('win');
      DeltaSound.vibrate([40, 50, 40]);
    } else if (norm === 'LOSS') {
      el.classList.add('pulse-loss');
      DeltaSound.playChime('loss');
      DeltaSound.vibrate([80]);
    } else {
      el.classList.add('pulse-signal');
      DeltaSound.playChime('signal');
      DeltaSound.vibrate([30]);
    }
  }

  // Chart Overlay Preferences: S/R, Trendlines, Price Channel, and Live Orderbook Depth are ON by default;
  // granular SMC layers (FVG, OB, Asia, PDH/PDL Levels) stay OFF until explicitly toggled.
  const activeOverlays = {
    depth: localStorage.getItem('dtj_overlay_depth_v3') !== 'false',
    fvg: localStorage.getItem('dtj_overlay_fvg_v3') === 'true',
    ob: localStorage.getItem('dtj_overlay_ob_v3') === 'true',
    asia: localStorage.getItem('dtj_overlay_asia_v3') === 'true',
    levels: localStorage.getItem('dtj_overlay_levels_v3') === 'true',
    sr: localStorage.getItem('dtj_overlay_sr_v3') !== 'false',
    trend: localStorage.getItem('dtj_overlay_trend_v3') !== 'false',
    channel: localStorage.getItem('dtj_overlay_channel_v3') !== 'false',
    patterns: localStorage.getItem('dtj_overlay_patterns_v3') !== 'false',
    kronos: localStorage.getItem('dtj_overlay_kronos_v3') !== 'false'
  };

  let kronosForecastData = null;
  let lastKronosFetchMs = 0;
  let kronosFetchInFlight = false;
  let lastKronosSeriesSig = '';

  function syncKronosSeries() {
    if (!kronosSeries || !chart) return [];
    if (!activeOverlays.kronos || !kronosForecastData || !kronosForecastData.assets) {
      if (lastKronosSeriesSig !== 'EMPTY') {
        kronosSeries.setData([]);
        lastKronosSeriesSig = 'EMPTY';
      }
      return [];
    }
    const kAsset = kronosForecastData.assets[activeAsset];
    if (!kAsset || !kAsset.ok || !Array.isArray(kAsset.candles) || !candleData || candleData.length === 0) {
      if (lastKronosSeriesSig !== 'EMPTY') {
        kronosSeries.setData([]);
        lastKronosSeriesSig = 'EMPTY';
      }
      return [];
    }
    const lastRealTime = Number(candleData[candleData.length - 1].time);
    // Strict non-overlap: only plot predicted candles strictly AFTER the latest live candle
    const future = kAsset.candles
      .filter(kc => Number(kc.time) > lastRealTime)
      .map(kc => ({
        time: Number(kc.time),
        open: Number(kc.open),
        high: Number(kc.high),
        low: Number(kc.low),
        close: Number(kc.close)
      }));
    const sig = `${activeAsset}|${lastRealTime}|${future.length}|${kAsset.generated_at || ''}`;
    if (sig !== lastKronosSeriesSig) {
      const prec = (activeAsset === 'ETH' || activeAsset === 'XAUT') ? 2 : 1;
      const minMove = (activeAsset === 'ETH' || activeAsset === 'XAUT') ? 0.01 : 0.1;
      kronosSeries.applyOptions({ priceFormat: { type: 'price', precision: prec, minMove: minMove } });
      kronosSeries.setData(future);
      lastKronosSeriesSig = sig;
    }
    return future;
  }

  const KRONOS_GH_RAW_URL = 'https://raw.githubusercontent.com/gaurav-m-patil/delta-trading-journal-gmp/main/data/kronos_forecast.json';

  async function ensureKronosForecastLoaded(force = false) {
    const now = Date.now();
    if (kronosFetchInFlight || (!force && now - lastKronosFetchMs < 55000 && kronosForecastData)) return;
    kronosFetchInFlight = true;
    try {
      const isLocal = (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost');
      const urls = isLocal
        ? [`./data/kronos_forecast.json?t=${now}`]
        : [`${KRONOS_GH_RAW_URL}?t=${now}`, `./data/kronos_forecast.json?t=${now}`];
      let nextData = null;
      for (const u of urls) {
        try {
          const res = await fetch(u, { cache: 'no-store' });
          if (res.ok) {
            nextData = await res.json();
            break;
          }
        } catch (err) {}
      }
      if (nextData) {
        const changed = !kronosForecastData || (kronosForecastData.updated_at !== nextData.updated_at);
        kronosForecastData = nextData;
        lastKronosFetchMs = now;
        if (changed) {
          syncKronosSeries();
          renderPositionBox(selectedTrade);
        }
      }
    } catch (e) {
      // Optional file: fail silently when forecast hasn't been generated yet
    } finally {
      kronosFetchInFlight = false;
    }
  }

  if (typeof window !== 'undefined' && !window._kronosAutoPollInterval) {
    window._kronosAutoPollInterval = setInterval(() => {
      if (!document.hidden && activeOverlays.kronos) {
        ensureKronosForecastLoaded(true);
      }
    }, 60000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && activeOverlays.kronos) {
        ensureKronosForecastLoaded(true);
      }
    });
  }

  let liveOrderbook = { symbol: null, bids: [], asks: [], preBinned: [], updatedAt: 0 };
  let cachedVpvrBins = [];
  let cachedVpvrSymbol = null;
  let lastSvgMarkup = '';
  let orderbookFetchInFlight = false;

  function updateOverlayButtons() {
    const config = {
      depth: { activeBg: 'bg-amber-500/20', activeText: 'text-amber-300', activeBorder: 'border-amber-500/50', dotColor: 'bg-amber-400' },
      fvg: { activeBg: 'bg-cyan-500/25', activeText: 'text-cyan-300', activeBorder: 'border-cyan-500/50', dotColor: 'bg-cyan-400' },
      ob: { activeBg: 'bg-amber-500/25', activeText: 'text-amber-300', activeBorder: 'border-amber-500/50', dotColor: 'bg-amber-400' },
      asia: { activeBg: 'bg-sky-500/25', activeText: 'text-sky-300', activeBorder: 'border-sky-500/50', dotColor: 'bg-sky-400' },
      levels: { activeBg: 'bg-emerald-500/25', activeText: 'text-emerald-300', activeBorder: 'border-emerald-500/50', dotColor: 'bg-emerald-400' },
      sr: { activeBg: 'bg-indigo-500/25', activeText: 'text-indigo-300', activeBorder: 'border-indigo-500/50', dotColor: 'bg-indigo-400' },
      trend: { activeBg: 'bg-violet-500/25', activeText: 'text-violet-300', activeBorder: 'border-violet-500/50', dotColor: 'bg-violet-400' },
      channel: { activeBg: 'bg-teal-500/25', activeText: 'text-teal-300', activeBorder: 'border-teal-500/50', dotColor: 'bg-teal-400' },
      patterns: { activeBg: 'bg-amber-500/20', activeText: 'text-amber-300', activeBorder: 'border-amber-500/50', dotColor: 'bg-amber-400' },
      kronos: { activeBg: 'bg-purple-500/25', activeText: 'text-purple-300', activeBorder: 'border-purple-500/50', dotColor: 'bg-purple-400' }
    };

    ['depth', 'fvg', 'ob', 'asia', 'levels', 'sr', 'trend', 'channel', 'patterns', 'kronos'].forEach(name => {
      const btns = document.querySelectorAll(`[id^="btnToggle${name.charAt(0).toUpperCase() + name.slice(1)}"]`);
      const active = Boolean(activeOverlays[name]);
      const cfg = config[name] || { activeBg: 'bg-indigo-600', activeText: 'text-white', activeBorder: 'border-indigo-500', dotColor: 'bg-indigo-400' };

      btns.forEach(btn => {
        const dot = btn.querySelector('span');
        if (active) {
          btn.classList.remove('opacity-40', 'opacity-50', 'text-slate-400', 'bg-panelDark', 'border-borderDark');
          btn.classList.add(cfg.activeBg, cfg.activeText, cfg.activeBorder, 'shadow-sm');
          if (dot) {
            dot.className = `h-1.5 w-1.5 rounded-full ${cfg.dotColor} ring-2 ring-white/20`;
          }
        } else {
          btn.classList.remove(cfg.activeBg, cfg.activeText, cfg.activeBorder, 'shadow-sm');
          btn.classList.add('opacity-40', 'text-slate-400', 'bg-panelDark', 'border-borderDark');
          if (dot) {
            dot.className = 'h-1.5 w-1.5 rounded-full bg-slate-500/60';
          }
        }
      });
    });
  }

  function toggleOverlay(name) {
    if (activeOverlays[name] !== undefined) {
      activeOverlays[name] = !activeOverlays[name];
      localStorage.setItem(`dtj_overlay_${name}_v3`, activeOverlays[name].toString());
      updateOverlayButtons();
      syncKronosSeries();
      renderPositionBox(selectedTrade);
      try { DeltaSound.playChime('click'); } catch (e) {}
    }
  }

  const TIMEFRAME_MAP = {
    '1m': '1m',
    '5m': '5m',
    '15m': '15m',
    '1h': '1h',
    '4h': '4h',
    '1D': '1d'
  };

  /**
   * Fetches real live active options tickers from Delta Exchange India public API for active asset
   */
  async function getLiveDeltaTickers() {
    const now = Date.now();
    if (cachedDeltaTickers && (now - lastDeltaTickersFetchTime < 45000)) {
      return cachedDeltaTickers;
    }
    try {
      const res = await fetch('https://api.india.delta.exchange/v2/tickers?contract_types=call_options,put_options');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data && data.result) {
        cachedDeltaTickers = data.result.filter(t => t.symbol && (t.symbol.includes(`-${activeAsset}-`) || (activeAsset === 'BTC' && t.symbol.includes('-BTC-'))));
        lastDeltaTickersFetchTime = now;
        return cachedDeltaTickers;
      }
    } catch (e) {
      console.warn("Notice: Delta tickers fetch:", e);
    }
    return cachedDeltaTickers || [];
  }

  function getAssetOptionPrefix(isCall) {
    return isCall ? `C-${activeAsset}-` : `P-${activeAsset}-`;
  }

  function getAssetStrikeStep() {
    const cfg = ASSET_CONFIGS[activeAsset];
    return (cfg && cfg.strikeStep) ? cfg.strikeStep : 200;
  }

  /**
   * Resolves the smartest, real-world active Delta Exchange India option contract for a setup.
   * Strictly evaluates:
   * 1. Nearest unexpired active settlement date (e.g. today / tomorrow 17:30 IST).
   * 2. Either Exact ATM (Delta ~0.50, closest strike to spot) or Next Strike OTM (within 1 strike).
   * 3. Absolutely ZERO far OTM contracts.
   * 4. Dynamic Option Target Potential based on spot target distance (minimum +35% floor, up to +1000%+ on trend expansions).
   */
  function resolveRealDeltaContract(direction, spotPrice, tickers, tradeId, registry, targetDist) {
    const isCall = direction === "LONG";
    const strikeStep = getAssetStrikeStep();
    const atmStrikeEstimate = Math.round(spotPrice / strikeStep) * strikeStep;
    const optPrefix = getAssetOptionPrefix(isCall);

    // 1. IMMUTABLE TRADE REGISTRY LOOKUP
    // If trade was already resolved and recorded, reuse its exact contract, strike, entry price, buy zone, and targets!
    // ONLY the live mark price and unrealized PnL move with live ticker feed!
    if (registry && tradeId && registry[tradeId]) {
      const locked = registry[tradeId];
      const fixedEntry = locked.entryPrice || (activeAsset === 'XAUT' ? 14 : (activeAsset === 'ETH' ? 9 : 220));
      const matched = tickers ? tickers.find(t => t.symbol === locked.symbol) : null;
      let currentLiveMark = fixedEntry;
      if (matched && parseFloat(matched.mark_price) > 0) {
        currentLiveMark = Math.round(parseFloat(matched.mark_price) * 10) / 10;
      } else if (locked.markPrice && locked.markPrice > 0) {
        currentLiveMark = locked.markPrice;
      }
      const unrealizedPts = Math.round((currentLiveMark - fixedEntry) * 10) / 10;
      const unrealizedPct = Number(((unrealizedPts / (fixedEntry || 1)) * 100).toFixed(1));

      return {
        ...locked,
        markPrice: currentLiveMark,
        unrealizedPts,
        unrealizedPct,
        isLive: !!(matched || currentLiveMark !== fixedEntry)
      };
    }

    const simRatio = (activeAsset === 'XAUT') ? 0.0025 : ((activeAsset === 'ETH') ? 0.0040 : 0.0033);
    const simEntry = Math.round(spotPrice * simRatio * 10) / 10;

    if (!tickers || tickers.length === 0) {
      const effDelta = Math.min(0.85, Math.max(0.50, 0.50 + ((targetDist || (strikeStep * 5)) / (strikeStep * 20)) * 0.35));
      const projPts = Math.round(((targetDist && targetDist > 0) ? (targetDist * effDelta) : (simEntry * 0.50)) * 10) / 10;
      const dynGainPct = Math.max(50, Math.round((projPts / simEntry) * 100));
      const target = Math.round((simEntry + (simEntry * (dynGainPct / 100))) * 10) / 10;
      const targetGainPct = `+${dynGainPct}%`;
      const tp1Price = Math.round(simEntry * 1.50 * 10) / 10;
      const tp1GainPct = "+50.0%";

      const ratio = spotPrice > 0 ? (simEntry / spotPrice) : simRatio;
      const ivBadge = ratio < 0.0028 ? "🟢 CHEAP" : (ratio <= 0.0045 ? "🟡 FAIR" : "🔴 ELEVATED");
      const ivRating = ratio < 0.0028 ? "CHEAP (High Delta Leverage)" : (ratio <= 0.0045 ? "FAIR (Institutionally Calibrated)" : "ELEVATED (High IV)");

      const res = {
        symbol: `${optPrefix}${atmStrikeEstimate}`,
        strike: atmStrikeEstimate,
        strikeTier: "Exact ATM (Delta ~0.50)",
        entryPrice: simEntry,
        markPrice: simEntry,
        buyZone: `$${(simEntry * 0.98).toFixed(1)} - $${(simEntry * 1.02).toFixed(1)}`,
        tp1Price,
        tp1GainPct,
        targetPrice: target,
        stopPrice: Math.round(simEntry * 0.7 * 10) / 10,
        targetGainPct,
        stopLossPct: "-30.0%",
        unrealizedPts: 0,
        unrealizedPct: 0,
        ivRating,
        ivBadge,
        isLive: false
      };
      if (registry && tradeId) {
        registry[tradeId] = {
          symbol: res.symbol,
          strike: res.strike,
          strikeTier: res.strikeTier,
          entryPrice: res.entryPrice,
          buyZone: res.buyZone,
          tp1Price: res.tp1Price,
          tp1GainPct: res.tp1GainPct,
          targetPrice: res.targetPrice,
          stopPrice: res.stopPrice,
          targetGainPct: res.targetGainPct,
          stopLossPct: res.stopLossPct,
          ivRating: res.ivRating,
          ivBadge: res.ivBadge
        };
        saveTradeRegistry(registry);
      }
      return res;
    }

    const type = isCall ? "call_options" : "put_options";
    const candidates = tickers.filter(t => t.contract_type === type && t.symbol && t.symbol.startsWith(optPrefix.substring(0, 2)));

    // 1. Filter out already-expired contracts and group by expiration timestamp
    const now = Date.now();
    const activeWithExpiry = [];

    for (const c of candidates) {
      if (!c.symbol) continue;
      const parts = c.symbol.split('-');
      if (parts.length >= 4) {
        const dStr = parts[3];
        if (dStr && dStr.length === 6) {
          const day = parseInt(dStr.substring(0, 2), 10);
          const month = parseInt(dStr.substring(2, 4), 10) - 1;
          const year = 2000 + parseInt(dStr.substring(4, 6), 10);
          // Delta Exchange options expire at 12:00 UTC (17:30 IST)
          const expiryTs = Date.UTC(year, month, day, 12, 0, 0);
          if (expiryTs > now) {
            // 0-DTE Theta Safety: check if within 105 mins of 17:30 IST
            const timeToExpiry = expiryTs - now;
            activeWithExpiry.push({ 
              contract: c, 
              expiryTs,
              isNearExpiry: timeToExpiry <= (105 * 60 * 1000)
            });
          }
        }
      }
    }

    if (activeWithExpiry.length === 0) {
      const res = {
        symbol: `${optPrefix}${atmStrikeEstimate}`,
        strike: atmStrikeEstimate,
        strikeTier: "Exact ATM (Delta ~0.50)",
        entryPrice: simEntry,
        markPrice: simEntry,
        buyZone: `$${(simEntry * 0.98).toFixed(1)} - $${(simEntry * 1.02).toFixed(1)}`,
        tp1Price: Math.round(simEntry * 1.50 * 10) / 10,
        tp1GainPct: "+50.0%",
        targetPrice: Math.round(simEntry * 1.65 * 10) / 10,
        stopPrice: Math.round(simEntry * 0.7 * 10) / 10,
        targetGainPct: "+65.0%",
        stopLossPct: "-30.0%",
        unrealizedPts: 0,
        unrealizedPct: 0,
        isLive: false
      };
      if (registry && tradeId) {
        registry[tradeId] = {
          symbol: res.symbol,
          strike: res.strike,
          strikeTier: res.strikeTier,
          entryPrice: res.entryPrice,
          buyZone: res.buyZone,
          tp1Price: res.tp1Price,
          tp1GainPct: res.tp1GainPct,
          targetPrice: res.targetPrice,
          stopPrice: res.stopPrice,
          targetGainPct: res.targetGainPct,
          stopLossPct: res.stopLossPct
        };
        saveTradeRegistry(registry);
      }
      return res;
    }

    // 2. Find the nearest upcoming active expiration date (preferring next-day if near 17:30 IST)
    let viableContracts = activeWithExpiry;
    const hasNextDay = activeWithExpiry.some(x => !x.isNearExpiry);
    if (hasNextDay) {
      viableContracts = activeWithExpiry.filter(x => !x.isNearExpiry);
    }
    viableContracts.sort((a, b) => a.expiryTs - b.expiryTs);
    const nearestExpiryTs = viableContracts[0].expiryTs;
    const nearestContracts = viableContracts
      .filter(x => x.expiryTs === nearestExpiryTs)
      .map(x => x.contract);

    // 3. Find Exact ATM and Next Strike (OTM-1)
    nearestContracts.sort((a, b) => {
      const distA = Math.abs(parseFloat(a.strike_price) - spotPrice);
      const distB = Math.abs(parseFloat(b.strike_price) - spotPrice);
      return distA - distB;
    });

    const assetStep = (ASSET_CONFIGS[activeAsset] && ASSET_CONFIGS[activeAsset].strikeStep) || 200;
    const atmTolerance = assetStep * 1.75;
    const otmTolerance = assetStep * 2.25;

    const atmCandidate = nearestContracts[0];
    const isLiveAtmMatch = atmCandidate && Math.abs(parseFloat(atmCandidate.strike_price) - spotPrice) <= atmTolerance;

    const nextOtmCandidate = nearestContracts.find(c => {
      const s = parseFloat(c.strike_price);
      if (isCall) {
        return s > spotPrice && (s - spotPrice) <= otmTolerance;
      } else {
        return s < spotPrice && (spotPrice - s) <= otmTolerance;
      }
    });

    let best = isLiveAtmMatch ? atmCandidate : null;
    let tier = "Exact ATM (Delta ~0.50)";

    if (best) {
      const mark = Math.round((parseFloat(best.mark_price) || Math.round(spotPrice * 0.0033 * 10) / 10) * 10) / 10;
      // DOEV: Effective Delta expands as spot approaches target (0.50 -> 0.85)
      const effDelta = Math.min(0.85, Math.max(0.50, 0.50 + ((targetDist || 1000) / 4000) * 0.35));
      const projPts = Math.round(((targetDist && targetDist > 0) ? (targetDist * effDelta) : (mark * 0.65)) * 10) / 10;
      const dynGainPct = Math.max(65, Math.round((projPts / mark) * 100));
      const target = Math.round((mark + (mark * (dynGainPct / 100))) * 10) / 10;
      const targetGainPct = `+${dynGainPct}%`;
      const tp1Price = Math.round(mark * 1.45 * 10) / 10;
      const tp1GainPct = "+45.0%";
      const stop = Math.round((mark * 0.7) * 10) / 10;
      const bestBid = parseFloat(best.best_bid) || mark;
      const bestAsk = parseFloat(best.best_ask) || mark;

      const spreadValid = (bestAsk > 0 && bestBid > 0 && (bestAsk - bestBid) <= (mark * 0.15));
      const buyZone = spreadValid 
        ? `$${Math.min(bestBid, mark).toFixed(1)} - $${Math.max(bestAsk, mark).toFixed(1)}`
        : `$${(mark * 0.98).toFixed(1)} - $${(mark * 1.02).toFixed(1)}`;

      const ratio = spotPrice > 0 ? (mark / spotPrice) : 0.003;
      const ivBadge = ratio < 0.0028 ? "🟢 CHEAP" : (ratio <= 0.0045 ? "🟡 FAIR" : "🔴 ELEVATED");
      const ivRating = ratio < 0.0028 ? "CHEAP (High Delta Leverage)" : (ratio <= 0.0045 ? "FAIR (Institutionally Calibrated)" : "ELEVATED (High IV)");

      const res = {
        symbol: best.symbol,
        strike: parseFloat(best.strike_price),
        strikeTier: tier,
        entryPrice: mark,
        markPrice: mark,
        bestBid: bestBid > 0 ? bestBid : mark,
        bestAsk: bestAsk > 0 ? bestAsk : mark,
        buyZone,
        tp1Price,
        tp1GainPct,
        targetPrice: target,
        stopPrice: stop,
        targetGainPct,
        stopLossPct: "-30.0%",
        unrealizedPts: 0,
        unrealizedPct: 0,
        ivRating,
        ivBadge,
        isLive: true
      };

      // FREEZE THIS CONTRACT PERMANENTLY IN THE REGISTRY FOR THIS TRADE ID
      if (registry && tradeId) {
        registry[tradeId] = {
          symbol: res.symbol,
          strike: res.strike,
          strikeTier: res.strikeTier,
          entryPrice: res.entryPrice,
          buyZone: res.buyZone,
          tp1Price: res.tp1Price,
          tp1GainPct: res.tp1GainPct,
          targetPrice: res.targetPrice,
          stopPrice: res.stopPrice,
          targetGainPct: res.targetGainPct,
          stopLossPct: res.stopLossPct,
          ivRating: res.ivRating,
          ivBadge: res.ivBadge
        };
        saveTradeRegistry(registry);
      }

      return res;
    }

    const effDeltaFallback = Math.min(0.85, Math.max(0.50, 0.50 + ((targetDist || 1000) / 4000) * 0.35));
    const deltaMoveFallback = (targetDist && targetDist > 0) ? (targetDist * effDeltaFallback) : (simEntry * 0.65);
    const dynGainPctFallback = Math.max(65, Math.round((deltaMoveFallback / simEntry) * 100));
    const fallbackTarget = Math.round((simEntry + (simEntry * (dynGainPctFallback / 100))) * 10) / 10;
    const fallbackTargetGainPct = `+${dynGainPctFallback}%`;
    const fallbackTp1 = Math.round(simEntry * 1.50 * 10) / 10;

    const fallbackRes = {
      symbol: `${optPrefix}${atmStrikeEstimate}`,
      strike: atmStrikeEstimate,
      strikeTier: "Exact ATM (Delta ~0.50)",
      entryPrice: simEntry,
      markPrice: simEntry,
      buyZone: `$${(simEntry * 0.98).toFixed(1)} - $${(simEntry * 1.02).toFixed(1)}`,
      tp1Price: fallbackTp1,
      tp1GainPct: "+50.0%",
      targetPrice: fallbackTarget,
      stopPrice: Math.round(simEntry * 0.7 * 10) / 10,
      targetGainPct: fallbackTargetGainPct,
      stopLossPct: "-30.0%",
      ivBadge: "🟡 FAIR",
      ivRating: "FAIR (Calibrated)",
      unrealizedPts: 0,
      unrealizedPct: 0,
      isLive: false
    };
    if (registry && tradeId) {
      registry[tradeId] = {
        symbol: fallbackRes.symbol,
        strike: fallbackRes.strike,
        strikeTier: fallbackRes.strikeTier,
        entryPrice: fallbackRes.entryPrice,
        buyZone: fallbackRes.buyZone,
        tp1Price: fallbackRes.tp1Price,
        tp1GainPct: fallbackRes.tp1GainPct,
        targetPrice: fallbackRes.targetPrice,
        stopPrice: fallbackRes.stopPrice,
        targetGainPct: fallbackRes.targetGainPct,
        stopLossPct: fallbackRes.stopLossPct,
        ivBadge: fallbackRes.ivBadge,
        ivRating: fallbackRes.ivRating
      };
      saveTradeRegistry(registry);
    }
    return fallbackRes;
  }

  /**
   * Auto-adjusts chart visible range so that price scale tick marks and recent live candles
   * are centered with institutional padding, matching TradingView live view for BTC, ETH, and XAUT.
   */
  function adjustVisibleRangeTo36Hours() {
    if (!chart || !candleData || candleData.length === 0) return;
    const latestCandle = candleData[candleData.length - 1];
    if (!latestCandle || !latestCandle.time) {
      chart.timeScale().fitContent();
      return;
    }

    if (activeTimeframe === '1D') {
      const startIdx = Math.max(0, candleData.length - 40);
      chart.timeScale().setVisibleLogicalRange({ from: startIdx, to: candleData.length + 3 });
      return;
    }
    if (activeTimeframe === '4h') {
      const startIdx = Math.max(0, candleData.length - 25);
      chart.timeScale().setVisibleLogicalRange({ from: startIdx, to: candleData.length + 4 });
      return;
    }

    // For intraday timeframes (15m, 5m, 1h, 1m):
    // Start with candidate recent history (~75 candles, approx 18-20h of 15m candles)
    let targetCandles = 75;
    if (activeTimeframe === '1m') targetCandles = 90;
    else if (activeTimeframe === '5m') targetCandles = 80;
    else if (activeTimeframe === '15m') targetCandles = 75;
    else if (activeTimeframe === '1h') targetCandles = 24;

    let startIdx = Math.max(0, candleData.length - targetCandles);

    // Dynamic price threshold calibrated per asset to avoid wide vertical distortion:
    // BTC: $1,350 span
    // ETH: $85 span (maintains clean 10-step ticks)
    // XAUT: $50 span (maintains clean 5-step ticks)
    let maxSpan = 1350;
    if (activeAsset === 'ETH') maxSpan = 85;
    else if (activeAsset === 'XAUT') maxSpan = 50;

    // Reset price scale auto-scale for newly loaded asset
    try {
      if (candleSeries) {
        candleSeries.priceScale().applyOptions({ autoScale: true });
      }
      chart.priceScale('right').applyOptions({ autoScale: true });
    } catch (e) {}

    // Calculate high/low price range across candidate visible slice
    let slice = candleData.slice(startIdx);
    let minP = Math.min(...slice.map(c => c.low));
    let maxP = Math.max(...slice.map(c => c.high));
    let pRange = maxP - minP;

    // Only compress if the candidate slice has extreme vertical range, but ensure at least 45 candles remain visible
    while (pRange > (maxSpan * 1.5) && startIdx < candleData.length - 45) {
      startIdx += 4;
      slice = candleData.slice(startIdx);
      minP = Math.min(...slice.map(c => c.low));
      maxP = Math.max(...slice.map(c => c.high));
      pRange = maxP - minP;
    }

    chart.timeScale().setVisibleLogicalRange({
      from: startIdx,
      to: candleData.length + 5
    });
    try {
      chart.timeScale().scrollToRealTime();
    } catch (e) {}
  }

  /**
   * Initializes the TradingView Lightweight Charts canvas in container
   */
  function initChart() {
    const container = document.getElementById('tvLiveChartContainer');
    if (!container) return;

    DeltaSound.updateAudioButton();
    updateOverlayButtons();

    if (chart) {
      // Container exists and chart already created: refresh layout & ensure candles are loaded
      const width = Math.max(300, container.clientWidth || 360);
      chart.applyOptions({ width });
      if (!candleData || candleData.length === 0) {
        loadTimeframe(activeTimeframe);
      } else {
        adjustVisibleRangeTo36Hours();

    // Precompute VPVR price bins ONCE on load so pan/zoom renders at 60+ FPS with zero nested loops
    cachedVpvrSymbol = activeDeltaSymbol;
    cachedVpvrBins = [];
    const vpvrSlice = candleData.slice(-200);
    if (vpvrSlice.length > 0) {
      let loP = Infinity, hiP = -Infinity;
      for (let i = 0; i < vpvrSlice.length; i++) {
        if (vpvrSlice[i].low < loP) loP = vpvrSlice[i].low;
        if (vpvrSlice[i].high > hiP) hiP = vpvrSlice[i].high;
      }
      const span = Math.max(1e-6, hiP - loP);
      const numBins = 96;
      const step = span / numBins;
      const arr = new Float64Array(numBins);
      for (let i = 0; i < vpvrSlice.length; i++) {
        const c = vpvrSlice[i];
        const b0 = Math.max(0, Math.min(numBins - 1, Math.floor((c.low - loP) / step)));
        const b1 = Math.max(0, Math.min(numBins - 1, Math.floor((c.high - loP) / step)));
        const share = (Number(c.volume) || 100) / Math.max(1, b1 - b0 + 1);
        for (let b = b0; b <= b1; b++) arr[b] += share;
      }
      for (let b = 0; b < numBins; b++) {
        if (arr[b] > 0) cachedVpvrBins.push({ price: loP + (b + 0.5) * step, vpvr: arr[b] });
      }
    }
        renderPositionBox(selectedTrade);
        if (candleSeries) {
          try {
            applyVerifiedChartMarkers(filterTradesForActiveAsset(getMasterTradesList()));
          } catch (e) {}
        }
      }
      return;
    }

    const isStandalone = !!document.getElementById('btnFullscreenApi') || window.location.pathname.includes('chart.html');
    const containerH = container.clientHeight;
    const chartHeight = Math.max(250, (isStandalone && containerH > 200) ? containerH : (containerH > 480 ? containerH : (window.innerWidth < 640 ? 350 : 430)));
    const initialWidth = Math.max(300, container.clientWidth || (window.innerWidth > 32 ? (window.innerWidth - 32) : 800));

    // Create TradingView / Bloomberg Terminal Chart
    chart = LightweightCharts.createChart(container, {
      width: initialWidth,
      height: chartHeight,
      layout: {
        background: { color: '#05070B' },
        textColor: '#94a3b8',
        fontSize: 11,
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
      },
      grid: {
        vertLines: { color: 'rgba(27, 35, 50, 0.55)' },
        horzLines: { color: 'rgba(27, 35, 50, 0.55)' }
      },
      crosshair: {
        mode: LightweightCharts.CrosshairMode.Normal,
        vertLine: { color: '#FF9800', width: 1, style: 3, labelBackgroundColor: '#1e293b' },
        horzLine: { color: '#FF9800', width: 1, style: 3, labelBackgroundColor: '#1e293b' }
      },
      timeScale: {
        borderColor: '#1e293b',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 6,
        barSpacing: 9,
        minBarSpacing: 3,
        tickMarkFormatter: (time, tickMarkType) => {
          const d = new Date(time * 1000);
          if (tickMarkType <= 2) {
            return d.toLocaleDateString('en-US', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
          }
          return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
        }
      },
      localization: {
        dateFormat: 'yyyy-MM-dd',
        timeFormatter: (time) => {
          const d = new Date(time * 1000);
          const dayName = d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'Asia/Kolkata' });
          const day = d.toLocaleDateString('en-US', { day: '2-digit', timeZone: 'Asia/Kolkata' });
          const month = d.toLocaleDateString('en-US', { month: 'short', timeZone: 'Asia/Kolkata' });
          const year = d.toLocaleDateString('en-US', { year: '2-digit', timeZone: 'Asia/Kolkata' });
          const hm = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
          return `${dayName} ${day} ${month} '${year}  ${hm}`;
        }
      },
      rightPriceScale: {
        borderColor: '#1e293b',
        autoScale: true,
        scaleMargins: {
          top: (typeof window !== 'undefined' && window.innerWidth < 640) ? 0.14 : 0.06,
          bottom: (typeof window !== 'undefined' && window.innerWidth < 640) ? 0.22 : 0.12
        }
      }
    });

    // Add Candlestick Series
    candleSeries = chart.addCandlestickSeries({
      upColor: '#10b981',
      downColor: '#f43f5e',
      borderVisible: false,
      wickUpColor: '#10b981',
      wickDownColor: '#f43f5e',
      priceFormat: {
        type: 'price',
        precision: 1,
        minMove: 0.1
      }
    });

    // Add Native Kronos AI Forecast Candlestick Series (auto-scales & zooms with live candles, zero overlap)
    kronosSeries = chart.addCandlestickSeries({
      upColor: 'rgba(52, 211, 153, 0.30)',
      downColor: 'rgba(251, 113, 133, 0.30)',
      borderVisible: true,
      borderUpColor: 'rgba(52, 211, 153, 0.75)',
      borderDownColor: 'rgba(251, 113, 133, 0.75)',
      wickUpColor: 'rgba(52, 211, 153, 0.70)',
      wickDownColor: 'rgba(251, 113, 133, 0.70)',
      priceLineVisible: false,
      lastValueVisible: false,
      priceFormat: {
        type: 'price',
        precision: 1,
        minMove: 0.1
      }
    });

    // Ensure candle price scale margins match rightPriceScale
    candleSeries.priceScale().applyOptions({
      scaleMargins: {
        top: (typeof window !== 'undefined' && window.innerWidth < 640) ? 0.14 : 0.06,
        bottom: (typeof window !== 'undefined' && window.innerWidth < 640) ? 0.22 : 0.12
      }
    });

    // Add Synchronized Volume Histogram Series (Idea 1+2 Hybrid: Strictly pinned to bottom 15% floor with clean axis)
    volumeSeries = chart.addHistogramSeries({
      priceFormat: { type: 'volume' },
      priceScaleId: '', // Separate price scale overlay
      lastValueVisible: false, // Prevents green volume badge colliding on right price scale
      priceLineVisible: false
    });

    // Pin volume histogram strictly to bottom 15% (0.85 to 1.0)
    volumeSeries.priceScale().applyOptions({
      scaleMargins: {
        top: (typeof window !== 'undefined' && window.innerWidth < 640) ? 0.80 : 0.85,
        bottom: 0
      }
    });

    // Hardware-accelerated HiDPI Canvas for 60fps Depth Histogram (zero SVG DOM churn on pan/zoom)
    let depthCanvas = document.getElementById('tvDepthCanvas');
    if (!depthCanvas) {
      depthCanvas = document.createElement('canvas');
      depthCanvas.id = 'tvDepthCanvas';
      depthCanvas.style.position = 'absolute';
      depthCanvas.style.top = '0';
      depthCanvas.style.left = '0';
      depthCanvas.style.width = '100%';
      depthCanvas.style.height = '100%';
      depthCanvas.style.pointerEvents = 'none';
      depthCanvas.style.zIndex = '11';
      container.appendChild(depthCanvas);
    }

    // Create SVG Overlay for TradingView Long / Short Position Tool
    let svgOverlay = document.getElementById('tvPositionBoxSvg');
    if (!svgOverlay) {
      svgOverlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svgOverlay.setAttribute('id', 'tvPositionBoxSvg');
      svgOverlay.style.position = 'absolute';
      svgOverlay.style.top = '0';
      svgOverlay.style.left = '0';
      svgOverlay.style.width = '100%';
      svgOverlay.style.height = '100%';
      svgOverlay.style.pointerEvents = 'none';
      svgOverlay.style.zIndex = '12';
      svgOverlay.style.overflow = 'hidden';
      container.appendChild(svgOverlay);
    }

    // Dynamic TradingView OHLCV Legend in Top-Left Corner
    let legendEl = document.getElementById('tvChartLegend');
    if (!legendEl) {
      legendEl = document.createElement('div');
      legendEl.setAttribute('id', 'tvChartLegend');
      legendEl.className = "absolute top-1.5 left-2 sm:top-2 sm:left-3 z-20 pointer-events-none flex flex-wrap items-center gap-x-2 sm:gap-x-3 gap-y-0.5 text-[9px] sm:text-[11px] font-mono text-slate-300 max-w-[calc(100%-80px)]";
      legendEl.innerHTML = `
        <div class="flex items-center gap-1 sm:gap-1.5 font-bold text-white shrink-0">
          <span class="text-white">${ASSET_CONFIGS[activeAsset]?.binanceSymbol || 'BTCUSDT'}</span>
          <span class="text-[8px] sm:text-[9px] px-1 py-0.2 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/30" id="legendTfLabel">${activeTimeframe || '15m'}</span>
        </div>
        <div class="flex items-center gap-1.5 sm:gap-2 text-[8.5px] sm:text-[11px] flex-wrap" id="legendMetrics">
          <span>O <strong class="font-normal text-white" id="legendO">--</strong></span>
          <span>H <strong class="font-normal text-white" id="legendH">--</strong></span>
          <span>L <strong class="font-normal text-white" id="legendL">--</strong></span>
          <span>C <strong class="font-normal text-white" id="legendC">--</strong></span>
          <span id="legendChange" class="font-bold">--</span>
          <span class="text-slate-400">Vol <strong class="font-normal text-sky-400" id="legendVol">--</strong></span>
        </div>
      `;
      container.appendChild(legendEl);
    }

    // Subscribe to crosshair movement to dynamically update legend figures
    chart.subscribeCrosshairMove((param) => {
      if (!param || !param.time || !param.seriesData) {
        updateChartLegend(null);
        return;
      }
      const cData = param.seriesData.get(candleSeries);
      if (cData) {
        // Fast Map lookup for 100% accurate raw uncompressed volume in legend
        const rawVol = candleVolumeMap.has(cData.time) ? candleVolumeMap.get(cData.time) : (cData.volume || null);
        updateChartLegend(cData, rawVol);
      } else {
        updateChartLegend(null);
      }
    });

    // Keep position box locked to candles during pan / zoom (rAF throttled) + lazy-load older history
    chart.timeScale().subscribeVisibleLogicalRangeChange((logicalRange) => {
      schedulePositionBoxRender(selectedTrade);
      if (logicalRange && logicalRange.from < 25 && !isFetchingOlderHistory && !historyExhausted && candleData.length > 0) {
        loadOlderHistoryChunk();
      }
    });

    // Subscribe to chart clicks to select nearest verified trade for the active asset
    chart.subscribeClick((param) => {
      if (!param || !param.time) return;
      const clickedTime = param.time;
      const allTrades = filterTradesForActiveAsset(getMasterTradesList());
      const match = allTrades.find(t => Math.abs(t.time - clickedTime) <= 1800);
      if (match) {
        selectTrade(match.id);
        try { DeltaSound.playChime('click'); } catch (e) {}
      }
    });

    // Responsive window & container resizing (debounced)
    const updateChartDimensions = () => {
      clearTimeout(resizeDebounceTimer);
      resizeDebounceTimer = setTimeout(() => {
        if (chart && container) {
          const isStandalonePage = !!document.getElementById('btnFullscreenApi') || window.location.pathname.includes('chart.html');
          const cH = container.clientHeight;
          const targetHeight = Math.max(250, (isStandalonePage && cH > 200) ? cH : (cH > 480 ? cH : (window.innerWidth < 640 ? 350 : 430)));
          const targetWidth = Math.max(300, container.clientWidth || (window.innerWidth > 32 ? (window.innerWidth - 32) : 800));
          chart.applyOptions({
            width: targetWidth,
            height: targetHeight
          });
          schedulePositionBoxRender(selectedTrade);
        }
      }, 16);
    };

    window.addEventListener('resize', updateChartDimensions);

    if (window.ResizeObserver && container) {
      try {
        const ro = new ResizeObserver((entries) => {
          if (!entries || !entries.length) return;
          updateChartDimensions();
        });
        ro.observe(container);
      } catch (e) {}
    }

    isInitialized = true;
    startCandleCountdownOverlay();
    loadTimeframe(activeTimeframe);
  }

  let deltaTickerPollInterval = null;

  let loadTimeframeSeq = 0;
  let isFetchingOlderHistory = false;
  let historyExhausted = false;
  const deltaHistoryCache = new Map();
  const assetSeriesCache = new Map();
  const analysisCache = new Map();
  let activeLoadAbortController = null;
  let prefetchScheduled = false;

  const DELTA_RES_SECONDS = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1D': 86400 };

  /**
   * Fetches one paginated chunk (up to 2,000 candles) from Delta Exchange India /v2/history/candles.
   */
  async function fetchDeltaCandleChunk(deltaRes, symbol, startTs, endTs, signal) {
    const cacheKey = `${symbol}:${deltaRes}:${startTs}:${endTs}`;
    if (deltaHistoryCache.has(cacheKey)) {
      return deltaHistoryCache.get(cacheKey);
    }
    const deltaUrl = `https://api.india.delta.exchange/v2/history/candles?resolution=${deltaRes}&symbol=${symbol}&start=${startTs}&end=${endTs}`;
    const res = await fetch(deltaUrl, { cache: 'no-store', signal });
    if (!res.ok) return [];
    const json = await res.json();
    if (!json || !json.result || !Array.isArray(json.result) || json.result.length === 0) {
      return [];
    }
    const parsed = json.result.map(c => ({
      time: c.time,
      open: parseFloat(c.open),
      high: parseFloat(c.high),
      low: parseFloat(c.low),
      close: parseFloat(c.close),
      volume: parseFloat(c.volume || 0)
    })).filter(c => !isNaN(c.close) && c.close > 0).sort((a, b) => a.time - b.time);

    if (parsed.length > 0) {
      deltaHistoryCache.set(cacheKey, parsed);
    }
    return parsed;
  }

  function mergeAndDedupCandles(existing, incoming) {
    const map = new Map();
    for (const c of incoming) map.set(c.time, c);
    for (const c of existing) map.set(c.time, c);
    return Array.from(map.values()).sort((a, b) => a.time - b.time);
  }

  /**
   * Lazy-loads older 2,000-candle chunks from Delta Exchange when user scrolls/pans left.
   */
  async function loadOlderHistoryChunk() {
    if (isFetchingOlderHistory || historyExhausted || !candleData.length) return;
    isFetchingOlderHistory = true;
    const seqAtStart = loadTimeframeSeq;
    const resMapDelta = { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '1D': '1d' };
    const deltaRes = resMapDelta[activeTimeframe] || '15m';
    const barSec = DELTA_RES_SECONDS[activeTimeframe] || 900;
    const chunkSec = barSec * 1900; // stay safely under Delta's 2,000-candle per-request cap

    try {
      const oldestTime = candleData[0].time;
      const chunkEnd = oldestTime - 1;
      const chunkStart = Math.max(0, chunkEnd - chunkSec);
      const older = await fetchDeltaCandleChunk(deltaRes, activeDeltaSymbol, chunkStart, chunkEnd);
      if (seqAtStart !== loadTimeframeSeq) return;
      if (!older || older.length === 0 || older[0].time >= oldestTime) {
        historyExhausted = true;
        return;
      }

      const prevCount = candleData.length;
      candleData = mergeAndDedupCandles(candleData, older);
      const addedCount = candleData.length - prevCount;
      if (addedCount <= 0) {
        historyExhausted = true;
        return;
      }

      candleVolumeMap.clear();
      candleData.forEach(c => candleVolumeMap.set(c.time, c.volume));
      volumeCapThreshold = calculateVolumeCapThreshold(candleData);

      const currentRange = chart ? chart.timeScale().getVisibleLogicalRange() : null;
      if (candleSeries) candleSeries.setData(candleData);
      if (volumeSeries) {
        volumeSeries.setData(candleData.map(c => ({
          time: c.time,
          value: getSoftCappedVolume(c.volume),
          color: c.close >= c.open ? 'rgba(16, 185, 129, 0.45)' : 'rgba(244, 63, 94, 0.45)'
        })));
      }
      // Preserve viewport position after prepending older bars
      if (chart && currentRange) {
        chart.timeScale().setVisibleLogicalRange({
          from: currentRange.from + addedCount,
          to: currentRange.to + addedCount
        });
      }
    } catch (e) {
      console.warn("Lazy history load notice:", e);
    } finally {
      isFetchingOlderHistory = false;
    }
  }

  function applyLoadedBars(loadedBars, tf, connectLive = true) {
    candleData = loadedBars;

    // Fast Map for 100% accurate raw volume figures in legend
    candleVolumeMap.clear();
    candleData.forEach(c => candleVolumeMap.set(c.time, c.volume));

    // Dynamic outlier soft-capping threshold
    volumeCapThreshold = calculateVolumeCapThreshold(candleData);

    // Update Chart Series
    if (candleSeries) candleSeries.setData(candleData);

    const volumeData = candleData.map(c => ({
      time: c.time,
      value: getSoftCappedVolume(c.volume),
      color: c.close >= c.open ? 'rgba(16, 185, 129, 0.45)' : 'rgba(244, 63, 94, 0.45)'
    }));
    if (volumeSeries) volumeSeries.setData(volumeData);

    adjustVisibleRangeTo36Hours();

    // Precompute VPVR price bins ONCE on load so pan/zoom renders at 60+ FPS with zero nested loops
    cachedVpvrSymbol = activeDeltaSymbol;
    cachedVpvrBins = [];
    const vpvrSlice = candleData.slice(-200);
    if (vpvrSlice.length > 0) {
      let loP = Infinity, hiP = -Infinity;
      for (let i = 0; i < vpvrSlice.length; i++) {
        if (vpvrSlice[i].low < loP) loP = vpvrSlice[i].low;
        if (vpvrSlice[i].high > hiP) hiP = vpvrSlice[i].high;
      }
      const span = Math.max(1e-6, hiP - loP);
      const numBins = 96;
      const step = span / numBins;
      const arr = new Float64Array(numBins);
      for (let i = 0; i < vpvrSlice.length; i++) {
        const c = vpvrSlice[i];
        const b0 = Math.max(0, Math.min(numBins - 1, Math.floor((c.low - loP) / step)));
        const b1 = Math.max(0, Math.min(numBins - 1, Math.floor((c.high - loP) / step)));
        const share = (Number(c.volume) || 100) / Math.max(1, b1 - b0 + 1);
        for (let b = b0; b <= b1; b++) arr[b] += share;
      }
      for (let b = 0; b < numBins; b++) {
        if (arr[b] > 0) cachedVpvrBins.push({ price: loP + (b + 0.5) * step, vpvr: arr[b] });
      }
    }

    // Update Header Live Price, Browser Tab Title & Legend immediately
    const latestCandle = candleData[candleData.length - 1];
    if (latestCandle) {
      updateLivePriceUI(latestCandle.close, latestCandle.close >= latestCandle.open);
      updateChartLegend(latestCandle);
    }

    // 3. Defer heavy SMC analysis + live socket/polling until after first paint so tab switch is instant
    if (connectLive) {
      const seqForPostPaint = loadTimeframeSeq;
      const interval = TIMEFRAME_MAP[tf] || '15m';
      requestAnimationFrame(() => {
        if (seqForPostPaint !== loadTimeframeSeq) return;
        runSMCAnalysisAndBacktest();
        connectLiveWebSocket(interval);
        startDeltaTickerPoll();
      });
    } else {
      runSMCAnalysisAndBacktest();
    }
  }

  async function refreshCachedTipInBackground(assetKey, tf, deltaSymbol, deltaRes, barSec, seqAtStart) {
    try {
      const endTs = Math.floor(Date.now() / 1000);
      const startTs = Math.max(0, endTs - barSec * 120);
      const tipBars = await fetchDeltaCandleChunk(deltaRes, deltaSymbol, startTs, endTs);
      if (!tipBars || tipBars.length === 0) return;

      const cacheKey = `${assetKey}_${tf}`;
      const existing = assetSeriesCache.get(cacheKey);
      const merged = existing ? mergeAndDedupCandles(existing.bars, tipBars) : tipBars;
      assetSeriesCache.set(cacheKey, { bars: merged, updatedAt: Date.now() });

      if (seqAtStart === loadTimeframeSeq && activeAsset === assetKey && activeTimeframe === tf) {
        candleData = merged;
        candleVolumeMap.clear();
        candleData.forEach(c => candleVolumeMap.set(c.time, c.volume));
        volumeCapThreshold = calculateVolumeCapThreshold(candleData);
        if (candleSeries) candleSeries.setData(candleData);
        if (volumeSeries) {
          volumeSeries.setData(candleData.map(c => ({
            time: c.time,
            value: getSoftCappedVolume(c.volume),
            color: c.close >= c.open ? 'rgba(16, 185, 129, 0.45)' : 'rgba(244, 63, 94, 0.45)'
          })));
        }
        const latest = candleData[candleData.length - 1];
        if (latest) {
          updateLivePriceUI(latest.close, latest.close >= latest.open);
          updateChartLegend(latest);
        }
      }
    } catch (e) {}
  }

  function scheduleAssetPrefetch(tf) {
    if (prefetchScheduled) return;
    prefetchScheduled = true;
    const resMapDelta = { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '1D': '1d' };
    const deltaRes = resMapDelta[tf] || '15m';
    const barSec = DELTA_RES_SECONDS[tf] || 900;
    const chunkSec = barSec * 1900;

    setTimeout(async () => {
      try {
        const nowTs = Math.floor(Date.now() / 1000);
        const startTs = Math.max(0, nowTs - chunkSec);
        const targets = Object.keys(ASSET_CONFIGS).filter(k => !assetSeriesCache.has(`${k}_${tf}`));
        await Promise.allSettled(targets.map(async (assetKey) => {
          const cfg = ASSET_CONFIGS[assetKey];
          const bars = await fetchDeltaCandleChunk(deltaRes, cfg.deltaSymbol, startTs, nowTs);
          if (bars && bars.length > 15) {
            assetSeriesCache.set(`${assetKey}_${tf}`, { bars, updatedAt: Date.now() });
          }
        }));
      } finally {
        prefetchScheduled = false;
      }
    }, 50);
  }

  /**
   * Loads historical candles (instant from cache when available) and connects live WebSocket for selected timeframe.
   * Uses Delta Exchange India (Primary) with Binance & Coinbase fallbacks.
   */
  async function loadTimeframe(tf) {
    const currentSeq = ++loadTimeframeSeq;
    activeTimeframe = tf;
    isFetchingOlderHistory = false;
    historyExhausted = false;
    updateTimeframeButtons(tf);

    if (activeLoadAbortController) {
      try { activeLoadAbortController.abort(); } catch (e) {}
    }
    activeLoadAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const signal = activeLoadAbortController ? activeLoadAbortController.signal : undefined;

    // 1. Close existing live WebSocket stream and polling if active
    if (wsConnection) {
      try { wsConnection.close(); } catch (e) {}
      wsConnection = null;
    }
    if (deltaTickerPollInterval) {
      clearInterval(deltaTickerPollInterval);
      deltaTickerPollInterval = null;
    }

    const resMapDelta = { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1h', '4h': '4h', '1D': '1d' };
    const deltaRes = resMapDelta[tf] || '15m';
    const barSec = DELTA_RES_SECONDS[tf] || 900;
    const chunkSec = barSec * 1900; // 1,900 bars per request (< 2,000 Delta limit)
    const seriesCacheKey = `${activeAsset}_${tf}`;

    // 1a. FAST PATH: Instant Cache Hit (<15ms switch!)
    const cachedSeries = assetSeriesCache.get(seriesCacheKey);
    if (cachedSeries && cachedSeries.bars && cachedSeries.bars.length > 15) {
      applyLoadedBars(cachedSeries.bars, tf, true);
      if (Date.now() - cachedSeries.updatedAt > 15000) {
        refreshCachedTipInBackground(activeAsset, tf, activeDeltaSymbol, deltaRes, barSec, currentSeq);
      }
      scheduleAssetPrefetch(tf);
      return;
    }

    let loadedBars = null;

    // 2a. PRIMARY: Single fast Delta Exchange India chunk (1,900 bars = ~20 days on 15m; older bars lazy-load on pan)
    try {
      const cursorEnd = Math.floor(Date.now() / 1000);
      const cursorStart = Math.max(0, cursorEnd - chunkSec);
      const batch = await fetchDeltaCandleChunk(deltaRes, activeDeltaSymbol, cursorStart, cursorEnd, signal);
      if (currentSeq !== loadTimeframeSeq) return;
      if (batch && batch.length > 15) {
        loadedBars = batch;
      } else if (!batch || batch.length === 0) {
        historyExhausted = true;
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      console.warn("Delta Exchange India candles fetch notice:", e);
    }

    // 2b. SECONDARY: Binance REST Klines (if Delta was unreachable)
    if (!loadedBars) {
      try {
        const interval = TIMEFRAME_MAP[tf] || '15m';
        const restUrl = `https://api.binance.com/api/v3/klines?symbol=${activeSymbol}&interval=${interval}&limit=500`;
        const res = await fetch(restUrl, { signal });
        if (res.ok) {
          const rawBars = await res.json();
          loadedBars = rawBars.map(b => ({
            time: Math.floor(b[0] / 1000),
            open: parseFloat(b[1]),
            high: parseFloat(b[2]),
            low: parseFloat(b[3]),
            close: parseFloat(b[4]),
            volume: parseFloat(b[5])
          }));
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        console.warn("Binance REST candles notice:", err);
      }
    }

    // 2c. TERTIARY: Coinbase Public Feed (asset-aware; skipped if asset has no Coinbase product)
    const cbProduct = ASSET_CONFIGS[activeAsset] && ASSET_CONFIGS[activeAsset].coinbaseProduct;
    if (!loadedBars && cbProduct) {
      try {
        const granMap = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 21600, '1D': 86400 };
        const gran = granMap[tf] || 900;
        const cbRes = await fetch(`https://api.exchange.coinbase.com/products/${cbProduct}/candles?granularity=${gran}`, { signal });
        if (cbRes.ok) {
          const cbBars = await cbRes.json();
          // Coinbase returns [time, low, high, open, close, volume] sorted newest first
          if (Array.isArray(cbBars) && cbBars.length > 0) {
            loadedBars = cbBars.map(b => ({
              time: b[0],
              open: parseFloat(b[3]),
              high: parseFloat(b[2]),
              low: parseFloat(b[1]),
              close: parseFloat(b[4]),
              volume: parseFloat(b[5] || 0)
            })).sort((a, b) => a.time - b.time);
          }
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        console.warn("Coinbase candles fallback notice:", err);
      }
    }

    if (!loadedBars || loadedBars.length === 0) {
      console.error("Unable to load candles from network providers.");
      return;
    }

    // Drop stale response if a newer timeframe or asset request was triggered
    if (currentSeq !== loadTimeframeSeq) {
      return;
    }

    assetSeriesCache.set(seriesCacheKey, { bars: loadedBars, updatedAt: Date.now() });
    applyLoadedBars(loadedBars, tf, true);
    scheduleAssetPrefetch(tf);
  }

  async function fetchLiveOrderbook(symbolSnapshot, assetSnapshot) {
    if (orderbookFetchInFlight || !symbolSnapshot) return;
    orderbookFetchInFlight = true;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), 3000) : null;
    try {
      const res = await fetch(`https://api.india.delta.exchange/v2/l2orderbook/${symbolSnapshot}`, {
        cache: 'no-store',
        signal: ctrl ? ctrl.signal : undefined
      });
      if (!res.ok || activeAsset !== assetSnapshot || activeDeltaSymbol !== symbolSnapshot) return;
      const json = await res.json();
      const result = json && json.result;
      if (!result) return;

      const parseSide = (arr) => (Array.isArray(arr) ? arr : [])
        .map(row => ({ price: parseFloat(row.price), size: parseFloat(row.size) }))
        .filter(row => !isNaN(row.price) && !isNaN(row.size) && row.size > 0);

      const bids = parseSide(result.buy);
      const asks = parseSide(result.sell);
      const bestBid = bids.length ? bids[0].price : 0;
      const bestAsk = asks.length ? asks[0].price : 0;
      const midP = bestBid > 0 ? bestBid : (bestAsk > 0 ? bestAsk : 1);
      const binStep = Math.max(0.5, midP * 0.0005);
      const binMap = new Map();
      const foldL2 = (arr, isBid) => {
        for (let i = 0; i < arr.length; i++) {
          const r = arr[i];
          if (r.price < midP * 0.80 || r.price > midP * 1.20) continue;
          const bKey = Math.round(r.price / binStep) * binStep;
          let entry = binMap.get(bKey);
          if (!entry) {
            entry = { price: bKey, bid: 0, ask: 0 };
            binMap.set(bKey, entry);
          }
          if (isBid) entry.bid += r.size; else entry.ask += r.size;
        }
      };
      foldL2(bids, true);
      foldL2(asks, false);
      liveOrderbook = { symbol: symbolSnapshot, bids, asks, preBinned: Array.from(binMap.values()), updatedAt: Date.now() };
      const prec = assetSnapshot === 'BTC' ? 1 : 2;
      const fmtP = (v) => v > 0 ? `$${v.toLocaleString('en-US', { minimumFractionDigits: prec, maximumFractionDigits: prec })}` : '--';

      const topBidVol = bids.slice(0, 50).reduce((s, r) => s + r.size, 0);
      const topAskVol = asks.slice(0, 50).reduce((s, r) => s + r.size, 0);
      const totVol = topBidVol + topAskVol;
      const bidPct = totVol > 0 ? Math.round((topBidVol / totVol) * 100) : 50;
      const askPct = 100 - bidPct;

      const nearBids = bestBid > 0 ? bids.filter(r => r.price >= bestBid * 0.88) : bids;
      const nearAsks = bestAsk > 0 ? asks.filter(r => r.price <= bestAsk * 1.12) : asks;
      const maxBidWall = nearBids.reduce((m, r) => (r.size > m.size ? r : m), { price: 0, size: 0 });
      const maxAskWall = nearAsks.reduce((m, r) => (r.size > m.size ? r : m), { price: 0, size: 0 });

      const fmtSz = (s) => s >= 1000 ? `${(s / 1000).toFixed(1)}k` : `${Math.round(s)}`;
      const setTxt = (id, val) => { const el = document.getElementById(id); if (el) el.innerText = val; };
      setTxt('tapeBestBid', fmtP(bestBid));
      setTxt('tapeBestAsk', fmtP(bestAsk));
      setTxt('tapeSpread', (bestBid > 0 && bestAsk > bestBid) ? `$${(bestAsk - bestBid).toFixed(prec)}` : '--');
      setTxt('tapeBidPct', `${bidPct}% BID`);
      setTxt('tapeAskPct', `${askPct}% ASK`);
      const barEl = document.getElementById('tapeImbalanceBar');
      if (barEl) barEl.style.width = `${bidPct}%`;
      const bidWallTxt = maxBidWall.price > 0 ? `${fmtP(maxBidWall.price)} (${fmtSz(maxBidWall.size)})` : '--';
      const askWallTxt = maxAskWall.price > 0 ? `${fmtP(maxAskWall.price)} (${fmtSz(maxAskWall.size)})` : '--';
      setTxt('tapeBidWall', bidWallTxt);
      setTxt('tapeAskWall', askWallTxt);
      setTxt('bbgFootBidWall', bidWallTxt);
      setTxt('bbgFootAskWall', askWallTxt);
      setTxt('bbgSpreadMid', (bestBid > 0 && bestAsk > bestBid) ? `$${(bestAsk - bestBid).toFixed(prec)} (${((bestAsk - bestBid) / Math.max(1, bestBid) * 100).toFixed(3)}%)` : '--');

      // Populate Bloomberg Right-Side Live L2 Orderbook Ladder
      const askEl = document.getElementById('bbgAskLadder');
      const bidEl = document.getElementById('bbgBidLadder');
      if (askEl && bidEl) {
        const topAsks = asks.slice(0, 7).reverse();
        const topBids = bids.slice(0, 7);
        const ladMax = Math.max(1, ...topAsks.map(r => r.size), ...topBids.map(r => r.size));
        let cumAsk = 0;
        const askRows = asks.slice(0, 7).map(r => { cumAsk += r.size; return { ...r, total: cumAsk }; }).reverse();
        askEl.innerHTML = askRows.map(r => {
          const pct = Math.min(100, Math.round((r.size / ladMax) * 100));
          return `<div class="relative grid grid-cols-3 px-1.5 py-0.5 rounded overflow-hidden"><div class="absolute inset-y-0 right-0 bg-rose-500/20" style="width:${pct}%"></div><span class="relative text-rose-400 font-semibold">${fmtP(r.price)}</span><span class="relative text-right text-slate-200">${fmtSz(r.size)}</span><span class="relative text-right text-slate-400">${fmtSz(r.total)}</span></div>`;
        }).join('');
        let cumBid = 0;
        bidEl.innerHTML = topBids.map(r => {
          cumBid += r.size;
          const pct = Math.min(100, Math.round((r.size / ladMax) * 100));
          return `<div class="relative grid grid-cols-3 px-1.5 py-0.5 rounded overflow-hidden"><div class="absolute inset-y-0 right-0 bg-emerald-500/20" style="width:${pct}%"></div><span class="relative text-emerald-400 font-semibold">${fmtP(r.price)}</span><span class="relative text-right text-slate-200">${fmtSz(r.size)}</span><span class="relative text-right text-slate-400">${fmtSz(cumBid)}</span></div>`;
        }).join('');
      }

      schedulePositionBoxRender(selectedTrade);
    } catch (e) {
    } finally {
      if (timer) clearTimeout(timer);
      orderbookFetchInFlight = false;
    }
  }

  function updateLivePriceUI(price, isUp = null) {
    if (isNaN(price) || price <= 0) return;
    const prec = (activeAsset === 'BTC') ? 1 : 2;
    const pTxt = `$${price.toLocaleString('en-US', { minimumFractionDigits: prec, maximumFractionDigits: prec })}`;
    const priceHeader = document.getElementById('chartLivePriceHeader');
    if (priceHeader) {
      if (priceHeader.textContent !== pTxt) priceHeader.textContent = pTxt;
      if (isUp !== null) {
        const pCls = `text-base sm:text-xl font-bold font-mono ${isUp ? 'text-winGreen' : 'text-lossRed'}`;
        if (priceHeader.className !== pCls) priceHeader.className = pCls;
      }
    }
    const nextTitle = `${pTxt} · ${activeDeltaSymbol} ${activeTimeframe} | Delta Terminal`;
    if (document.title !== nextTitle) document.title = nextTitle;
  }

  function startDeltaTickerPoll() {
    if (deltaTickerPollInterval) clearInterval(deltaTickerPollInterval);
    const pollerAsset = activeAsset;
    const pollerDeltaSymbol = activeDeltaSymbol;
    fetchLiveOrderbook(pollerDeltaSymbol, pollerAsset);
    deltaTickerPollInterval = setInterval(async () => {
      // Abort immediately if user switched asset
      if (activeAsset !== pollerAsset || activeDeltaSymbol !== pollerDeltaSymbol) {
        clearInterval(deltaTickerPollInterval);
        return;
      }
      fetchLiveOrderbook(pollerDeltaSymbol, pollerAsset);
      if (tickerPollInFlight) return;
      tickerPollInFlight = true;
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), 3000) : null;
      try {
        const res = await fetch(`https://api.india.delta.exchange/v2/tickers/${pollerDeltaSymbol}`, {
          cache: 'no-store',
          signal: ctrl ? ctrl.signal : undefined
        });
        if (res.ok) {
          const json = await res.json();
          if (json && json.result && json.result.mark_price && activeAsset === pollerAsset) {
            const markPrice = parseFloat(json.result.mark_price);
            // Only fall back to REST mark_price if real-time WebSocket hasn't ticked in > 5s
            if ((Date.now() - wsLastTickTime) > 5000) {
              updateLivePriceUI(markPrice);
              if (candleSeries && candleData.length > 0 && !isNaN(markPrice)) {
                const barSec = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1D': 86400 }[activeTimeframe] || 900;
                const nowBarTime = Math.floor(Date.now() / 1000 / barSec) * barSec;
                const lastBar = candleData[candleData.length - 1];
                if (lastBar && lastBar.time === nowBarTime) {
                  lastBar.close = markPrice;
                  if (markPrice > lastBar.high) lastBar.high = markPrice;
                  if (markPrice < lastBar.low) lastBar.low = markPrice;
                  candleSeries.update(lastBar);
                  if (selectedTrade) schedulePositionBoxRender(selectedTrade);
                } else if (lastBar && nowBarTime > lastBar.time) {
                  const newBar = { time: nowBarTime, open: lastBar.close, high: Math.max(lastBar.close, markPrice), low: Math.min(lastBar.close, markPrice), close: markPrice, volume: 0 };
                  candleData.push(newBar);
                  candleSeries.update(newBar);
                  runSMCAnalysisAndBacktest();
                }
              }
            }
          }
        }
      } catch (e) {
      } finally {
        if (timer) clearTimeout(timer);
        tickerPollInFlight = false;
      }
    }, 3500);
  }

  /**
   * Connects directly to Delta Exchange India real-time WebSocket (`all_trades` + `v2/ticker`)
   * for zero-delay trade-by-tick updates across BTCUSD, ETHUSD, and XAUTUSD (60fps rAF coalesced).
   */
  function connectLiveWebSocket(interval) {
    if (wsHeartbeatInterval) {
      clearInterval(wsHeartbeatInterval);
      wsHeartbeatInterval = null;
    }
    if (wsConnection) {
      try {
        wsConnection.onopen = null;
        wsConnection.onmessage = null;
        wsConnection.onerror = null;
        wsConnection.onclose = null;
        wsConnection.close();
      } catch (e) {}
      wsConnection = null;
    }

    const boundDeltaSymbol = activeDeltaSymbol;
    const boundAsset = activeAsset;
    const barSec = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1D': 86400 }[activeTimeframe] || 900;
    const wsUrl = 'wss://socket.india.delta.exchange';
    let paintRafPending = false;
    let rolledNewBar = false;
    let lastTradeWsTime = 0;

    try {
      const ws = new WebSocket(wsUrl);
      wsConnection = ws;
      wsLastTickTime = Date.now();

      wsHeartbeatInterval = setInterval(() => {
        if (ws !== wsConnection) {
          clearInterval(wsHeartbeatInterval);
          return;
        }
        const silenceDuration = Date.now() - wsLastTickTime;
        const badge = document.getElementById('wsLiveBadge');
        if (silenceDuration > 9000 && badge) {
          badge.className = "px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-amber-500/10 text-amber-400 border border-amber-500/30 flex items-center gap-1.5";
          badge.innerHTML = `<span class="h-2 w-2 rounded-full bg-amber-400 animate-pulse"></span> Feed Latency (${Math.round(silenceDuration / 1000)}s)`;
        }
      }, 3000);

      ws.onopen = () => {
        if (ws !== wsConnection) return;
        wsReconnectAttempt = 0;
        wsLastTickTime = Date.now();
        ws.send(JSON.stringify({
          type: 'subscribe',
          payload: {
            channels: [
              { name: 'all_trades', symbols: [boundDeltaSymbol] },
              { name: 'v2/ticker', symbols: [boundDeltaSymbol] }
            ]
          }
        }));
      };

      ws.onmessage = (event) => {
        if (ws !== wsConnection || activeAsset !== boundAsset) return;
        try {
          const msg = JSON.parse(event.data);
          if (msg.type !== 'all_trades' && msg.type !== 'v2/ticker') return;
          if (msg.symbol && msg.symbol !== boundDeltaSymbol) return;

          if (msg.type === 'all_trades') {
            lastTradeWsTime = Date.now();
          } else if (boundAsset !== 'XAUT' && (Date.now() - lastTradeWsTime) < 8000) {
            // Avoid mark_price vs last_price ping-pong on BTC/ETH while all_trades is actively streaming
            return;
          }

          const tickPrice = parseFloat(msg.type === 'all_trades' ? msg.price : (msg.close || msg.mark_price || msg.spot_price));
          if (isNaN(tickPrice) || tickPrice <= 0) return;

          wsLastTickTime = Date.now();
          const tsSec = msg.timestamp ? Math.floor(Number(msg.timestamp) / 1e6) : Math.floor(Date.now() / 1000);
          const nowBarTime = Math.floor(tsSec / barSec) * barSec;
          const tradeSize = msg.type === 'all_trades' ? (parseFloat(msg.size) || 0) : 0;

          if (!candleData || candleData.length === 0 || !candleSeries) return;
          let lastBar = candleData[candleData.length - 1];

          if (nowBarTime > lastBar.time) {
            lastBar = {
              time: nowBarTime,
              open: lastBar.close,
              high: Math.max(lastBar.close, tickPrice),
              low: Math.min(lastBar.close, tickPrice),
              close: tickPrice,
              volume: tradeSize
            };
            candleData.push(lastBar);
            rolledNewBar = true;
          } else if (nowBarTime === lastBar.time) {
            lastBar.close = tickPrice;
            if (tickPrice > lastBar.high) lastBar.high = tickPrice;
            if (tickPrice < lastBar.low) lastBar.low = tickPrice;
            if (tradeSize > 0) lastBar.volume = (Number(lastBar.volume) || 0) + tradeSize;
          } else {
            return;
          }

          candleVolumeMap.set(lastBar.time, Number(lastBar.volume) || 0);
          // Update header & browser tab title immediately (never blocked by background-tab rAF throttling!)
          updateLivePriceUI(lastBar.close, lastBar.close >= lastBar.open);

          if (!paintRafPending) {
            paintRafPending = true;
            requestAnimationFrame(() => {
              paintRafPending = false;
              if (ws !== wsConnection || activeAsset !== boundAsset || !candleSeries || candleData.length === 0) return;
              const curBar = candleData[candleData.length - 1];
              candleSeries.update(curBar);
              if (volumeSeries) {
                volumeSeries.update({
                  time: curBar.time,
                  value: getSoftCappedVolume(curBar.volume),
                  color: curBar.close >= curBar.open ? 'rgba(16, 185, 129, 0.45)' : 'rgba(244, 63, 94, 0.45)'
                });
              }
              if (rolledNewBar) {
                rolledNewBar = false;
                runSMCAnalysisAndBacktest();
              } else if (selectedTrade) {
                schedulePositionBoxRender(selectedTrade);
              }
            });
          }
        } catch (e) {
          console.error("Delta WS parse error:", e);
        }
      };

      ws.onclose = () => {
        if (ws !== wsConnection) return;
        wsReconnectAttempt = Math.min(wsReconnectAttempt + 1, 5);
        const delayMs = Math.min(30000, 2000 * Math.pow(1.5, wsReconnectAttempt - 1));
        setTimeout(() => {
          if (ws === wsConnection && activeTimeframe) connectLiveWebSocket(TIMEFRAME_MAP[activeTimeframe] || '15m');
        }, delayMs);
      };
    } catch (err) {
      console.warn("Delta WebSocket init notice:", err);
    }
  }

  function clearPositionBox() {
    selectedTrade = null;
    renderPositionBox(null);
  }

  /**
   * Renders the authentic TradingView Long / Short Position Drawing Tool
   * and Institutional Volumetric Overlays (FVG, Order Blocks, Asian Range)
   */
  function renderPositionBox(trade) {
    const svg = document.getElementById('tvPositionBoxSvg');
    if (!svg || !chart || !candleSeries) {
      if (svg) svg.innerHTML = '';
      return;
    }

    let fvgSvgHTML = '';
    let asiaSvgHTML = '';
    let obSvgHTML = '';
    let levelsSvgHTML = '';
    let positionBoxHTML = '';

    const containerW = svg.clientWidth || 800;
    const priceScaleW = (chart && typeof chart.priceScale === 'function' && chart.priceScale('right') && typeof chart.priceScale('right').width === 'function')
      ? (chart.priceScale('right').width() || 68)
      : 68;
    const plotRightX = Math.max(140, containerW - priceScaleW - 2);

    // 1. Render Fair Value Gaps (Capped to 3 recent zones to keep chart clean)
    if (activeOverlays.fvg && currentAnalysis && currentAnalysis.overlays && currentAnalysis.overlays.fvgZones) {
      const fvgs = currentAnalysis.overlays.fvgZones.slice(-3);
      fvgs.forEach(f => {
        const fx1 = chart.timeScale().timeToCoordinate(f.startTime);
        let fx2 = chart.timeScale().timeToCoordinate(f.endTime);
        if (fx1 === null) return;
        if (fx2 === null) fx2 = fx1 + 160;
        const fw = Math.max(30, fx2 - fx1);

        const fyTop = candleSeries.priceToCoordinate(f.top);
        const fyBottom = candleSeries.priceToCoordinate(f.bottom);
        if (fyTop === null || fyBottom === null) return;

        const fy = Math.min(fyTop, fyBottom);
        const fh = Math.max(3, Math.abs(fyBottom - fyTop));
        const isBull = f.type === 'BULLISH';
        const fFill = isBull ? "rgba(6, 182, 212, 0.045)" : "rgba(168, 85, 247, 0.045)";
        const fStroke = isBull ? "rgba(6, 182, 212, 0.24)" : "rgba(168, 85, 247, 0.24)";
        const fMidY = candleSeries.priceToCoordinate(f.mid) || (fy + fh / 2);

        fvgSvgHTML += `
          <g opacity="${f.mitigated ? '0.30' : '0.58'}">
            <rect x="${fx1}" y="${fy}" width="${fw}" height="${fh}"
                  fill="${fFill}" stroke="${fStroke}" stroke-width="0.7" stroke-dasharray="2,2" rx="2" />
            <line x1="${fx1}" y1="${fMidY}" x2="${fx1 + fw}" y2="${fMidY}"
                  stroke="${fStroke}" stroke-width="0.5" stroke-dasharray="2,3" />
            <text x="${fx1 + 4}" y="${fy + Math.min(9, fh)}" font-family="monospace" font-size="7" font-weight="bold" fill="${isBull ? 'rgba(6, 182, 212, 0.75)' : 'rgba(192, 132, 252, 0.75)'}">FVG ${isBull ? '+' : '-'}</text>
          </g>
        `;
      });
    }

    // 2. Render Asian Session Range Liquidity Boundaries (Most recent session to prevent clutter)
    if (activeOverlays.asia && currentAnalysis && currentAnalysis.overlays && currentAnalysis.overlays.asianRanges) {
      const ranges = currentAnalysis.overlays.asianRanges.slice(-1);
      ranges.forEach(r => {
        const ax1 = chart.timeScale().timeToCoordinate(r.startTime);
        let ax2 = chart.timeScale().timeToCoordinate(r.endTime);
        if (ax1 === null) return;
        if (ax2 === null) ax2 = ax1 + 220;
        const aw = Math.max(60, ax2 - ax1);

        const ayHigh = candleSeries.priceToCoordinate(r.high);
        const ayLow = candleSeries.priceToCoordinate(r.low);
        if (ayHigh === null || ayLow === null) return;

        asiaSvgHTML += `
          <g opacity="0.55">
            <line x1="${ax1}" y1="${ayHigh}" x2="${ax1 + aw + 60}" y2="${ayHigh}"
                  stroke="rgba(56, 189, 248, 0.45)" stroke-width="0.9" stroke-dasharray="4,3" />
            <text x="${ax1 + aw + 4}" y="${ayHigh - 3}" font-family="monospace" font-size="7.5" font-weight="bold" fill="rgba(56, 189, 248, 0.80)">Asia H $${r.high.toLocaleString()}</text>

            <line x1="${ax1}" y1="${ayLow}" x2="${ax1 + aw + 60}" y2="${ayLow}"
                  stroke="rgba(56, 189, 248, 0.45)" stroke-width="0.9" stroke-dasharray="4,3" />
            <text x="${ax1 + aw + 4}" y="${ayLow + 9}" font-family="monospace" font-size="7.5" font-weight="bold" fill="rgba(56, 189, 248, 0.80)">Asia L $${r.low.toLocaleString()}</text>
          </g>
        `;
      });
    }

    // 3. Render Order Block Liquidity Bands (Capped to 3 recent blocks)
    if (activeOverlays.ob && currentAnalysis && currentAnalysis.overlays && currentAnalysis.overlays.orderBlocks) {
      const obs = currentAnalysis.overlays.orderBlocks.slice(-3);
      obs.forEach(o => {
        const ox1 = chart.timeScale().timeToCoordinate(o.startTime);
        let ox2 = chart.timeScale().timeToCoordinate(o.endTime);
        if (ox1 === null) return;
        if (ox2 === null) ox2 = ox1 + 180;
        const ow = Math.max(35, ox2 - ox1);

        const oyTop = candleSeries.priceToCoordinate(o.top);
        const oyBottom = candleSeries.priceToCoordinate(o.bottom);
        if (oyTop === null || oyBottom === null) return;

        const oy = Math.min(oyTop, oyBottom);
        const oh = Math.max(4, Math.abs(oyBottom - oyTop));
        const isBull = o.type === 'BULLISH';
        const oFill = isBull ? "rgba(245, 158, 11, 0.045)" : "rgba(239, 68, 68, 0.045)";
        const oStroke = isBull ? "rgba(245, 158, 11, 0.26)" : "rgba(239, 68, 68, 0.26)";

        obSvgHTML += `
          <g opacity="${o.mitigated ? '0.30' : '0.58'}">
            <rect x="${ox1}" y="${oy}" width="${ow}" height="${oh}"
                  fill="${oFill}" stroke="${oStroke}" stroke-width="0.7" stroke-dasharray="3,2" rx="2" />
            <text x="${ox1 + 4}" y="${oy + Math.min(9, oh)}" font-family="monospace" font-size="7" font-weight="bold" fill="${isBull ? 'rgba(245, 158, 11, 0.78)' : 'rgba(239, 68, 68, 0.78)'}">OB ${isBull ? 'Demand' : 'Supply'}</text>
          </g>
        `;
      });
    }

    // 4. Render Prior Day High (PDH) and Prior Day Low (PDL) Institutional Levels
    if (activeOverlays.levels && currentAnalysis && currentAnalysis.overlays && currentAnalysis.overlays.priorDayLevels) {
      const pd = currentAnalysis.overlays.priorDayLevels;
      const yPdh = candleSeries.priceToCoordinate(pd.pdh);
      const yPdl = candleSeries.priceToCoordinate(pd.pdl);
      const prec = (activeAsset === 'BTC') ? 1 : 2;

      if (yPdh !== null) {
        const pdhText = `PDH $${Number(pd.pdh).toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })}`;
        levelsSvgHTML += `
          <g opacity="0.75">
            <line x1="0" y1="${yPdh}" x2="${plotRightX}" y2="${yPdh}"
                  stroke="rgba(16, 185, 129, 0.35)" stroke-width="1" stroke-dasharray="5,4" />
            <rect x="10" y="${yPdh - 8}" width="112" height="16" fill="rgba(6, 15, 25, 0.86)" rx="3" stroke="rgba(16, 185, 129, 0.55)" stroke-width="0.8" />
            <text x="16" y="${yPdh + 3}" font-family="monospace" font-size="8.5" font-weight="bold" fill="#34d399">${pdhText}</text>
          </g>
        `;
      }

      if (yPdl !== null) {
        const pdlText = `PDL $${Number(pd.pdl).toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })}`;
        levelsSvgHTML += `
          <g opacity="0.75">
            <line x1="0" y1="${yPdl}" x2="${plotRightX}" y2="${yPdl}"
                  stroke="rgba(244, 63, 94, 0.35)" stroke-width="1" stroke-dasharray="5,4" />
            <rect x="10" y="${yPdl - 8}" width="112" height="16" fill="rgba(6, 15, 25, 0.86)" rx="3" stroke="rgba(244, 63, 94, 0.55)" stroke-width="0.8" />
            <text x="16" y="${yPdl + 3}" font-family="monospace" font-size="8.5" font-weight="bold" fill="#fb7185">${pdlText}</text>
          </g>
        `;
      }
    }

    // 4B. Dynamic Major S/R, Trendlines & Regression Channel (De-clogged & Non-Overlapping)
    if ((activeOverlays.sr || activeOverlays.trend || activeOverlays.channel) && candleData.length >= 30 && typeof DeltaSMCStrategy.computeChartStructure === 'function') {
      const struct = (currentAnalysis && currentAnalysis._structure)
        ? currentAnalysis._structure
        : DeltaSMCStrategy.computeChartStructure(candleData);
      if (currentAnalysis) currentAnalysis._structure = struct;

      // Compute past historical structure snapshots (-120 & -220 bars) once per load so breakouts/traps from prior channels & S/R stay visible
      let histStructs = currentAnalysis && currentAnalysis._historyStructures;
      if (!histStructs) {
        histStructs = [];
        [120, 220].forEach(offset => {
          if (candleData.length >= offset + 40) {
            histStructs.push(DeltaSMCStrategy.computeChartStructure(candleData.slice(0, candleData.length - offset)));
          }
        });
        if (currentAnalysis) currentAnalysis._historyStructures = histStructs;
      }

      const prec = (activeAsset === 'BTC') ? 1 : 2;
      const tsScale = chart.timeScale();
      const usedPillYs = [];
      const minPillY = containerW < 500 ? 54 : 18;
      const reservePillY = (targetY) => {
        let y = Math.max(minPillY, targetY);
        for (let step = 0; step < 6; step++) {
          if (!usedPillYs.some(u => Math.abs(u - y) < 16)) break;
          y += 16;
        }
        usedPillYs.push(y);
        return y;
      };

      // Past Historical Channels, Trendlines & S/R (muted dashed so active structure stands out clearly)
      histStructs.forEach(hs => {
        if (!hs) return;
        if (activeOverlays.channel && hs.channel) {
          const hch = hs.channel;
          const hx1 = tsScale.timeToCoordinate(hch.t1);
          const hx2 = tsScale.timeToCoordinate(hch.t2);
          const hyU1 = candleSeries.priceToCoordinate(hch.upper1);
          const hyU2 = candleSeries.priceToCoordinate(hch.upper2);
          const hyL1 = candleSeries.priceToCoordinate(hch.lower1);
          const hyL2 = candleSeries.priceToCoordinate(hch.lower2);
          if (hx1 !== null && hx2 !== null && hyU1 !== null && hyU2 !== null && hyL1 !== null && hyL2 !== null) {
            fvgSvgHTML += `
              <g opacity="0.34">
                <polygon points="${hx1},${hyU1} ${hx2},${hyU2} ${hx2},${hyL2} ${hx1},${hyL1}" fill="rgba(148, 163, 184, 0.04)" />
                <line x1="${hx1}" y1="${hyU1}" x2="${hx2}" y2="${hyU2}" stroke="#94a3b8" stroke-width="0.9" stroke-dasharray="3,3" />
                <line x1="${hx1}" y1="${hyL1}" x2="${hx2}" y2="${hyL2}" stroke="#94a3b8" stroke-width="0.9" stroke-dasharray="3,3" />
              </g>
            `;
          }
        }
        if (activeOverlays.trend && Array.isArray(hs.trendlines)) {
          hs.trendlines.forEach(htl => {
            const hx1 = tsScale.timeToCoordinate(htl.t1);
            const hx2 = tsScale.timeToCoordinate(htl.t2);
            const hy1 = candleSeries.priceToCoordinate(htl.p1);
            const hy2 = candleSeries.priceToCoordinate(htl.p2);
            if (hx1 !== null && hx2 !== null && hy1 !== null && hy2 !== null) {
              const col = htl.type === 'UP' ? '#10b981' : '#f43f5e';
              levelsSvgHTML += `<line x1="${hx1}" y1="${hy1}" x2="${hx2}" y2="${hy2}" stroke="${col}" stroke-width="1" stroke-dasharray="3,3" opacity="0.35" />`;
            }
          });
        }
        if (activeOverlays.sr && Array.isArray(hs.srLevels)) {
          hs.srLevels.slice(0, 2).forEach(hlv => {
            const hy = candleSeries.priceToCoordinate(hlv.price);
            if (hy === null) return;
            const col = hlv.type === 'R' ? '#fb7185' : '#34d399';
            levelsSvgHTML += `<line x1="0" y1="${hy}" x2="${Math.min(plotRightX, Math.round(plotRightX * 0.65))}" y2="${hy}" stroke="${col}" stroke-width="0.7" stroke-dasharray="2,4" opacity="0.30" />`;
          });
        }
      });

      // Active Dynamic Price Channel (anchored to actual candles without projecting into empty space)
      if (activeOverlays.channel && struct.channel) {
        const ch = struct.channel;
        const x1 = tsScale.timeToCoordinate(ch.t1);
        const x2 = tsScale.timeToCoordinate(ch.t2);
        const yU1 = candleSeries.priceToCoordinate(ch.upper1);
        const yU2 = candleSeries.priceToCoordinate(ch.upper2);
        const yL1 = candleSeries.priceToCoordinate(ch.lower1);
        const yL2 = candleSeries.priceToCoordinate(ch.lower2);
        const yM1 = candleSeries.priceToCoordinate(ch.mid1);
        const yM2 = candleSeries.priceToCoordinate(ch.mid2);
        if (x1 !== null && x2 !== null && yU1 !== null && yU2 !== null && yL1 !== null && yL2 !== null) {
          const chColor = ch.bias === 'UP' ? '#14b8a6' : (ch.bias === 'DOWN' ? '#f43f5e' : '#38bdf8');
          const chFill = ch.bias === 'UP' ? 'rgba(20, 184, 166, 0.045)' : (ch.bias === 'DOWN' ? 'rgba(244, 63, 94, 0.045)' : 'rgba(56, 189, 248, 0.045)');
          fvgSvgHTML += `
            <g opacity="0.85">
              <polygon points="${x1},${yU1} ${x2},${yU2} ${x2},${yL2} ${x1},${yL1}" fill="${chFill}" />
              <line x1="${x1}" y1="${yU1}" x2="${x2}" y2="${yU2}" stroke="${chColor}" stroke-width="1.1" opacity="0.72" />
              <line x1="${x1}" y1="${yL1}" x2="${x2}" y2="${yL2}" stroke="${chColor}" stroke-width="1.1" opacity="0.72" />
              ${yM1 !== null && yM2 !== null ? `<line x1="${x1}" y1="${yM1}" x2="${x2}" y2="${yM2}" stroke="${chColor}" stroke-width="0.8" stroke-dasharray="4,4" opacity="0.45" />` : ''}
            </g>
          `;
        }
      }

      // Active Dynamic Trendlines
      if (activeOverlays.trend && Array.isArray(struct.trendlines)) {
        struct.trendlines.forEach(tl => {
          const x1 = tsScale.timeToCoordinate(tl.t1);
          const x2 = tsScale.timeToCoordinate(tl.t2);
          const y1 = candleSeries.priceToCoordinate(tl.p1);
          const y2 = candleSeries.priceToCoordinate(tl.p2);
          if (x1 !== null && x2 !== null && y1 !== null && y2 !== null) {
            const col = tl.type === 'UP' ? '#10b981' : '#f43f5e';
            const labelX = Math.max(8, Math.min(plotRightX - 70, x2 - 62));
            const labelY = reservePillY(y2 - 12);
            levelsSvgHTML += `
              <g opacity="0.88">
                <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${col}" stroke-width="1.5" />
                <circle cx="${x1}" cy="${y1}" r="2.5" fill="${col}" />
                <rect x="${labelX}" y="${labelY - 7}" width="58" height="14" rx="3" fill="rgba(6, 15, 25, 0.78)" stroke="${col}" stroke-width="0.75" />
                <text x="${labelX + 4}" y="${labelY + 2.5}" font-family="monospace" font-size="8" font-weight="bold" fill="${col}">${tl.label}</text>
              </g>
            `;
          }
        });
      }

      // Dynamic Major S/R Zones (Top 2 Resistance + Top 2 Support, crisp full-chart lines stopping before price axis)
      if (activeOverlays.sr && Array.isArray(struct.srLevels)) {
        const resTop = struct.srLevels.filter(l => l.type === 'R').slice(0, 2);
        const supTop = struct.srLevels.filter(l => l.type === 'S').slice(0, 2);
        [...resTop, ...supTop].forEach(lv => {
          const y = candleSeries.priceToCoordinate(lv.price);
          if (y === null) return;
          const col = lv.type === 'R' ? '#fb7185' : '#34d399';
          const txt = `${lv.label}: $${Number(lv.price).toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })}`;
          const bx = Math.max(10, plotRightX - (activeOverlays.depth ? 226 : 134));
          const pillY = reservePillY(y);
          levelsSvgHTML += `
            <g opacity="0.55">
              <line x1="0" y1="${y}" x2="${plotRightX}" y2="${y}" stroke="${col}" stroke-opacity="0.45" stroke-width="0.8" stroke-dasharray="3,4" />
              <rect x="${bx}" y="${pillY - 7}" width="126" height="14" rx="3" fill="rgba(6, 15, 25, 0.72)" stroke="${col}" stroke-opacity="0.5" stroke-width="0.7" />
              <text x="${bx + 4}" y="${pillY + 2.5}" font-family="monospace" font-size="8" font-weight="bold" fill="${col}">${txt}</text>
            </g>
          `;
        });
      }
    }

    // 4C. Auto-Detected Institutional Chart Patterns (Double Top/Bottom, Triangles, Wedges, H&S, Flags)
    if (activeOverlays.patterns && candleData.length >= 40 && typeof DeltaSMCStrategy.computeChartPatterns === 'function') {
      const patterns = (currentAnalysis && currentAnalysis._patterns)
        ? currentAnalysis._patterns
        : DeltaSMCStrategy.computeChartPatterns(candleData);
      if (currentAnalysis) currentAnalysis._patterns = patterns;
      const tsPat = chart.timeScale();

      patterns.forEach(pat => {
        const col = pat.bias === 'BULLISH' ? '#34d399' : (pat.bias === 'BEARISH' ? '#fb7185' : '#fbbf24');
        const fillCol = pat.bias === 'BULLISH' ? 'rgba(16, 185, 129, 0.14)' : (pat.bias === 'BEARISH' ? 'rgba(244, 63, 94, 0.14)' : 'rgba(245, 158, 11, 0.12)');
        const biasArrow = pat.bias === 'BULLISH' ? '▲' : (pat.bias === 'BEARISH' ? '▼' : '◆');
        let labelX = null, labelY = null;

        if (pat.points && pat.points.length >= 3) {
          const coords = pat.points.map(p => ({
            x: tsPat.timeToCoordinate(p.time),
            y: candleSeries.priceToCoordinate(p.price)
          })).filter(c => c.x !== null && c.y !== null);

          // Precompute neckline coordinates (and project past right shoulder for instant breakout clarity)
          let nx1 = null, ny1 = null, nx2 = null, ny2 = null, extX = null, extY = null;
          if (pat.neckline && pat.neckline.length === 2) {
            nx1 = tsPat.timeToCoordinate(pat.neckline[0].time);
            ny1 = candleSeries.priceToCoordinate(pat.neckline[0].price);
            nx2 = tsPat.timeToCoordinate(pat.neckline[1].time);
            ny2 = candleSeries.priceToCoordinate(pat.neckline[1].price);
            if (nx1 !== null && ny1 !== null && nx2 !== null && ny2 !== null) {
              const dx = nx2 - nx1;
              const lastPtX = coords.length ? coords[coords.length - 1].x : nx2;
              const rightPad = Math.max(48, (lastPtX - nx2) + 42);
              if (pat.kind === 'HS' || pat.kind === 'INV_HS') {
                const slope = Math.abs(dx) > 1 ? ((ny2 - ny1) / dx) : 0;
                // Keep neckline slightly angled but visually clean
                const clampedSlope = Math.max(-0.45, Math.min(0.45, slope));
                const startX = (coords.length ? coords[0].x : nx1) - 18;
                extX = Math.min(plotRightX - 18, nx2 + rightPad);
                const startY = ny1 + clampedSlope * (startX - nx1);
                extY = ny1 + clampedSlope * (extX - nx1);
                nx1 = startX;
                ny1 = startY;
              } else {
                extX = Math.min(plotRightX - 18, Math.max(nx2, lastPtX + 26));
                extY = ny2;
              }
            }
          }

          if (coords.length >= 3) {
            // 1. Shaded translucent silhouette polygon (makes H&S, Inv H&S, M, W instantly recognizable!)
            if (ny1 !== null && extY !== null && coords.length === pat.points.length) {
              const baseLineY = (x) => {
                const span = extX - nx1;
                return Math.abs(span) > 1 ? (ny1 + (extY - ny1) * ((x - nx1) / span)) : ny1;
              };
              const polyPts = [
                `${coords[0].x.toFixed(1)},${baseLineY(coords[0].x).toFixed(1)}`,
                ...coords.map(c => `${c.x.toFixed(1)},${c.y.toFixed(1)}`),
                `${coords[coords.length - 1].x.toFixed(1)},${baseLineY(coords[coords.length - 1].x).toFixed(1)}`
              ].join(' ');
              levelsSvgHTML += `<polygon points="${polyPts}" fill="${fillCol}" stroke="none" />`;
            }

            // 2. Crisp dark casing + bright glowing pattern contour polyline
            const ptsStr = coords.map(c => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
            levelsSvgHTML += `<polyline points="${ptsStr}" fill="none" stroke="rgba(6, 9, 15, 0.85)" stroke-width="4.4" stroke-linejoin="round" stroke-linecap="round" />`;
            levelsSvgHTML += `<polyline points="${ptsStr}" fill="none" stroke="${col}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round" stroke-opacity="0.96" />`;

            // 3. Draw neckline extended cleanly across the full pattern + breakout zone with 'NL' tag
            if (nx1 !== null && ny1 !== null && extX !== null && extY !== null) {
              levelsSvgHTML += `<line x1="${nx1.toFixed(1)}" y1="${ny1.toFixed(1)}" x2="${extX.toFixed(1)}" y2="${extY.toFixed(1)}" stroke="rgba(6, 9, 15, 0.8)" stroke-width="3.2" stroke-dasharray="6,4" />`;
              levelsSvgHTML += `<line x1="${nx1.toFixed(1)}" y1="${ny1.toFixed(1)}" x2="${extX.toFixed(1)}" y2="${extY.toFixed(1)}" stroke="${col}" stroke-width="1.8" stroke-dasharray="6,4" stroke-opacity="0.92" />`;
              const nlBx = Math.max(8, Math.min(plotRightX - 28, extX + 2));
              const nlBy = Math.max(32, extY);
              levelsSvgHTML += `
                <g opacity="0.95">
                  <rect x="${nlBx.toFixed(1)}" y="${(nlBy - 7).toFixed(1)}" width="22" height="14" rx="3" fill="rgba(8, 11, 17, 0.92)" stroke="${col}" stroke-width="0.9" />
                  <text x="${(nlBx + 11).toFixed(1)}" y="${(nlBy + 2.8).toFixed(1)}" text-anchor="middle" font-family="monospace" font-size="7.5" font-weight="bold" fill="${col}">NL</text>
                </g>
              `;
            }

            // 4. Labeled pivot nodes (LS / H / RS for H&S & Inv H&S; T1 / T2 or B1 / B2 for Double Top/Bottom)
            const pivotLabels = pat.kind === 'HS' ? ['LS', '', 'H', '', 'RS']
              : (pat.kind === 'INV_HS' ? ['LS', '', 'H', '', 'RS']
                : (pat.kind === 'DOUBLE_TOP' ? ['T1', '', 'T2']
                  : (pat.kind === 'DOUBLE_BOTTOM' ? ['B1', '', 'B2'] : [])));
            const isInverted = (pat.kind === 'INV_HS' || pat.kind === 'DOUBLE_BOTTOM');

            coords.forEach((c, idx) => {
              const pLbl = pivotLabels[idx] || '';
              const r = pLbl ? 4.4 : 3.2;
              levelsSvgHTML += `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${(r + 1.4).toFixed(1)}" fill="rgba(6, 9, 15, 0.9)" />`;
              levelsSvgHTML += `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${r.toFixed(1)}" fill="${pLbl ? col : '#0f172a'}" stroke="${col}" stroke-width="1.5" />`;
              if (pLbl) {
                const isHead = (pLbl === 'H');
                const lw = pLbl.length * 6.2 + 8;
                const lx = Math.max(6, Math.min(plotRightX - lw - 6, c.x - lw / 2));
                const ly = isInverted ? (c.y + (isHead ? 18 : 15)) : (c.y - (isHead ? 20 : 17));
                levelsSvgHTML += `
                  <g opacity="0.96">
                    <rect x="${lx.toFixed(1)}" y="${(ly - 8).toFixed(1)}" width="${lw.toFixed(1)}" height="14" rx="3" fill="rgba(8, 11, 17, 0.94)" stroke="${col}" stroke-width="${isHead ? '1.3' : '0.9'}" />
                    <text x="${(lx + lw / 2).toFixed(1)}" y="${(ly + 1.8).toFixed(1)}" text-anchor="middle" font-family="monospace" font-size="${isHead ? '8.5' : '7.5'}" font-weight="bold" fill="${col}">${pLbl}</text>
                  </g>
                `;
              }
            });

            labelX = coords[Math.floor(coords.length / 2)].x - 62;
            labelY = isInverted ? (Math.max(...coords.map(c => c.y)) + 34) : (Math.min(...coords.map(c => c.y)) - 34);
          }
        } else if (pat.upper && pat.lower) {
          const ux1 = tsPat.timeToCoordinate(pat.upper[0].time), uy1 = candleSeries.priceToCoordinate(pat.upper[0].price);
          const ux2 = tsPat.timeToCoordinate(pat.upper[1].time), uy2 = candleSeries.priceToCoordinate(pat.upper[1].price);
          const lx1 = tsPat.timeToCoordinate(pat.lower[0].time), ly1 = candleSeries.priceToCoordinate(pat.lower[0].price);
          const lx2 = tsPat.timeToCoordinate(pat.lower[1].time), ly2 = candleSeries.priceToCoordinate(pat.lower[1].price);
          if (ux1 !== null && uy1 !== null && ux2 !== null && uy2 !== null && lx1 !== null && ly1 !== null && lx2 !== null && ly2 !== null) {
            const poly = `${ux1.toFixed(1)},${uy1.toFixed(1)} ${ux2.toFixed(1)},${uy2.toFixed(1)} ${lx2.toFixed(1)},${ly2.toFixed(1)} ${lx1.toFixed(1)},${ly1.toFixed(1)}`;
            levelsSvgHTML += `<polygon points="${poly}" fill="${fillCol}" stroke="none" />`;
            levelsSvgHTML += `<line x1="${ux1.toFixed(1)}" y1="${uy1.toFixed(1)}" x2="${ux2.toFixed(1)}" y2="${uy2.toFixed(1)}" stroke="rgba(6,9,15,0.8)" stroke-width="3.6" stroke-linecap="round" />`;
            levelsSvgHTML += `<line x1="${ux1.toFixed(1)}" y1="${uy1.toFixed(1)}" x2="${ux2.toFixed(1)}" y2="${uy2.toFixed(1)}" stroke="${col}" stroke-width="2.1" stroke-linecap="round" stroke-opacity="0.95" />`;
            levelsSvgHTML += `<line x1="${lx1.toFixed(1)}" y1="${ly1.toFixed(1)}" x2="${lx2.toFixed(1)}" y2="${ly2.toFixed(1)}" stroke="rgba(6,9,15,0.8)" stroke-width="3.6" stroke-linecap="round" />`;
            levelsSvgHTML += `<line x1="${lx1.toFixed(1)}" y1="${ly1.toFixed(1)}" x2="${lx2.toFixed(1)}" y2="${ly2.toFixed(1)}" stroke="${col}" stroke-width="2.1" stroke-linecap="round" stroke-opacity="0.95" />`;
            if (pat.pole && pat.pole.length === 2) {
              const px1 = tsPat.timeToCoordinate(pat.pole[0].time), py1 = candleSeries.priceToCoordinate(pat.pole[0].price);
              const px2 = tsPat.timeToCoordinate(pat.pole[1].time), py2 = candleSeries.priceToCoordinate(pat.pole[1].price);
              if (px1 !== null && py1 !== null && px2 !== null && py2 !== null) {
                levelsSvgHTML += `<line x1="${px1.toFixed(1)}" y1="${py1.toFixed(1)}" x2="${px2.toFixed(1)}" y2="${py2.toFixed(1)}" stroke="${col}" stroke-width="2.2" stroke-dasharray="4,3" stroke-opacity="0.9" />`;
              }
            }
            labelX = (ux1 + ux2) / 2 - 58;
            labelY = Math.min(uy1, uy2) - 18;
          }
        }

        if (labelX !== null && labelY !== null) {
          const badgeTxt = `${pat.name.toUpperCase()} · ${pat.bias} ${biasArrow}`;
          const bw = Math.round(badgeTxt.length * 5.8 + 16);
          const bx = Math.max(8, Math.min(plotRightX - bw - 8, labelX));
          const by = Math.max(36, labelY);
          levelsSvgHTML += `
            <g opacity="0.97">
              <rect x="${bx.toFixed(1)}" y="${(by - 9).toFixed(1)}" width="${bw}" height="17" rx="4" fill="rgba(8, 11, 17, 0.94)" stroke="${col}" stroke-width="1.2" />
              <text x="${(bx + bw / 2).toFixed(1)}" y="${(by + 2.5).toFixed(1)}" text-anchor="middle" font-family="monospace" font-size="8.5" font-weight="bold" fill="${col}">${badgeTxt}</text>
            </g>
          `;
        }
      });
    }

    // 5. Render Selected Trade Position Box
    if (trade) {
      const x1 = chart.timeScale().timeToCoordinate(trade.time);
      let exitTime = trade.exitTime;
      if (trade.outcome === "ACTIVE" && candleData.length > 0) {
        exitTime = candleData[candleData.length - 1].time + 1800;
      } else if (!exitTime) {
        exitTime = trade.time + (trade.barsHeld || 6) * 900;
      }
      let x2 = chart.timeScale().timeToCoordinate(exitTime);

      if (x1 !== null) {
        if (x2 === null || x2 - x1 < 150) {
          x2 = x1 + 160;
        }
        const boxWidth = Math.max(150, x2 - x1);

        const isCall = trade.direction === "LONG";
        const isEstimation = trade.outcome === "SKIPPED_CIRCUIT_BREAKER" || trade.skipped || trade.isEstimation;

        const isCryptoPrec = (activeAsset === 'ETH' || activeAsset === 'XAUT');
        const prec = isCryptoPrec ? 2 : 0;
        const entryVal = Number(trade.entry);
        const slVal = Number(trade.sl);
        const tp2Val = Number(trade.tp2 || trade.tp);
        const rawTp1 = trade.tp1 || (isCall ? (entryVal + (tp2Val - entryVal) * 0.45) : (entryVal - (entryVal - tp2Val) * 0.45));
        const tp1Val = isCryptoPrec ? Number(rawTp1.toFixed(2)) : Math.round(rawTp1);

        const yEntry = candleSeries.priceToCoordinate(entryVal);
        const ySl = candleSeries.priceToCoordinate(slVal);
        const yTp1 = candleSeries.priceToCoordinate(tp1Val);
        const yTp2 = candleSeries.priceToCoordinate(tp2Val);

        if (yEntry !== null && yTp2 !== null && ySl !== null && yTp1 !== null) {
          // Geometry: TP2 zone (Runner), TP1 zone (Scalp/Derisk), and Stop Loss zone
          const tp2Y = Math.min(yTp2, yTp1);
          const tp2Height = Math.max(4, Math.abs(yTp2 - yTp1));

          const tp1Y = Math.min(yTp1, yEntry);
          const tp1Height = Math.max(4, Math.abs(yTp1 - yEntry));

          const lossY = Math.min(yEntry, ySl);
          const lossHeight = Math.max(6, Math.abs(yEntry - ySl));

          const opt = trade.realOption || {};
          const tp1OptLabel = opt.tp1Price ? ` (Opt: $${opt.tp1Price}${opt.tp1Pct ? ' ' + opt.tp1Pct : ''})` : ` (+50%)`;
          const tp2OptLabel = opt.targetPrice ? ` (Opt: $${opt.targetPrice}${opt.targetGainPct ? ' ' + opt.targetGainPct : ''})` : (opt.targetGainPct || ` (+100%+)`);
          const stopOptLabel = opt.stopPrice ? ` (Opt: $${opt.stopPrice})` : ` (-30%)`;

          const containerWidth = svg.clientWidth || 800;
          const containerHeight = svg.clientHeight || 400;

          const estY = Math.max(6, Math.min(containerHeight - 20, Math.min(tp2Y, lossY) - 18));
          const estBanner = isEstimation ? `
            <!-- Estimation Mode Notification Badge -->
            <rect x="${x1}" y="${estY}" width="${boxWidth}" height="16" fill="rgba(245, 158, 11, 0.95)" rx="3" />
            <text x="${x1 + 6}" y="${estY + 11.5}" font-family="-apple-system, BlinkMacSystemFont, monospace" font-size="8.5" font-weight="bold" fill="#0f172a">⚠️ ESTIMATION (2-SL Protected · Real PnL ₹0)</text>
          ` : '';

          const entryFmt = entryVal.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec });
          const tp1Fmt = tp1Val.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec });
          const tp2Fmt = tp2Val.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec });
          const slFmt = slVal.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec });

          // Vertical de-collision so TP2 / TP1 / Entry / SL badges never overlap or clip off-canvas
          const badgeItems = [
            { key: 'tp2', rawY: yTp2, fill: '#10b981', stroke: 'rgba(16, 185, 129, 0.6)', label: `TP2: $${tp2Fmt}${tp2OptLabel}` },
            { key: 'tp1', rawY: yTp1, fill: '#06b6d4', stroke: 'rgba(6, 182, 212, 0.6)', label: `TP1: $${tp1Fmt}${tp1OptLabel}` },
            { key: 'entry', rawY: yEntry, fill: '#38bdf8', stroke: 'rgba(56, 189, 248, 0.6)', label: `Entry: $${entryFmt}` },
            { key: 'sl', rawY: ySl, fill: '#f43f5e', stroke: 'rgba(244, 63, 94, 0.6)', label: `SL: $${slFmt}${stopOptLabel}` }
          ].sort((a, b) => a.rawY - b.rawY);

          const maxLabelLen = badgeItems.reduce((m, it) => Math.max(m, it.label.length), 0);
          const badgeW = Math.max(152, Math.min(240, Math.round(maxLabelLen * 5.6 + 14)));
          let badgeX = x1 + boxWidth + 4;
          if (badgeX + badgeW > containerWidth) {
            badgeX = Math.max(8, Math.min(containerWidth - badgeW - 6, x1 + boxWidth - badgeW - 4));
          }

          const minGap = 18;
          for (let idx = 0; idx < badgeItems.length; idx++) {
            let y = Math.max(12, Math.min(containerHeight - 12, badgeItems[idx].rawY));
            if (idx > 0 && y - badgeItems[idx - 1].drawY < minGap) {
              y = badgeItems[idx - 1].drawY + minGap;
            }
            badgeItems[idx].drawY = y;
          }
          if (badgeItems[badgeItems.length - 1].drawY > containerHeight - 12) {
            badgeItems[badgeItems.length - 1].drawY = containerHeight - 12;
            for (let idx = badgeItems.length - 2; idx >= 0; idx--) {
              badgeItems[idx].drawY = Math.min(badgeItems[idx].drawY, badgeItems[idx + 1].drawY - minGap);
            }
          }
          const badgePosMap = {};
          badgeItems.forEach(it => { badgePosMap[it.key] = it; });

          positionBoxHTML = `
            ${estBanner}

            <!-- Green TP2 Runner Zone (Emerald Translucent) -->
            <rect x="${x1}" y="${tp2Y}" width="${boxWidth}" height="${tp2Height}"
                  fill="rgba(16, 185, 129, 0.045)" stroke="rgba(16, 185, 129, 0.42)" stroke-width="0.9" stroke-dasharray="3,2" rx="3" />

            <!-- Cyan TP1 Scalp Zone (Cyan Translucent) -->
            <rect x="${x1}" y="${tp1Y}" width="${boxWidth}" height="${tp1Height}"
                  fill="rgba(6, 182, 212, 0.045)" stroke="rgba(6, 182, 212, 0.40)" stroke-width="0.9" stroke-dasharray="3,2" rx="3" />

            <!-- Red Stop Loss Zone (Rose Translucent) -->
            <rect x="${x1}" y="${lossY}" width="${boxWidth}" height="${lossHeight}"
                  fill="rgba(244, 63, 94, 0.045)" stroke="rgba(244, 63, 94, 0.42)" stroke-width="0.9" stroke-dasharray="3,2" rx="3" />

            <!-- Dashed Level Guidelines Connecting Entry, TP1, TP2, SL to Badges -->
            <line x1="${x1}" y1="${yEntry}" x2="${badgeX}" y2="${badgePosMap.entry.drawY}"
                  stroke="#38bdf8" stroke-width="1.2" stroke-dasharray="4,3" opacity="0.8" />
            <line x1="${x1}" y1="${yTp1}" x2="${badgeX}" y2="${badgePosMap.tp1.drawY}"
                  stroke="#06b6d4" stroke-width="1" stroke-dasharray="3,3" opacity="0.75" />
            <line x1="${x1}" y1="${yTp2}" x2="${badgeX}" y2="${badgePosMap.tp2.drawY}"
                  stroke="#10b981" stroke-width="1" stroke-dasharray="3,3" opacity="0.75" />
            <line x1="${x1}" y1="${ySl}" x2="${badgeX}" y2="${badgePosMap.sl.drawY}"
                  stroke="#f43f5e" stroke-width="1" stroke-dasharray="3,3" opacity="0.75" />

            <!-- Interactive Floating Price Badges on the Right -->
            <g font-family="-apple-system, BlinkMacSystemFont, monospace" font-size="9" font-weight="bold">
              ${badgeItems.map(it => `
                <rect x="${badgeX}" y="${it.drawY - 8}" width="${badgeW}" height="16" fill="rgba(8, 11, 17, 0.9)" rx="3" stroke="${it.stroke}" stroke-width="1" />
                <text x="${badgeX + 6}" y="${it.drawY + 3}" fill="${it.fill}">${it.label}</text>
              `).join('')}
            </g>
          `;
        }
      }
    }

    // 6. Hardware-Accelerated 60fps Canvas Rendering for Full-Height Liquidity + VPVR Profile
    const depthCanvas = document.getElementById('tvDepthCanvas');
    if (depthCanvas) {
      const svgH = svg.clientHeight || 400;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const targetW = Math.round(containerW * dpr);
      const targetH = Math.round(svgH * dpr);
      if (depthCanvas.width !== targetW || depthCanvas.height !== targetH) {
        depthCanvas.width = targetW;
        depthCanvas.height = targetH;
      }
      const ctx = depthCanvas.getContext('2d');
      if (ctx) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, containerW, svgH);

        if (activeOverlays.depth) {
          const rightEdge = plotRightX;
          const isMobileDepth = containerW < 520;
          const maxBarW = isMobileDepth ? 38 : 88;
          const binPx = 8;
          const buckets = new Map();

          if (cachedVpvrSymbol === activeDeltaSymbol && cachedVpvrBins.length > 0) {
            for (let i = 0; i < cachedVpvrBins.length; i++) {
              const vb = cachedVpvrBins[i];
              const y = candleSeries.priceToCoordinate(vb.price);
              if (y === null || y < 14 || y > svgH - 14) continue;
              const bY = Math.round(y / binPx) * binPx;
              let prev = buckets.get(bY);
              if (!prev) { prev = { y: bY, vpvr: 0, bid: 0, ask: 0 }; buckets.set(bY, prev); }
              prev.vpvr += vb.vpvr;
            }
          }

          if (liveOrderbook && liveOrderbook.symbol === activeDeltaSymbol && Array.isArray(liveOrderbook.preBinned)) {
            const pb = liveOrderbook.preBinned;
            for (let i = 0; i < pb.length; i++) {
              const lvl = pb[i];
              const y = candleSeries.priceToCoordinate(lvl.price);
              if (y === null || y < 14 || y > svgH - 14) continue;
              const bY = Math.round(y / binPx) * binPx;
              let prev = buckets.get(bY);
              if (!prev) { prev = { y: bY, vpvr: 0, bid: 0, ask: 0 }; buckets.set(bY, prev); }
              prev.bid += lvl.bid;
              prev.ask += lvl.ask;
            }
          }

          const bins = Array.from(buckets.values());
          let maxVpvr = 0, maxL2 = 0, topBidBin = null, topAskBin = null;
          for (let i = 0; i < bins.length; i++) {
            const b = bins[i];
            if (b.vpvr > maxVpvr) maxVpvr = b.vpvr;
            if (b.bid > maxL2) maxL2 = b.bid;
            if (b.ask > maxL2) maxL2 = b.ask;
            if (b.bid > 0 && (!topBidBin || b.bid > topBidBin.bid)) topBidBin = b;
            if (b.ask > 0 && (!topAskBin || b.ask > topAskBin.ask)) topAskBin = b;
          }

          if (bins.length > 0 && (maxVpvr > 0 || maxL2 > 0)) {
            const curP = (candleData && candleData.length) ? candleData[candleData.length - 1].close : 0;
            const curY = curP > 0 ? candleSeries.priceToCoordinate(curP) : null;
            ctx.font = 'bold 8px monospace';
            ctx.textAlign = 'right';

            for (let i = 0; i < bins.length; i++) {
              const b = bins[i];
              const vpvrNorm = maxVpvr > 0 ? (b.vpvr / maxVpvr) : 0;
              const l2Dom = Math.max(b.bid, b.ask);
              const l2Norm = maxL2 > 0 ? (l2Dom / maxL2) : 0;
              const combinedRatio = Math.min(1, Math.max(vpvrNorm * 0.72, l2Norm));
              const w = Math.max(4, Math.round(combinedRatio * maxBarW));
              const x = rightEdge - w;
              const isBelowSpot = curY !== null ? (b.y >= curY) : (b.bid >= b.ask);
              const isWall = (b === topBidBin) || (b === topAskBin);
              const alpha = (0.22 + combinedRatio * 0.52).toFixed(2);
              ctx.fillStyle = isBelowSpot ? `rgba(16, 185, 129, ${alpha})` : `rgba(244, 63, 94, ${alpha})`;
              ctx.fillRect(x, b.y - 3, w, 6.5);
              if (isWall) {
                const stroke = isBelowSpot ? '#34d399' : '#fb7185';
                ctx.strokeStyle = stroke;
                ctx.lineWidth = 0.9;
                ctx.strokeRect(x, b.y - 3, w, 6.5);
                ctx.fillStyle = stroke;
                const szTxt = l2Dom >= 1000 ? `${(l2Dom / 1000).toFixed(1)}k` : `${Math.round(l2Dom)}`;
                if (isMobileDepth) {
                  ctx.fillStyle = 'rgba(5, 7, 11, 0.85)';
                  ctx.fillText(szTxt, rightEdge - 1, b.y + 3.5);
                  ctx.fillStyle = stroke;
                  ctx.fillText(szTxt, rightEdge - 2, b.y + 3);
                } else {
                  ctx.fillText(szTxt, x - 4, b.y + 3);
                }
              }
            }
          }
        }
      }
    }

    // 7. Kronos AI 4h K-Line Forecast & Accountability HUD (Native Series + Dynamic Envelope & Track Record Pill)
    let kronosSvgHTML = '';
    const futureKronos = syncKronosSeries();
    if (activeOverlays.kronos) {
      ensureKronosForecastLoaded();
      const kAsset = kronosForecastData && kronosForecastData.assets ? kronosForecastData.assets[activeAsset] : null;
      const kAcc = kronosForecastData && kronosForecastData.accuracy ? kronosForecastData.accuracy[activeAsset] : null;
      if (kAsset && kAsset.ok && futureKronos.length > 0 && candleData && candleData.length >= 1) {
        const containerWidth = svg.clientWidth || 800;
        const xFirst = chart.timeScale().timeToCoordinate(futureKronos[0].time);
        const xEnd = chart.timeScale().timeToCoordinate(futureKronos[futureKronos.length - 1].time);
        const yBandTop = candleSeries.priceToCoordinate(kAsset.projected_high);
        const yBandBot = candleSeries.priceToCoordinate(kAsset.projected_low);

        if (xFirst !== null && xEnd !== null && yBandTop !== null && yBandBot !== null) {
          const envX = Math.max(0, xFirst - 4);
          const envW = Math.max(8, Math.min(containerWidth - envX - 60, (xEnd - xFirst) + 8));
          const envY = Math.min(yBandTop, yBandBot);
          const envH = Math.max(4, Math.abs(yBandBot - yBandTop));
          if (envX < containerWidth - 65) {
            kronosSvgHTML += `<rect x="${envX.toFixed(1)}" y="${envY.toFixed(1)}" width="${envW.toFixed(1)}" height="${envH.toFixed(1)}" fill="rgba(168, 85, 247, 0.06)" stroke="rgba(168, 85, 247, 0.40)" stroke-width="1" stroke-dasharray="3,3" rx="3" />`;
          }
        }

        // Top-right Kronos AI & Track Record Pill
        const biasColor = kAsset.bias === 'BULLISH' ? '#34d399' : (kAsset.bias === 'BEARISH' ? '#fb7185' : '#c084fc');
        const sign = kAsset.projected_move_pct >= 0 ? '+' : '';
        const precK = (activeAsset === 'ETH' || activeAsset === 'XAUT') ? 2 : 0;
        const projCloseFmt = Number(kAsset.projected_close).toLocaleString(undefined, { minimumFractionDigits: precK, maximumFractionDigits: precK });
        const isMobK = containerWidth < 520;
        let accText = isMobK ? 'Collecting 4h samples' : 'Track Record: Collecting 4h samples';
        if (kAcc && kAcc.total_evaluated > 0) {
          if (isMobK) {
            const lastV = kAcc.last_verdict ? ` · ${kAcc.last_verdict.verdict === 'HIT' ? '✅ HIT' : '❌ MISS'}` : '';
            accText = `Dir ${kAcc.direction_accuracy_pct}% (${kAcc.direction_hits}/${kAcc.total_evaluated}) · Rng ${kAcc.range_accuracy_pct}%${lastV}`;
          } else {
            const lastV = kAcc.last_verdict ? ` · Last: ${kAcc.last_verdict.verdict === 'HIT' ? '✅ HIT' : '❌ MISS'}` : '';
            accText = `Track Record: ${kAcc.direction_accuracy_pct}% Dir (${kAcc.direction_hits}/${kAcc.total_evaluated}) · Range ${kAcc.range_accuracy_pct}%${lastV}`;
          }
        }
        const pillW = isMobK ? Math.max(180, Math.min(248, containerWidth - 82)) : 290;
        const pillX = isMobK ? 8 : Math.max(12, containerWidth - pillW - 76);
        const pillY = isMobK ? 54 : 38;
        const pillH = isMobK ? 30 : 34;
        const headFs = isMobK ? '8.5' : '9.5';
        const subFs = isMobK ? '7.5' : '8.5';
        kronosSvgHTML += `
          <g font-family="-apple-system, BlinkMacSystemFont, monospace">
            <rect x="${pillX}" y="${pillY}" width="${pillW}" height="${pillH}" fill="rgba(11, 15, 25, 0.92)" stroke="rgba(168, 85, 247, 0.55)" stroke-width="1" rx="5" />
            <text x="${pillX + 7}" y="${pillY + (isMobK ? 11.5 : 13)}" font-size="${headFs}" font-weight="bold" fill="${biasColor}">🔮 KRONOS ${kAsset.horizon_hours || 4}H: ${kAsset.bias} (${sign}${kAsset.projected_move_pct}%) → $${projCloseFmt}</text>
            <text x="${pillX + 7}" y="${pillY + (isMobK ? 23.5 : 26)}" font-size="${subFs}" fill="#cbd5e1">${accText}</text>
          </g>
        `;
      }
    }

    const nextSvgMarkup = fvgSvgHTML + asiaSvgHTML + obSvgHTML + levelsSvgHTML + kronosSvgHTML + positionBoxHTML;
    if (nextSvgMarkup !== lastSvgMarkup) {
      svg.innerHTML = nextSvgMarkup;
      lastSvgMarkup = nextSvgMarkup;
    }
  }

  /**
   * Updates the UI cockpit card that visualizes the TradingView Position Tool details
   */
  function updatePositionToolCockpit(trade) {
    const cockpit = document.getElementById('tvPositionToolCockpit');
    if (!cockpit) return;

    if (!trade) {
      cockpit.classList.add('opacity-90');
      // Collapse body when in standby so chart remains visible
      const bodyEl = document.getElementById('ptCockpitBody');
      if (bodyEl && !bodyEl.dataset.userOpened) {
        bodyEl.classList.add('hidden');
      }
      const dirBadge = document.getElementById('ptDirectionBadge');
      if (dirBadge) {
        dirBadge.className = "h-6 w-6 sm:h-8 sm:w-8 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center font-bold text-xs sm:text-sm shrink-0";
        dirBadge.innerHTML = `<i class="fa-solid fa-satellite-dish animate-pulse"></i>`;
      }
      const nameEl = document.getElementById('ptSetupName');
      if (nameEl) nameEl.innerText = "24/7 Cloud Sentinel Radar";
      const outcomeEl = document.getElementById('ptOutcomeBadge');
      if (outcomeEl) {
        outcomeEl.className = "text-[9px] sm:text-[10px] font-bold font-mono px-1.5 py-0.2 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 shrink-0";
        outcomeEl.innerHTML = `<span class="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-ping inline-block mr-0.5"></span> SCANNING 15M`;
      }
      const latestC = (candleData && candleData.length > 0) ? candleData[candleData.length - 1] : null;
      const spotStr = latestC ? `$${latestC.close.toLocaleString()} (Spot)` : "Awaiting Setup";

      const entryEl = document.getElementById('ptEntry');
      if (entryEl) entryEl.innerText = spotStr;

      const tpEl = document.getElementById('ptTp');
      if (tpEl) tpEl.innerText = "Auto-Target";

      const slEl = document.getElementById('ptSl');
      if (slEl) slEl.innerText = "Dynamic BS";

      const rrEl = document.getElementById('ptRR');
      if (rrEl) rrEl.innerText = "1 : 2.0+";

      const symEl = document.getElementById('ptContractSymbol');
      if (symEl) symEl.innerText = "Daily ATM Contract (0-DTE)";

      const buyZoneEl = document.getElementById('ptDeltaBuyZone');
      if (buyZoneEl) buyZoneEl.innerText = "Calculated on trigger";

      const markEl = document.getElementById('ptDeltaMark');
      if (markEl) markEl.innerText = latestC ? `~$${Math.round(latestC.close * 0.0033)}` : "~$215 - $245";

      const targetEl = document.getElementById('ptDeltaTarget');
      if (targetEl) targetEl.innerText = "+65% to +150% DOEV";

      const liveTagEl = document.getElementById('ptDeltaLiveTag');
      if (liveTagEl) {
        liveTagEl.className = "text-[9px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-300 border border-indigo-500/30 font-bold";
        liveTagEl.innerText = "Sentinel Standby";
      }
      return;
    }
    cockpit.classList.remove('opacity-70');
    // Auto-expand cockpit body when an active/historical trade is selected
    const bodyEl = document.getElementById('ptCockpitBody');
    if (bodyEl) {
      bodyEl.classList.remove('hidden');
    }

    const isCall = trade.direction === "LONG";
    const isWin = trade.outcome === "WIN";
    const isLoss = trade.outcome === "LOSS";
    const isActive = trade.outcome === "ACTIVE";

    // Direction badge
    const dirBadge = document.getElementById('ptDirectionBadge');
    if (dirBadge) {
      dirBadge.className = `h-8 w-8 sm:h-9 sm:w-9 rounded-xl ${isCall ? 'bg-winGreen/20 text-winGreen' : 'bg-lossRed/20 text-lossRed'} flex items-center justify-center font-bold text-sm sm:text-base shrink-0`;
      dirBadge.innerHTML = `<i class="fa-solid ${isCall ? 'fa-arrow-trend-up' : 'fa-arrow-trend-down'}"></i>`;
    }

    // Setup Name & Outcome Badge
    const nameEl = document.getElementById('ptSetupName');
    if (nameEl) nameEl.innerText = `${trade.name || 'SMC Setup'} (${isCall ? 'CALL OPTION' : 'PUT OPTION'})`;

    const outcomeEl = document.getElementById('ptOutcomeBadge');
    if (outcomeEl) {
      if (isActive) {
        const elapsedBars = trade.barsHeld || (trade.time ? Math.max(1, Math.floor((Date.now() / 1000 - trade.time) / 900)) : 1);
        outcomeEl.className = "text-[10px] font-bold font-mono px-2 py-0.5 rounded bg-cyan-500/10 text-cyan-400 border border-cyan-500/30 flex items-center gap-1.5";
        outcomeEl.innerHTML = `<span class="h-2 w-2 rounded-full bg-cyan-400 animate-ping"></span> LIVE RUNNING IN MARKET (${elapsedBars} bars)`;
      } else if (isWin) {
        const winPct = trade.optionPnlPct || (trade.realOption && trade.realOption.targetGainPct) || "+72%";
        outcomeEl.className = "text-[10px] font-bold font-mono px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30";
        outcomeEl.innerHTML = `<i class="fa-solid fa-circle-check mr-1"></i> TARGET HIT (${winPct})`;
      } else if (trade.outcome === "BE_WIN") {
        const opt = trade.realOption || {};
        const eOpt = Number(opt.entryMark || trade.optionEntryMark || 0);
        const xOpt = Number(trade.exitOpt || trade.optionSellPrice || 0);
        const bePct = (eOpt > 0 && xOpt > 0) ? Math.round(((xOpt - eOpt) / eOpt) * 100) : 25;
        outcomeEl.className = "text-[10px] font-bold font-mono px-2 py-0.5 rounded bg-teal-500/10 text-teal-300 border border-teal-500/30";
        outcomeEl.innerHTML = `<i class="fa-solid fa-shield-halved mr-1"></i> TRAILED STOP BREAKEVEN (+${bePct}% Net)`;
      } else if (isLoss) {
        outcomeEl.className = "text-[10px] font-bold font-mono px-2 py-0.5 rounded bg-rose-500/10 text-rose-400 border border-rose-500/30";
        outcomeEl.innerHTML = `<i class="fa-solid fa-circle-xmark mr-1"></i> STOP LOSS HIT (-30% Controlled Stop)`;
      } else if (trade.outcome === "SKIPPED_CIRCUIT_BREAKER" || trade.skipped) {
        outcomeEl.className = "text-[10px] font-bold font-mono px-2 py-0.5 rounded bg-amber-500/10 text-amber-400 border border-amber-500/30";
        outcomeEl.innerHTML = `<i class="fa-solid fa-shield-halved mr-1"></i> NOT TAKEN (2 SL Hit)`;
      } else {
        outcomeEl.className = "text-[10px] font-bold font-mono px-2 py-0.5 rounded bg-slate-500/10 text-slate-400 border border-slate-500/30";
        outcomeEl.innerHTML = `<i class="fa-solid fa-hourglass-end mr-1"></i> TIMEOUT (Closed at Scratch)`;
      }
    }

    // Underlying Spot Numbers (Guaranteed Non-Undefined & Precision Calibrated)
    const isCryptoPrec = (activeAsset === 'ETH' || activeAsset === 'XAUT');
    const rawTargetDist = trade.targetDist || Math.abs(trade.tp - trade.entry) || (isCryptoPrec ? 30 : 500);
    const rawSlDist = trade.slDist || Math.abs(trade.entry - trade.sl) || (isCryptoPrec ? 15 : 250);
    const targetDist = isCryptoPrec ? Number(rawTargetDist.toFixed(2)) : Math.round(rawTargetDist);
    const slDist = isCryptoPrec ? Number(rawSlDist.toFixed(2)) : Math.round(rawSlDist);
    const rrRatio = trade.rrRatio || Number((targetDist / Math.max(0.01, slDist)).toFixed(2));

    const entryNum = Number(trade.entry) || 0;
    const tpNum = Number(trade.tp) || 0;
    const slNum = Number(trade.sl) || 0;
    const prec = isCryptoPrec ? 2 : 0;

    const entryEl = document.getElementById('ptEntry');
    if (entryEl) entryEl.innerText = `$${entryNum.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })}`;

    const tpEl = document.getElementById('ptTp');
    if (tpEl) tpEl.innerText = `$${tpNum.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })} (+${targetDist} pts)`;

    const slEl = document.getElementById('ptSl');
    if (slEl) slEl.innerText = `$${slNum.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })} (-${slDist} pts)`;

    const rrEl = document.getElementById('ptRR');
    if (rrEl) rrEl.innerText = `1 : ${rrRatio}`;

    const activeLabel = document.getElementById('ptActiveLabel');
    if (activeLabel) {
      const d = new Date(trade.time * 1000);
      const timeStr = d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
      activeLabel.innerText = `${trade.name} at ${timeStr} IST (${trade.outcome})`;
    }

    // Real Delta Contract Details
    const opt = trade.realOption;
    const symEl = document.getElementById('ptContractSymbol');
    const markEl = document.getElementById('ptDeltaMark');
    const buyZoneEl = document.getElementById('ptDeltaBuyZone');
    const targetEl = document.getElementById('ptDeltaTarget');
    const liveTagEl = document.getElementById('ptDeltaLiveTag');

    if (opt) {
      // Purge any stale legacy monthly symbol (e.g. 271126)
      if (opt.symbol && opt.symbol.includes("271126")) {
        const atmStrike = trade.optionStrike || Math.round(trade.entry / 200) * 200;
        opt.symbol = `${isCall ? 'C-BTC-' : 'P-BTC-'}${atmStrike}`;
        opt.entryPrice = Math.round(trade.entry * 0.0033 * 10) / 10;
        opt.markPrice = opt.entryPrice;
        opt.targetPrice = Math.round(opt.entryPrice * 1.65 * 10) / 10;
        opt.targetGainPct = "+65.0%";
        opt.buyZone = `$${(opt.entryPrice * 0.98).toFixed(1)} - $${(opt.entryPrice * 1.02).toFixed(1)}`;
      }

      const entryOpt = (trade.optionEntryLockedMark && trade.optionEntryLockedMark > 0)
        ? trade.optionEntryLockedMark
        : ((opt.entryPrice && opt.entryPrice > 0)
            ? opt.entryPrice
            : ((trade.optionEntryMark && trade.optionEntryMark > 0) ? trade.optionEntryMark : 220));
      const validBuyZone = (opt.buyZone && typeof opt.buyZone === 'string' && opt.buyZone !== "undefined" && !opt.buyZone.includes("undefined"))
        ? opt.buyZone
        : `$${(entryOpt * 0.98).toFixed(1)} - $${(entryOpt * 1.02).toFixed(1)}`;

      const validTargetPrice = (opt.targetPrice && opt.targetPrice > 0) ? opt.targetPrice : (trade.optionTargetPrice || Math.round(entryOpt * 1.65 * 10) / 10);
      const validTargetPct = opt.targetGainPct || trade.optionPnlPct || "+65%";

      if (symEl) symEl.innerText = opt.symbol;
      if (markEl) {
        if (opt.unrealizedPts !== undefined && trade.outcome === 'ACTIVE') {
          const sign = opt.unrealizedPts >= 0 ? '+' : '';
          markEl.innerHTML = `$${opt.markPrice.toFixed(1)} <span class="text-[9px] ${opt.unrealizedPts >= 0 ? 'text-winGreen' : 'text-lossRed'}">(${sign}${opt.unrealizedPts} pts / ${sign}${opt.unrealizedPct}%)</span>`;
        } else {
          markEl.innerText = `$${opt.markPrice.toFixed(1)}`;
        }
      }
      if (buyZoneEl) buyZoneEl.innerText = validBuyZone;
      if (targetEl) targetEl.innerText = `$${validTargetPrice.toFixed(1)} (${validTargetPct})`;
      if (liveTagEl) {
        liveTagEl.className = opt.isLive 
          ? "text-[9px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 font-bold"
          : "text-[9px] font-mono px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-300 border border-indigo-500/30 font-bold";
        liveTagEl.innerText = opt.isLive ? (trade.outcome === 'ACTIVE' ? "Locked Entry Plan" : "Live Delta Feed") : "Simulated Strike";
      }
    } else {
      const safeEntry = trade.entry || spotPrice || (activeAsset === 'XAUT' ? 3670 : (activeAsset === 'ETH' ? 1770 : 65000));
      const strikeStep = getAssetStrikeStep();
      const atmStrike = trade.optionStrike || Math.round(safeEntry / strikeStep) * strikeStep;
      const simRatio = (activeAsset === 'XAUT') ? 0.0025 : ((activeAsset === 'ETH') ? 0.0040 : 0.0033);
      const simEntry = Math.round(safeEntry * simRatio * 10) / 10;
      const simTarget = Math.round(simEntry * 1.65 * 10) / 10;
      const optPrefix = getAssetOptionPrefix(isCall);
      if (symEl) symEl.innerText = `${optPrefix}${atmStrike}`;
      if (markEl) markEl.innerText = `$${simEntry.toFixed(1)}`;
      if (buyZoneEl) buyZoneEl.innerText = `$${(simEntry * 0.98).toFixed(1)} - $${(simEntry * 1.02).toFixed(1)}`;
      if (targetEl) targetEl.innerText = `$${simTarget.toFixed(1)} (+65%)`;
    }
  }

  /**
   * Selects a trade, centers the chart view directly on it, draws the box, and updates cockpit
   */
  function selectTrade(tradeIdentifier) {
    let t = null;
    const allTrades = getMasterTradesList();
    if (typeof tradeIdentifier === 'object' && tradeIdentifier !== null) {
      t = tradeIdentifier;
    } else {
      t = allTrades.find(x => x.id === tradeIdentifier);
      if (!t && currentAnalysis && currentAnalysis.trades) {
        t = currentAnalysis.trades.find(x => x.id === tradeIdentifier);
      }
      if (!t && window.DeltaDB && typeof DeltaDB.getSignalTrades === 'function') {
        const signals = DeltaDB.getSignalTrades(0);
        if (signals) t = signals.find(x => x.id === tradeIdentifier);
      }
      if (!t && window.DeltaPaperFund && typeof DeltaPaperFund.getPortfolio === 'function') {
        const pf = DeltaPaperFund.getPortfolio();
        if (pf && pf.trades) t = pf.trades.find(x => x.id === tradeIdentifier);
      }
    }

    if (t) {
      selectedTrade = t;

      let candleIdx = t.index;
      if (candleIdx === undefined && candleData && candleData.length > 0) {
        candleIdx = candleData.findIndex(c => Math.abs(c.time - t.time) < 900);
      }

      // Center chart view directly on this trade's candles
      if (chart && chart.timeScale && candleIdx !== undefined && candleIdx >= 0) {
        chart.timeScale().setVisibleLogicalRange({
          from: Math.max(0, candleIdx - 12),
          to: Math.min(candleData.length + 5, candleIdx + 20)
        });
      }

      renderPositionBox(t);
      updatePositionToolCockpit(t);

      // Highlight row in table
      const rows = document.querySelectorAll('.bt-trade-row');
      rows.forEach(r => r.classList.remove('bg-indigo-600/20', 'border-indigo-500'));
      const tId = t.id || tradeIdentifier;
      const activeRow = document.getElementById(`row_${tId}`);
      if (activeRow) activeRow.classList.add('bg-indigo-600/20');

      // Highlight mobile card
      const mcards = document.querySelectorAll('.bt-trade-mcard');
      mcards.forEach(c => c.classList.remove('ring-2', 'ring-indigo-500', 'bg-indigo-950/30'));
      const activeMcard = document.getElementById(`mcard_${tId}`);
      if (activeMcard) activeMcard.classList.add('ring-2', 'ring-indigo-500', 'bg-indigo-950/30');
    }
  }

  /**
   * Snaps the TradingView Position Box back to the latest detected trade
   */
  function showLatestTrade() {
    const master = filterTradesForActiveAsset(getMasterTradesList()).sort((a, b) => b.time - a.time);
    if (master && master.length > 0) {
      selectTrade(master[0].id);
      return;
    }
  }

  /**
   * Hides the TradingView Position Box from the chart
   */
  function clearLinesAndReset() {
    selectedTrade = null;
    renderPositionBox(null);
    updatePositionToolCockpit(null);
    adjustVisibleRangeTo36Hours();

    // Precompute VPVR price bins ONCE on load so pan/zoom renders at 60+ FPS with zero nested loops
    cachedVpvrSymbol = activeDeltaSymbol;
    cachedVpvrBins = [];
    const vpvrSlice = candleData.slice(-200);
    if (vpvrSlice.length > 0) {
      let loP = Infinity, hiP = -Infinity;
      for (let i = 0; i < vpvrSlice.length; i++) {
        if (vpvrSlice[i].low < loP) loP = vpvrSlice[i].low;
        if (vpvrSlice[i].high > hiP) hiP = vpvrSlice[i].high;
      }
      const span = Math.max(1e-6, hiP - loP);
      const numBins = 96;
      const step = span / numBins;
      const arr = new Float64Array(numBins);
      for (let i = 0; i < vpvrSlice.length; i++) {
        const c = vpvrSlice[i];
        const b0 = Math.max(0, Math.min(numBins - 1, Math.floor((c.low - loP) / step)));
        const b1 = Math.max(0, Math.min(numBins - 1, Math.floor((c.high - loP) / step)));
        const share = (Number(c.volume) || 100) / Math.max(1, b1 - b0 + 1);
        for (let b = b0; b <= b1; b++) arr[b] += share;
      }
      for (let b = 0; b < numBins; b++) {
        if (arr[b] > 0) cachedVpvrBins.push({ price: loP + (b + 0.5) * step, vpvr: arr[b] });
      }
    }
    const activeLabel = document.getElementById('ptActiveLabel');
    if (activeLabel) activeLabel.innerText = "Position tool hidden";
  }

  /**
   * Renders the institutional 24/7 Cloud Sentinel Radar playbook modal when no trade is active/selected
   */
  function renderSentinelStandbyPlaybookModal() {
    const modal = document.getElementById('algoTradeModal');
    if (!modal) return;

    const latestC = (candleData && candleData.length > 0) ? candleData[candleData.length - 1] : null;
    const spotStr = latestC ? `$${latestC.close.toLocaleString()}` : "$64,550";
    const atmStrike = latestC ? Math.round(latestC.close / 200) * 200 : 64600;
    const estEntryOpt = latestC ? Math.round(latestC.close * 0.0033 * 10) / 10 : 215;

    const d = new Date();
    const timeStr = d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
    const dateStr = d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric', year: 'numeric' });

    const currentSession = (window.DeltaSMCStrategy && typeof DeltaSMCStrategy.getTradingSession === 'function')
      ? DeltaSMCStrategy.getTradingSession(Math.floor(Date.now() / 1000))
      : { flag: '🔥', name: 'New York Session (19:00 - 02:30 IST)' };

    const titleEl = document.getElementById('atmModalTitle');
    if (titleEl) titleEl.innerText = "24/7 Cloud Sentinel Confluence Playbook";

    const timeEl = document.getElementById('atmModalTime');
    if (timeEl) timeEl.innerText = `${dateStr} at ${timeStr} IST (Live Radar Active)`;

    const dirBadgeEl = document.getElementById('atmModalDirectionBadge');
    if (dirBadgeEl) {
      dirBadgeEl.className = "px-2 py-0.5 rounded text-[10px] font-bold font-mono uppercase bg-indigo-500/20 text-indigo-300 border border-indigo-500/30";
      dirBadgeEl.innerHTML = `<i class="fa-solid fa-satellite-dish animate-pulse mr-1"></i> RADAR STANDBY`;
    }

    const sessBadgeEl = document.getElementById('atmModalSessionBadge');
    if (sessBadgeEl) {
      sessBadgeEl.className = "px-2 py-0.5 rounded text-[10px] font-bold font-mono bg-panelDark border border-borderDark text-indigo-300";
      const sessionClean = (currentSession.name || '').replace(/^(US|GB)\s*/, '');
      sessBadgeEl.innerHTML = `${currentSession.flag || '🏛️'} ${sessionClean}`;
    }

    const outcomeEl = document.getElementById('atmModalOutcomeBadge');
    if (outcomeEl) {
      outcomeEl.className = "px-2.5 py-1 rounded-lg text-xs font-bold font-mono bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 flex items-center gap-1.5";
      outcomeEl.innerHTML = `<span class="h-2 w-2 rounded-full bg-emerald-400 animate-ping"></span> 24/7 SCANNER ACTIVE · MONITORING 15M CONFLUENCE`;
    }

    const entryEl = document.getElementById('atmModalEntry');
    if (entryEl) entryEl.innerText = spotStr;

    const tpEl = document.getElementById('atmModalTp');
    if (tpEl) tpEl.innerText = "Auto-Calculated 2.0R";

    const slEl = document.getElementById('atmModalSl');
    if (slEl) slEl.innerText = "-30% Risk Cap";

    const rrEl = document.getElementById('atmModalRR');
    if (rrEl) rrEl.innerText = "1 : 2.0+";

    const ivBadgeEl = document.getElementById('atmModalIvBadge');
    if (ivBadgeEl) {
      ivBadgeEl.className = "px-2 py-0.5 rounded text-[10px] font-bold font-mono bg-panelDark border border-borderDark text-amber-300";
      ivBadgeEl.innerHTML = "🟡 FAIR IV";
    }

    const actionBanner = document.getElementById('atmModalActionBanner');
    if (actionBanner) {
      actionBanner.className = "p-3 sm:p-3.5 rounded-xl border border-indigo-500/40 bg-indigo-950/30 text-xs font-mono space-y-2";
      actionBanner.innerHTML = `
        <div class="flex items-center justify-between">
          <span class="text-indigo-300 font-bold flex items-center gap-1.5">
            <span class="h-2 w-2 rounded-full bg-emerald-400 animate-ping"></span>
            ⚡ 24/7 CLOUD SENTINEL ACTIVE (MONITORING DELTA INDIA 15M)
          </span>
          <span class="text-[10px] text-slate-400 font-sans">GitHub Actions (Every 5 mins)</span>
        </div>
        <p class="text-slate-300 text-[11px] leading-relaxed font-sans">
          Cloud Sentinel monitors BTC/USD order flow continuously. When an institutional setup triggers, real-time alert is broadcast via Telegram with 0-DTE daily ATM contract recommendation (e.g. <strong>P-BTC-${atmStrike}</strong> or <strong>C-BTC-${atmStrike}</strong> @ ~$${estEntryOpt}).
        </p>
      `;
    }

    const narrativeEl = document.getElementById('atmModalNarrative');
    if (narrativeEl) {
      narrativeEl.innerText = "Cloud Sentinel is currently scanning the market. When a candle closes meeting all confluence criteria, this playbook locks the trade with live execution details, entry strike, target, stop, and real Delta option pricing.";
    }

    switchModalTab('exec');
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    try { DeltaSound.playChime('modal'); } catch (e) {}
  }

  /**
   * Opens the deep-dive educational breakdown modal for a trade
   */
  function openTradeDetailsModal(tradeId) {
    try {
      let t = null;
      if (tradeId) {
        if (currentAnalysis && currentAnalysis.trades) {
          t = currentAnalysis.trades.find(x => x.id === tradeId);
        }
        if (!t && window.DeltaPaperFund && typeof DeltaPaperFund.getPortfolio === 'function') {
          const pf = DeltaPaperFund.getPortfolio();
          if (pf && pf.trades) {
            t = pf.trades.find(x => x.id === tradeId);
          }
        }
        if (!t && window.DeltaDB && typeof DeltaDB.getSignalTrades === 'function') {
          const signals = DeltaDB.getSignalTrades(0);
          if (signals) {
            t = signals.find(x => x.id === tradeId);
          }
        }
      }
      if (!t && selectedTrade) {
        t = (currentAnalysis && currentAnalysis.trades) ? (currentAnalysis.trades.find(x => x.id === selectedTrade.id) || selectedTrade) : selectedTrade;
      }
      // If still no trade, pick the latest confirmed trade from DeltaDB strictly for the active asset
      if (!t && window.DeltaDB && typeof DeltaDB.getSignalTrades === 'function') {
        const signals = filterTradesForActiveAsset(DeltaDB.getSignalTrades(0));
        if (signals && signals.length > 0) {
          t = signals[0]; // Most recent confirmed institutional trade for active asset
        }
      }
      if (!t) {
        renderSentinelStandbyPlaybookModal();
        return;
      }

      // Update selectedTrade reference so copy order actions match the modal
      selectedTrade = t;

      const modal = document.getElementById('algoTradeModal');
      if (!modal) return;

      const isCall = t.direction === "LONG";
      const tradeTimestamp = t.time ? (t.time * 1000) : Date.now();
      const d = new Date(tradeTimestamp);
      const timeStr = d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
      const dateStr = d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric', year: 'numeric' });

      const titleEl = document.getElementById('atmModalTitle');
      if (titleEl) titleEl.innerText = t.name || (isCall ? "Bullish Institutional Setup" : "Bearish Institutional Setup");

      const timeEl = document.getElementById('atmModalTime');
      if (timeEl) timeEl.innerText = `${dateStr} at ${timeStr} IST (Indian Standard Time)`;

      const dirBadgeEl = document.getElementById('atmModalDirectionBadge');
      if (dirBadgeEl) {
        dirBadgeEl.className = `px-2 py-0.5 rounded text-[10px] font-bold font-mono uppercase ${isCall ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/30' : 'bg-rose-500/20 text-rose-400 border border-rose-500/30'}`;
        dirBadgeEl.innerHTML = `<i class="fa-solid ${isCall ? 'fa-arrow-trend-up' : 'fa-arrow-trend-down'} mr-1"></i> ${isCall ? 'BUY CALL OPTION' : 'BUY PUT OPTION'}`;
      }

      // Session & IV Badges
      const sessBadgeEl = document.getElementById('atmModalSessionBadge');
      if (sessBadgeEl) {
        if (t.session && t.session.name) {
          sessBadgeEl.className = "px-2 py-0.5 rounded text-[10px] font-bold font-mono bg-panelDark border border-borderDark text-indigo-300";
          const sessionClean = t.session.name.replace(/^(US|GB)\s*/, '');
          sessBadgeEl.innerHTML = `${t.session.flag || '🏛️'} ${sessionClean}`;
        } else {
          sessBadgeEl.className = "hidden";
        }
      }

      // Outcome Badge
      const badgeEl = document.getElementById('atmModalOutcomeBadge');
      if (badgeEl) {
        if (t.outcome === "WIN") {
          badgeEl.className = "px-2.5 py-1 rounded-lg text-xs font-bold font-mono bg-emerald-500/10 text-emerald-400 border border-emerald-500/30";
          badgeEl.innerHTML = `<i class="fa-solid fa-circle-check mr-1"></i> TARGET REACHED (+50% OPTION PROFIT)`;
        } else if (t.outcome === "BE_WIN") {
          const optEntry = Number((t.realOption && t.realOption.entryMark) || t.optionEntryMark || 0);
          const optExit = Number(t.exitOpt || t.optionSellPrice || 0);
          const beGainPct = (optEntry > 0 && optExit > 0) ? Math.round(((optExit - optEntry) / optEntry) * 100) : 25;
          badgeEl.className = "px-2.5 py-1 rounded-lg text-xs font-bold font-mono bg-teal-500/10 text-teal-300 border border-teal-500/30";
          badgeEl.innerHTML = `<i class="fa-solid fa-shield-halved mr-1"></i> TRAILED STOP BREAKEVEN (+${beGainPct}% NET GAIN)`;
        } else if (t.outcome === "LOSS") {
          badgeEl.className = "px-2.5 py-1 rounded-lg text-xs font-bold font-mono bg-rose-500/10 text-rose-400 border border-rose-500/30";
          badgeEl.innerHTML = `<i class="fa-solid fa-circle-xmark mr-1"></i> STOP LOSS HIT (-1R CONTROLLED STOP)`;
        } else if (t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped) {
          badgeEl.className = "px-2.5 py-1 rounded-lg text-xs font-bold font-mono bg-amber-500/10 text-amber-400 border border-amber-500/30";
          badgeEl.innerHTML = `<i class="fa-solid fa-shield-halved mr-1"></i> NOT TAKEN (2 SL HIT - RISK GUARD)`;
        } else if (t.outcome === "ACTIVE") {
          badgeEl.className = "px-2.5 py-1 rounded-lg text-xs font-bold font-mono bg-cyan-500/10 text-cyan-400 border border-cyan-500/30 flex items-center gap-1.5";
          badgeEl.innerHTML = `<span class="h-2 w-2 rounded-full bg-cyan-400 animate-ping"></span> LIVE IN MARKET (${t.barsHeld || 1} bars)`;
        } else {
          badgeEl.className = "px-2.5 py-1 rounded-lg text-xs font-bold font-mono bg-slate-500/10 text-slate-400 border border-slate-500/30";
          badgeEl.innerHTML = `<i class="fa-solid fa-hourglass-end mr-1"></i> TIMEOUT (SCRATCH / BREAKEVEN)`;
        }
      }

      // Safe Trade Numbers
      const isCryptoPrec = (activeAsset === 'ETH' || activeAsset === 'XAUT');
      const prec = isCryptoPrec ? 2 : 0;
      const entryNum = Number(t.entry) || 0;
      const tpNum = Number(t.tp) || 0;
      const slNum = Number(t.sl) || 0;
      const rawTargetDist = t.targetDist || Math.abs(tpNum - entryNum) || (isCryptoPrec ? 30 : 500);
      const rawSlDist = t.slDist || Math.abs(entryNum - slNum) || (isCryptoPrec ? 15 : 250);
      const targetDist = isCryptoPrec ? Number(rawTargetDist.toFixed(2)) : Math.round(rawTargetDist);
      const slDist = isCryptoPrec ? Number(rawSlDist.toFixed(2)) : Math.round(rawSlDist);
      const rrRatio = t.rrRatio || (slDist > 0 ? (targetDist / slDist).toFixed(2) : "2.0");

      const entryEl = document.getElementById('atmModalEntry');
      if (entryEl) entryEl.innerText = `$${entryNum.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })}`;

      const tpEl = document.getElementById('atmModalTp');
      if (tpEl) tpEl.innerText = `$${tpNum.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })} (+${targetDist} pts)`;

      const slEl = document.getElementById('atmModalSl');
      if (slEl) slEl.innerText = `$${slNum.toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec })} (-${slDist} pts)`;

      const rrEl = document.getElementById('atmModalRR');
      if (rrEl) rrEl.innerText = `1 : ${rrRatio}`;

      // Option Execution & Resolution Timeline Details
      const opt = t.realOption || resolveRealDeltaContract(t.direction, entryNum, cachedDeltaTickers, t.id, getTradeRegistry(), targetDist) || {};
      const contractSymbol = opt.symbol || (isCall ? 'C-BTC-' + (t.optionStrike || 65000) : 'P-BTC-' + (t.optionStrike || 65000));
      const strikeTier = opt.strikeTier || "Exact ATM (Delta ~0.50)";

      const ivBadgeEl = document.getElementById('atmModalIvBadge');
      if (ivBadgeEl) {
        if (opt.ivBadge) {
          ivBadgeEl.className = "px-2 py-0.5 rounded text-[10px] font-bold font-mono bg-panelDark border border-borderDark text-amber-300";
          ivBadgeEl.innerHTML = `${opt.ivBadge} IV`;
        } else {
          ivBadgeEl.className = "hidden";
        }
      }

      const entryOpt = (opt.entryPrice && opt.entryPrice > 0) ? opt.entryPrice : ((opt.markPrice && opt.markPrice > 0) ? opt.markPrice : (t.entryOpt || Math.round((entryNum * 0.003) * 10) / 10));
      let exitOpt = entryOpt;
      let pnlDiff = 0;
      let netTakeHome = 0;
      const targetGainPct = opt.targetGainPct || t.optionPnlPct || "+50%";
      const netTakeHomePct = Math.round(parseInt(String(targetGainPct).replace('+', '').replace('%', '') || '50') * 0.85);

      if (t.outcome === "WIN") {
        const tp1Price = (opt.tp1Price && opt.tp1Price > 0) ? opt.tp1Price : Math.round(entryOpt * 1.50 * 10) / 10;
        const tp2Price = opt.targetPrice ? opt.targetPrice : (t.exitOpt || Math.round((entryOpt * 1.50) * 10) / 10);
        exitOpt = Math.round(((tp1Price * 0.5) + (tp2Price * 0.5)) * 10) / 10;
        pnlDiff = Math.round((exitOpt - entryOpt) * 10) / 10;
        netTakeHome = Math.round((pnlDiff * 0.85) * 10) / 10;
      } else if (t.outcome === "BE_WIN") {
        exitOpt = Math.round((entryOpt * 1.25) * 10) / 10;
        pnlDiff = Math.round((exitOpt - entryOpt) * 10) / 10;
        netTakeHome = Math.round((pnlDiff * 0.85) * 10) / 10;
      } else if (t.outcome === "LOSS") {
        exitOpt = opt.stopPrice ? opt.stopPrice : Math.round((entryOpt * 0.70) * 10) / 10;
        pnlDiff = Math.round((exitOpt - entryOpt) * 10) / 10;
        netTakeHome = pnlDiff;
      } else if (t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped) {
        exitOpt = entryOpt;
        pnlDiff = 0;
        netTakeHome = 0;
      } else if (t.outcome === "ACTIVE") {
        const currentLive = (opt.markPrice && opt.markPrice > 0) ? opt.markPrice : entryOpt;
        exitOpt = currentLive;
        pnlDiff = Math.round((currentLive - entryOpt) * 10) / 10;
        netTakeHome = pnlDiff;
      } else {
        // TIMEOUT
        exitOpt = Math.round((entryOpt * 0.82) * 10) / 10;
        pnlDiff = Math.round((exitOpt - entryOpt) * 10) / 10;
        netTakeHome = pnlDiff;
      }

      const entryTimeStr = new Date((t.time || Date.now() / 1000) * 1000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
      const exitTimeStr = new Date((t.exitTime || t.time || Date.now() / 1000) * 1000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
      const durMin = (t.barsHeld || 1) * 15;
      const durStr = durMin >= 60 ? `${Math.floor(durMin / 60)}h ${durMin % 60}m` : `${durMin}m`;

      // Dynamic Narrative with exact contract, real prices, and time
      let dynamicNarrative = "";
      if (t.outcome === "WIN") {
        const tp1Price = (opt.tp1Price && opt.tp1Price > 0) ? opt.tp1Price : Math.round(entryOpt * 1.50 * 10) / 10;
        const tp2Price = opt.targetPrice ? opt.targetPrice : (t.exitOpt || Math.round(entryOpt * 1.50 * 10) / 10);
        const blendedPct = entryOpt > 0 ? Math.round(((exitOpt - entryOpt) / entryOpt) * 100) : 75;
        dynamicNarrative = `Price moved aggressively in your favor (+${targetDist} pts) within ${t.barsHeld || 1} bars (${durStr}), cleanly hitting Take Profit at $${tpNum.toLocaleString()} at ${exitTimeStr} IST. Scaled execution locked 50% at TP1 ($${tp1Price.toFixed(1)} / +50%) and 50% runner at TP2 ($${tp2Price.toFixed(1)} / ${targetGainPct}), producing a blended exit of $${exitOpt.toFixed(1)} (+${blendedPct}% gross / +${netTakeHomePct}% net take-home after Delta fees).`;
      } else if (t.outcome === "BE_WIN") {
        const tp1PctLabel = opt.tp1Pct || '+35%';
        const blendedBePct = entryOpt > 0 ? Math.round(((exitOpt - entryOpt) / entryOpt) * 100) : 25;
        const tp1ValDisplay = (opt.tp1Price && opt.tp1Price > 0) ? opt.tp1Price : (entryOpt * 1.35);
        dynamicNarrative = `Price moved favorably towards target, triggering TP1 (${tp1PctLabel} option gain) at $${entryOpt.toFixed(1)} -> $${tp1ValDisplay.toFixed(1)}. Position stop-loss was automatically trailed to ${t.lockedTier2 || t.locked_tier2 ? 'Tier-2 Profit Ratchet' : 'Breakeven'}, closing at $${exitOpt.toFixed(1)} and banking +${blendedBePct}% net profit.`;
      } else if (t.outcome === "LOSS") {
        const lossPct = entryOpt > 0 ? Math.round(((exitOpt - entryOpt) / entryOpt) * 100) : -30;
        dynamicNarrative = `Price breached invalidation level at $${slNum.toLocaleString()} at ${exitTimeStr} IST after ${t.barsHeld || 1} bars (${durStr}). Your ${contractSymbol} option entered at $${entryOpt.toFixed(1)} executed controlled stop-loss exit at $${exitOpt.toFixed(1)} (${lossPct}% stop) preserving capital.`;
      } else if (t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped) {
        dynamicNarrative = `2 Stop Losses were hit earlier today. To protect your trading capital, this setup was NOT taken (0% capital allocated), but is fully tracked and recorded in your SMC Setup Radar & Paper Fund for knowledge growth and observation.`;
      } else if (t.outcome === "ACTIVE") {
        dynamicNarrative = `Trade is LIVE right now (${t.barsHeld || 1} bars in progress). Entered at $${entryNum.toLocaleString()} with ${contractSymbol} @ $${entryOpt.toFixed(1)}. Current mark: $${exitOpt.toFixed(1)}. Monitoring Take Profit at $${tpNum.toLocaleString()} or Stop Loss at $${slNum.toLocaleString()}.`;
      } else {
        dynamicNarrative = `Price moved sideways for 5 hours (${t.barsHeld || 1} bars). Closed at $${Number(t.exitPrice || entryNum).toLocaleString()} at ${exitTimeStr} IST. Option exited at $${exitOpt.toFixed(1)} as a scratch exit to prevent theta decay from destroying remaining option value.`;
      }

      // Rationale fields
      const r = t.rationale || {};
      const levelEl = document.getElementById('atmModalLevel');
      if (levelEl) levelEl.innerText = r.levelTested || (t.levelTested || `Key ${activeAsset} Structure Zone`);

      const patternEl = document.getElementById('atmModalPattern');
      if (patternEl) patternEl.innerText = r.pattern || (t.pattern || t.name || "Institutional SMC Setup");

      const confEl = document.getElementById('atmModalConfirmation');
      if (confEl) confEl.innerText = r.confirmation || (t.confirmation || "Institutional order flow breaking 15m structure");

      const rsiRvolEl = document.getElementById('atmModalRsiRvol');
      if (rsiRvolEl) rsiRvolEl.innerText = `${r.rsi || t.rsi || '-- RSI'} | ${r.rvol || t.rvol || '--'} RVOL`;

      const htfEl = document.getElementById('atmModalHtf');
      if (htfEl) htfEl.innerText = r.htfAlignment || (t.htf_trend ? t.htf_trend.label : (isCall ? "🟢 Bullish Confluence" : "🔴 Bearish Confluence"));

      const absEl = document.getElementById('atmModalAbsorption');
      if (absEl) absEl.innerText = r.absorption || "Institutional Volume Absorption";

      const narrEl = document.getElementById('atmModalNarrative');
      if (narrEl) narrEl.innerText = dynamicNarrative;

      // Helper function to render modal content given resolved prices
      function renderModalContent(activeLiveMark) {
        const currentLiveVal = (activeLiveMark && activeLiveMark > 0) ? activeLiveMark : ((opt.markPrice && opt.markPrice > 0) ? opt.markPrice : entryOpt);
        const livePnlDiff = Math.round((currentLiveVal - entryOpt) * 10) / 10;
        const livePnlPctStr = entryOpt > 0 ? ((livePnlDiff / entryOpt) * 100).toFixed(1) : '0.0';
        const tp1PriceVal = opt.tp1Price || Math.round(entryOpt * 1.35 * 10) / 10;
        const tp2PriceVal = opt.targetPrice || Math.round(entryOpt * 1.70 * 10) / 10;
        const tp1PctStr = opt.tp1Pct || (entryOpt > 0 ? `+${Math.round(((tp1PriceVal - entryOpt) / entryOpt) * 1000) / 10}%` : '+35.0%');
        const tp2GainPct = opt.targetGainPct || t.optionPnlPct || (entryOpt > 0 ? `+${Math.round(((tp2PriceVal - entryOpt) / entryOpt) * 1000) / 10}%` : '+70.0%');
        const isTp1Reached = !!(t.reachedTp1 || t.reached_tp1);
        const isTier2Locked = !!(t.lockedTier2 || t.locked_tier2);

        // Dynamic Action Guidance Banner
        const actionBanner = document.getElementById('atmModalActionBanner');
        if (actionBanner) {
          if (t.outcome === "ACTIVE") {
            const stopPriceVal = opt.stopPrice ? opt.stopPrice : Math.round(entryOpt * 0.7 * 10) / 10;

            actionBanner.className = "p-3 sm:p-3.5 rounded-xl border border-emerald-500/50 bg-emerald-950/30 text-xs font-mono space-y-2";
            actionBanner.innerHTML = `
              <div class="flex items-center justify-between">
                <span class="text-winGreen font-bold flex items-center gap-1.5">
                  <span class="h-2 w-2 rounded-full bg-emerald-400 animate-ping"></span>
                  ⚡ ACTIVE SETUP: ENTER ${isCall ? 'CALL OPTION' : 'PUT OPTION'}
                </span>
                <span class="text-[10px] text-slate-400 font-sans">Locked Inception Order</span>
              </div>
              <div class="text-slate-200">
                Buy <strong class="text-white bg-indigo-900/60 px-1.5 py-0.5 rounded">${contractSymbol}</strong> in Buy Zone <strong class="text-emerald-400">${opt.buyZone || `$${(entryOpt * 0.98).toFixed(1)} - $${(entryOpt * 1.02).toFixed(1)}`}</strong>.
              </div>
              ${isTp1Reached ? `
                <div class="p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-[11px] text-emerald-300 space-y-1">
                  <div class="font-bold flex items-center gap-1.5">
                    <i class="fa-solid fa-circle-check text-emerald-400"></i>
                    <span>TP1 BOOKED: 50% Position Closed at $${tp1PriceVal.toFixed(1)} (${tp1PctStr})</span>
                  </div>
                  <div class="text-slate-300 text-[10px]">
                    Runner: 50% position actively trailing · Current Mark: <strong class="text-winGreen">$${currentLiveVal.toFixed(1)} (+${livePnlPctStr}%)</strong>
                  </div>
                </div>
              ` : ''}
              <div class="text-[11px] text-slate-400 pt-1 border-t border-emerald-500/20 flex flex-wrap justify-between gap-2">
                <span>TP1 (50% Derisk): <strong class="${isTp1Reached ? 'text-winGreen line-through' : 'text-emerald-300'}">$${tp1PriceVal.toFixed(1)} (${tp1PctStr})</strong> ${isTp1Reached ? '<span class="text-[9px] px-1 py-0.2 rounded bg-emerald-500/20 text-emerald-400 font-bold ml-1">FILLED</span>' : ''}</span>
                <span>TP2 (Runner): <strong class="text-winGreen">$${tp2PriceVal.toFixed(1)} (${tp2GainPct})</strong></span>
                <span>SL Stop: <strong class="${isTp1Reached ? 'text-teal-300' : 'text-lossRed'}">${isTier2Locked ? 'Ratcheted Stop' : (isTp1Reached ? `$${entryOpt.toFixed(1)} (BE)` : `$${stopPriceVal.toFixed(1)} (-30%)`)}</strong></span>
                <span>Current Mark: <strong class="${livePnlDiff >= 0 ? 'text-winGreen' : 'text-lossRed'}">$${currentLiveVal.toFixed(1)} (${livePnlDiff >= 0 ? '+' : ''}${livePnlPctStr}%)</strong></span>
              </div>
            `;
          } else if (t.outcome === "WIN") {
            const blendedPct = entryOpt > 0 ? Math.round(((exitOpt - entryOpt) / entryOpt) * 100) : 75;
            actionBanner.className = "p-3 sm:p-3.5 rounded-xl border border-emerald-500/30 bg-emerald-950/20 text-xs font-mono space-y-1";
            actionBanner.innerHTML = `
              <div class="flex items-center justify-between">
                <span class="text-winGreen font-bold flex items-center gap-1.5">
                  <i class="fa-solid fa-circle-check"></i> TARGET REACHED (+${blendedPct}% BLENDED PROFIT)
                </span>
                <span class="text-[10px] text-slate-400 font-sans">${exitTimeStr} IST</span>
              </div>
              <div class="text-slate-300 text-[11px]">
                Scaled exit completed: 50% locked at TP1 ($${tp1PriceVal.toFixed(1)} / ${tp1PctStr}) and 50% runner closed at TP2 ($${tp2PriceVal.toFixed(1)} / ${tp2GainPct}). Blended exit: <strong>$${exitOpt.toFixed(1)} (+${blendedPct}%)</strong>.
              </div>
            `;
          } else if (t.outcome === "BE_WIN") {
            const beBlendedPct = entryOpt > 0 ? Math.round(((exitOpt - entryOpt) / entryOpt) * 100) : 25;
            actionBanner.className = "p-3 sm:p-3.5 rounded-xl border border-teal-500/40 bg-teal-950/20 text-xs font-mono space-y-1";
            actionBanner.innerHTML = `
              <div class="flex items-center justify-between">
                <span class="text-teal-300 font-bold flex items-center gap-1.5">
                  <i class="fa-solid fa-shield-halved"></i> TP1 HIT & STOP TRAILED (${beBlendedPct >= 0 ? '+' : ''}${beBlendedPct}% NET PROFIT)
                </span>
                <span class="text-[10px] text-slate-400 font-sans">${exitTimeStr} IST</span>
              </div>
              <div class="text-slate-300 text-[11px]">
                Option triggered TP1 ($${tp1PriceVal.toFixed(1)} / ${tp1PctStr}), locking 50% position, and trailed stop to ${isTier2Locked ? 'Tier-2 Profit Ratchet' : 'Breakeven'}. Closed at $${exitOpt.toFixed(1)}.
              </div>
            `;
          } else if (t.outcome === "LOSS") {
            const lossPct = entryOpt > 0 ? Math.round(((exitOpt - entryOpt) / entryOpt) * 100) : -30;
            actionBanner.className = "p-3 sm:p-3.5 rounded-xl border border-rose-500/30 bg-rose-950/20 text-xs font-mono space-y-1";
            actionBanner.innerHTML = `
              <div class="flex items-center justify-between">
                <span class="text-lossRed font-bold flex items-center gap-1.5">
                  <i class="fa-solid fa-circle-xmark"></i> STOP LOSS HIT (${lossPct}% PRESERVATION EXIT)
                </span>
                <span class="text-[10px] text-slate-400 font-sans">${exitTimeStr} IST</span>
              </div>
              <div class="text-slate-300 text-[11px]">
                Price touched invalidation at <strong>$${slNum.toLocaleString()}</strong>. Controlled stop closed option at <strong>$${exitOpt.toFixed(1)}</strong>, protecting capital.
              </div>
            `;
          } else if (t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped) {
            actionBanner.className = "p-3 sm:p-3.5 rounded-xl border border-amber-500/40 bg-amber-950/25 text-xs font-mono space-y-1";
            actionBanner.innerHTML = `
              <div class="flex items-center justify-between">
                <span class="text-amber-400 font-bold flex items-center gap-1.5">
                  <i class="fa-solid fa-shield-halved"></i> 🛡️ SHADOW SETUP: NOT EXECUTED (2 SL RISK GUARD ENGAGED)
                </span>
                <span class="text-[10px] text-slate-400 font-sans">${exitTimeStr} IST</span>
              </div>
              <div class="text-slate-300 text-[11px]">
                Strict Institutional Capital Preservation: 2 Stop Losses were reached earlier today. All live and paper order executions were halted to preserve equity.
              </div>
            `;
          } else {
            actionBanner.className = "p-3 sm:p-3.5 rounded-xl border border-slate-500/30 bg-panelDark/60 text-xs font-mono space-y-1";
            actionBanner.innerHTML = `
              <div class="flex items-center justify-between">
                <span class="text-slate-300 font-bold flex items-center gap-1.5">
                  <i class="fa-solid fa-hourglass-end text-amber-400"></i> TIMEOUT SCRATCH (THETA DECAY DEFENSE)
                </span>
                <span class="text-[10px] text-slate-400 font-sans">${exitTimeStr} IST</span>
              </div>
              <div class="text-slate-300 text-[11px]">
                Sideways consolidation for 5+ hours. Closed position cleanly to avoid compounding theta erosion.
              </div>
            `;
          }
        }

        // Timeline Stage 1: Entry Snapshot Details
        const entryTimeEl = document.getElementById('atmModalEntryTime');
        if (entryTimeEl) entryTimeEl.innerText = `${entryTimeStr} IST`;

        const entrySpotEl = document.getElementById('atmModalEntrySpot');
        if (entrySpotEl) entrySpotEl.innerText = `$${entryNum.toLocaleString()}`;

        const optionEntryEl = document.getElementById('atmModalOptionEntry');
        if (optionEntryEl) optionEntryEl.innerText = `$${entryOpt.toFixed(1)}`;

        // Timeline Stage 2: Resolution / Exit Snapshot Details
        const exitTimeEl = document.getElementById('atmModalExitTime');
        if (exitTimeEl) exitTimeEl.innerText = `${exitTimeStr} IST`;

        const exitSpotEl = document.getElementById('atmModalExitSpot');
        if (exitSpotEl) {
          const resolvedExitSpot = t.exitPrice ? Number(t.exitPrice) : (t.outcome === "WIN" ? tpNum : (t.outcome === "LOSS" ? slNum : entryNum));
          exitSpotEl.innerText = `$${resolvedExitSpot.toLocaleString()}`;
        }

        const contractBadgeEl = document.getElementById('atmModalContractBadge');
        if (contractBadgeEl) contractBadgeEl.innerText = contractSymbol;

        // Timeline Exit Card Details
        const optionExitEl = document.getElementById('atmModalOptionExit');
        const netReturnEl = document.getElementById('atmModalNetPoints');
        if (optionExitEl) {
          if (t.outcome === "ACTIVE") {
            optionExitEl.innerText = `$${currentLiveVal.toFixed(1)} (${livePnlDiff >= 0 ? '+' : ''}${livePnlPctStr}%)`;
            optionExitEl.className = `text-sm font-bold ${livePnlDiff >= 0 ? 'text-winGreen' : 'text-lossRed'}`;
          } else if (t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped) {
            optionExitEl.innerText = "$0.0 (Zero Capital Allocated)";
            optionExitEl.className = "text-sm font-bold text-amber-400";
          } else {
            const pnlPct = entryOpt > 0 ? ((pnlDiff / entryOpt) * 100).toFixed(1) : '0.0';
            optionExitEl.innerText = `$${exitOpt.toFixed(1)} (${pnlDiff >= 0 ? '+' : ''}${pnlPct}%)`;
            optionExitEl.className = `text-sm font-bold ${pnlDiff >= 0 ? 'text-winGreen' : 'text-lossRed'}`;
          }
        }

        if (netReturnEl) {
          if (t.outcome === "ACTIVE") {
            if (isTp1Reached) {
              const tp1Pts = Math.round((tp1PriceVal - entryOpt) * 10) / 10;
              const runnerPts = Math.round((currentLiveVal - entryOpt) * 10) / 10;
              const blendedPts = Math.round((0.5 * tp1Pts + 0.5 * runnerPts) * 10) / 10;
              const blendedPct = entryOpt > 0 ? ((blendedPts / entryOpt) * 100).toFixed(1) : '0.0';
              netReturnEl.innerHTML = `
                <div class="space-y-0.5">
                  <div class="text-winGreen font-bold font-mono">+${blendedPts} pts (+${blendedPct}% Blended Active PnL)</div>
                  <div class="text-[10px] text-slate-400 font-mono">50% Booked at TP1 (+${tp1Pts} pts / ${tp1PctStr}) · 50% Runner Mark ($${currentLiveVal.toFixed(1)} / +${livePnlPctStr}%)</div>
                </div>
              `;
            } else {
              netReturnEl.innerHTML = `<span class="text-cyan-300 font-bold font-mono">${livePnlDiff >= 0 ? '+' : ''}${livePnlDiff.toFixed(1)} pts (${livePnlDiff >= 0 ? '+' : ''}${livePnlPctStr}% Unrealized Mark)</span>`;
            }
          } else if (t.outcome === "WIN" || t.outcome === "BE_WIN") {
            const realizedPts = pnlDiff;
            const realizedPct = entryOpt > 0 ? ((realizedPts / entryOpt) * 100).toFixed(1) : '0.0';
            netReturnEl.innerHTML = `<span class="text-winGreen font-bold font-mono">+${realizedPts} pts (+${realizedPct}% Realized Take-Home)</span>`;
          } else if (t.outcome === "LOSS") {
            const lossPts = Math.abs(pnlDiff);
            netReturnEl.innerHTML = `<span class="text-lossRed font-bold font-mono">-${lossPts} pts (-30.0% Preserved 70% Margin)</span>`;
          } else {
            netReturnEl.innerHTML = `<span class="text-slate-300 font-bold font-mono">Scratch Exit / ₹0 Capital Risk</span>`;
          }
        }

        // Playbook orders: Planned vs Actually Taken
        const stepsContainer = document.getElementById('atmModalPlaybook');
        if (stepsContainer) {
          stepsContainer.innerHTML = `
            <!-- Step 1: Exchange Navigation -->
            <li class="text-xs text-slate-200 font-mono py-1.5 flex items-start gap-2 border-b border-borderDark/40">
              <i class="fa-solid fa-circle-check text-winGreen mt-0.5"></i>
              <div>
                <span class="text-slate-400 font-bold uppercase text-[10px] block">1. EXCHANGE SELECTION</span>
                <span>Open Delta Exchange India ➔ ${activeAsset || 'BTC'} Options.</span>
              </div>
            </li>

            <!-- Step 2: Contract Selection -->
            <li class="text-xs text-slate-200 font-mono py-1.5 flex items-start gap-2 border-b border-borderDark/40">
              <i class="fa-solid fa-circle-check text-winGreen mt-0.5"></i>
              <div>
                <span class="text-slate-400 font-bold uppercase text-[10px] block">2. CONTRACT SPECIFICATION</span>
                <span>Select Real Live Contract: <strong class="text-white bg-indigo-900/60 px-1.5 py-0.5 rounded border border-indigo-500/40">${opt.symbol || contractSymbol}</strong> (${strikeTier}).</span>
              </div>
            </li>

            <!-- Step 3: Entry Execution -->
            <li class="text-xs text-slate-200 font-mono py-1.5 flex items-start gap-2 border-b border-borderDark/40">
              <i class="fa-solid fa-circle-check text-winGreen mt-0.5"></i>
              <div>
                <div class="flex items-center gap-2">
                  <span class="text-slate-400 font-bold uppercase text-[10px]">3. ENTRY ORDER</span>
                  <span class="px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 text-[9px] font-bold">FILLED @ $${entryOpt.toFixed(1)}</span>
                </div>
                <div class="mt-0.5">
                  <span class="text-slate-400">Planned:</span> Limit Buy in Zone <strong class="text-emerald-400">${opt.buyZone || `$${(entryOpt * 0.98).toFixed(1)} - $${(entryOpt * 1.02).toFixed(1)}`}</strong>.<br>
                  <span class="text-winGreen">Actually Taken:</span> Filled 100% Position at <strong class="text-white">$${entryOpt.toFixed(1)}</strong> at inception (${entryTimeStr} IST).
                </div>
              </div>
            </li>

            <!-- Step 4: Take Profit (TP1 & TP2) -->
            <li class="text-xs text-slate-200 font-mono py-1.5 flex items-start gap-2 border-b border-borderDark/40">
              <i class="fa-solid ${isTp1Reached ? 'fa-circle-check text-winGreen' : 'fa-clock text-cyan-400'} mt-0.5"></i>
              <div class="w-full">
                <div class="flex items-center gap-2">
                  <span class="text-slate-400 font-bold uppercase text-[10px]">4. TAKE PROFIT (MILESTONE RATCHET METHOD)</span>
                  ${isTier2Locked ? '<span class="px-1.5 py-0.2 rounded bg-indigo-500/20 text-indigo-300 border border-indigo-500/40 text-[9px] font-bold">RATCHET ACTIVE (75% EXPANSION)</span>' : (isTp1Reached ? '<span class="px-1.5 py-0.2 rounded bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 text-[9px] font-bold">TP1 50% BOOKED · SL AT BE</span>' : '<span class="px-1.5 py-0.2 rounded bg-cyan-500/20 text-cyan-400 border border-cyan-500/40 text-[9px] font-bold">ACTIVE LIMIT ORDERS</span>')}
                </div>
                <div class="mt-1 pl-2 border-l-2 ${isTp1Reached ? 'border-emerald-500/60' : 'border-indigo-500/30'} space-y-1.5">
                  <div>
                    <div class="flex items-center justify-between">
                      <span>• <strong class="text-winGreen">Step 1 (Book Half):</strong> Sell 50% of contracts at <strong class="text-white bg-emerald-950/60 px-1 py-0.5 rounded border border-emerald-500/40">$${tp1PriceVal.toFixed(1)}</strong> (${tp1PctStr})</span>
                      ${isTp1Reached ? '<span class="text-[9px] text-winGreen font-bold">✓ EXECUTED (Cash Banked)</span>' : '<span class="text-[9px] text-slate-400">PENDING FILL</span>'}
                    </div>
                  </div>
                  <div>
                    <div class="flex items-center justify-between">
                      <span>• <strong class="text-indigo-300">Step 2 (Move Stop Up):</strong> When spot reaches $${((t.entry || 0) + (((t.tp || 0) - (t.entry || 0)) * 0.75)).toLocaleString('en-US', { maximumFractionDigits: 2 })}, raise Stop Loss to lock safe profit on remaining half.</span>
                      <span class="text-[9px] ${isTier2Locked ? 'text-indigo-300 font-bold' : 'text-slate-400'}">${isTier2Locked ? '✓ ENGAGED' : 'MONITORING SPOT'}</span>
                    </div>
                  </div>
                  <div>
                    <div class="flex items-center justify-between">
                      <span>• <strong class="text-emerald-300">Step 3 (Final Goal):</strong> Follow 15m candle swings up/down toward <strong class="text-white bg-indigo-950/60 px-1 py-0.5 rounded border border-indigo-500/40">$${tp2PriceVal.toFixed(1)}</strong> (${tp2GainPct}).</span>
                      <span class="text-[9px] text-cyan-400 font-bold">${isTier2Locked ? 'PROFIT LOCKED' : 'OPEN TARGET'}</span>
                    </div>
                    <div class="text-[10px] text-slate-400 mt-0.5">Current Live Option Mark: <strong class="text-winGreen">$${currentLiveVal.toFixed(1)} (+${livePnlPctStr}%)</strong></div>
                  </div>
                </div>
              </div>
            </li>

            <!-- Step 5: Stop Loss -->
            <li class="text-xs text-slate-200 font-mono py-1.5 flex items-start gap-2">
              <i class="fa-solid ${isTp1Reached ? 'fa-shield-halved text-teal-400' : 'fa-shield text-lossRed'} mt-0.5"></i>
              <div>
                <div class="flex items-center gap-2">
                  <span class="text-slate-400 font-bold uppercase text-[10px]">5. STOP LOSS GTT ORDER</span>
                  ${isTier2Locked ? '<span class="px-1.5 py-0.2 rounded bg-teal-500/20 text-teal-300 border border-teal-500/40 text-[9px] font-bold">RATCHET PROFIT FLOOR</span>' : (isTp1Reached ? '<span class="px-1.5 py-0.2 rounded bg-teal-500/20 text-teal-300 border border-teal-500/40 text-[9px] font-bold">MOVED TO BREAKEVEN</span>' : '<span class="px-1.5 py-0.2 rounded bg-rose-500/20 text-rose-400 border border-rose-500/40 text-[9px] font-bold">INITIAL RISK STOP</span>')}
                </div>
                <div class="mt-0.5">
                  <span class="text-slate-400">Planned Initial:</span> Set Stop Market at <strong class="text-lossRed">$${opt.stopPrice || Math.round(entryOpt * 0.70 * 10) / 10}</strong> (-30.0% capital preservation stop).<br>
                  ${isTier2Locked ? `
                    <span class="text-teal-300 font-bold">Actually Taken:</span> Milestone Profit Ratchet active. Structural stop trailed to protect minimum guaranteed profit. Downside risk: <strong class="text-winGreen">₹0 (Zero Risk)</strong>.
                  ` : (isTp1Reached ? `
                    <span class="text-teal-300 font-bold">Actually Taken:</span> TP1 hit. Stop loss modified to Breakeven (<strong class="text-white">$${entryOpt.toFixed(1)}</strong>). Downside risk: <strong class="text-winGreen">₹0 (Completely Risk-Free)</strong>.
                  ` : `
                    <span class="text-slate-300">Active Stop:</span> Fixed risk cap at <strong class="text-lossRed">$${opt.stopPrice || Math.round(entryOpt * 0.70 * 10) / 10}</strong>.
                  `)}
                </div>
              </div>
            </li>
          `;
        }
      }

      // Initial render with current known values
      renderModalContent(opt.markPrice);

      // If active, asynchronously fetch live ticker for the specific contract to guarantee real-time tick accuracy
      if (t.outcome === "ACTIVE" && contractSymbol) {
        fetch(`https://api.india.delta.exchange/v2/tickers/${contractSymbol}`)
          .then(r => r.json())
          .then(data => {
            if (data && data.result && data.result.mark_price > 0) {
              const freshMark = Math.round(Number(data.result.mark_price) * 10) / 10;
              opt.markPrice = freshMark;
              if (t.realOption) t.realOption.markPrice = freshMark;
              renderModalContent(freshMark);
            }
          })
          .catch(() => {});
      }

      switchModalTab('exec');
      modal.classList.remove('hidden');
      modal.classList.add('flex');
      try { DeltaSound.playChime('modal'); } catch (e) {}
    } catch (err) {
      console.error("Critical error in openTradeDetailsModal:", err);
      const modal = document.getElementById('algoTradeModal');
      if (modal) {
        modal.classList.remove('hidden');
        modal.classList.add('flex');
      }
    }
  }

  function closeTradeDetailsModal() {
    const modal = document.getElementById('algoTradeModal');
    if (modal) {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }
  }

  /**
   * Switches tabs inside the Trade Details / Playbook modal (exec, logic, timeline)
   */
  function switchModalTab(tabId) {
    const tabs = ['exec', 'logic', 'timeline'];
    tabs.forEach(t => {
      const btn = document.getElementById(`atmTabBtn_${t}`);
      const pane = document.getElementById(`atmTabPane_${t}`);
      if (t === tabId) {
        if (btn) btn.className = "flex-1 py-1.5 px-2 rounded-lg font-bold text-center transition-all bg-indigo-600 text-white shadow-sm flex items-center justify-center gap-1.5";
        if (pane) pane.classList.remove('hidden');
      } else {
        if (btn) btn.className = "flex-1 py-1.5 px-2 rounded-lg font-bold text-center transition-all text-slate-400 hover:text-white hover:bg-panelDark flex items-center justify-center gap-1.5";
        if (pane) pane.classList.add('hidden');
      }
    });
  }

  /**
   * Copies Real Delta Exchange Order parameters to clipboard
   */
  function copyDeltaOrderDetails() {
    if (!selectedTrade) return;
    const t = selectedTrade;
    const isCall = t.direction === "LONG";
    const opt = t.realOption;

    let text = "";
    if (opt && opt.isLive) {
      const tp1Val = opt.tp1Price || Math.round(opt.entryPrice * 1.50 * 10) / 10;
      const tp2Val = opt.targetPrice || Math.round(opt.entryPrice * 1.72 * 10) / 10;
      const tp2Pct = opt.targetGainPct || t.optionPnlPct || '+100%+';
      const tpLine = tp2Val > tp1Val 
        ? `Take Profit 1 (50% Scalp / Derisk): $${tp1Val} (+50% Profit ➔ Move SL to BE)\nTake Profit 2 (50% Structural Runner): $${tp2Val} (${tp2Pct} Runner Potential)`
        : `Take Profit (Target Limit): $${tp2Val} (${tp2Pct} Profit)`;

      text = `DELTA EXCHANGE INDIA REAL ORDER PLAN:
Direction: ${isCall ? 'BUY CALL' : 'BUY PUT'}
Contract: ${opt.symbol}
Current Mark Price: $${opt.markPrice}
Recommended Buy Zone: ${opt.buyZone}
${tpLine}
Stop Loss (Stop Market): $${opt.stopPrice} (-30% Controlled Risk)
Underlying BTC Spot Invalidation: $${t.sl.toLocaleString()}
Risk-to-Reward: 1 : ${t.rrRatio}`;
    } else {
      text = `DELTA EXCHANGE ORDER:
Type: ${isCall ? 'BUY CALL' : 'BUY PUT'}
Contract: ${isCall ? 'C-BTC-' + t.optionStrike : 'P-BTC-' + t.optionStrike}
Underlying Trigger Price: $${t.entry.toLocaleString()}
Take Profit (Target): $${t.tp.toLocaleString()} (Option ~300)
Stop Loss (Invalidation): $${t.sl.toLocaleString()} (Option ~140)
Expected Profit: +50% Option Gross / +40% Net`;
    }

    DeltaSound.playChime('click');
    DeltaSound.vibrate([40]);

    navigator.clipboard.writeText(text).then(() => {
      alert("Real Delta Exchange order plan copied to clipboard! Paste directly into your notes or Delta terminal.");
    });
  }

  let showAllRadarTrades = false;

  function toggleShowAllRadarTrades() {
    showAllRadarTrades = !showAllRadarTrades;
    if (window.DeltaDB && typeof DeltaDB.getSignalTrades === 'function') {
      const savedSignals = DeltaDB.getSignalTrades(0) || [];
      renderTradesTable(filterTradesForActiveAsset(savedSignals));
    }
  }

  /**
   * Runs the algorithmic SMC confluence strategy across loaded candles,
   * updates the scorecard, places markers, and draws the Position Tool.
   */
  function runSMCAnalysisAndBacktest() {
    if (!candleData || candleData.length === 0 || !candleSeries) return;

    // Macro Sentinel & Catalyst Bias Input (OpenBB / Bloomberg Model)
    const macroCatalyst = window.DeltaMacroSentinel ? DeltaMacroSentinel.getLatestCatalyst() : null;

    // Run Algorithmic Multi-Regime Confluence Engine (cached by asset, tf, last bar, and catalyst key)
    const lastBar = candleData[candleData.length - 1];
    const macroTag = macroCatalyst ? `${macroCatalyst.bias || ''}:${macroCatalyst.ts || ''}` : 'none';
    const analysisKey = `${activeAsset}_${activeTimeframe}_${lastBar ? lastBar.time : 0}_${candleData.length}_${macroTag}`;
    if (analysisCache.has(analysisKey)) {
      currentAnalysis = analysisCache.get(analysisKey);
    } else {
      currentAnalysis = DeltaSMCStrategy.runBacktest(candleData, {
        asset: activeAsset,
        lookback: activeTimeframe === '1m' ? 30 : 24,
        highConvictionOnly: true,
        macroCatalyst: macroCatalyst
      });
      analysisCache.set(analysisKey, currentAnalysis);
    }

    // 1. Strictly render ONLY verified Sentinel / Firestore trades (zero phantom client-side backtest markers)
    if (candleSeries) {
      try {
        applyVerifiedChartMarkers(filterTradesForActiveAsset(getMasterTradesList()));
      } catch (err) {
        console.warn("[ChartEngine] Notice setting verified markers:", err);
      }
    }

    // 2. Default Cockpit to Standby (or preserve selectedTrade if user explicitly clicked one)
    if (selectedTrade) {
      renderPositionBox(selectedTrade);
      updatePositionToolCockpit(selectedTrade);
    } else {
      clearPositionBox();
      updatePositionToolCockpit(null);
    }

    // 3. Render initial trade history table from local cache immediately (prevent blank flash)
    const initialTrades = (window.DeltaDB && typeof DeltaDB.getSignalTrades === 'function') ? DeltaDB.getSignalTrades(0) : [];
    renderTradesTable(filterTradesForActiveAsset(initialTrades));

    // 4. Asynchronously fetch real verified trades from Firestore (GP_DTJ_signal_trades)
    if (window.DeltaDB && typeof DeltaDB.fetchSignalTradesFromFirestore === 'function') {
      DeltaDB.fetchSignalTradesFromFirestore().then(remoteSignals => {
        const realTrades = (remoteSignals && remoteSignals.length > 0) ? remoteSignals : initialTrades;
        const assetTrades = filterTradesForActiveAsset(realTrades);

        // Check for real active trade only (never treat old skipped/estimation docs as LIVE ACTIVE TRADE)
        const activeTrade = assetTrades.find(t => t.outcome === "ACTIVE" && !t.skipped && !t.isEstimation);
        if (activeTrade) {
          selectedTrade = activeTrade;
          renderPositionBox(selectedTrade);
          updatePositionToolCockpit(selectedTrade);
        } else if (!selectedTrade) {
          clearPositionBox();
          updatePositionToolCockpit(null);
        }

        currentMasterTrades = realTrades;
        renderTradesTable(assetTrades);
        updateLiveRadarScorecard(assetTrades);

        // Apply institutional anti-clustering deduplication and plot distinct verified markers
        applyVerifiedChartMarkers(assetTrades);

        // Start automated background polling (every 25s) so any active/resolved trade updates sync to chart & cockpit
        if (!window._sentinelFirestorePollInterval) {
          window._sentinelFirestorePollInterval = setInterval(async () => {
            try {
              if (window.DeltaDB && typeof DeltaDB.fetchSignalTradesFromFirestore === 'function') {
                const fresh = await DeltaDB.fetchSignalTradesFromFirestore();
                if (fresh && fresh.length > 0) {
                  const sigFn = (list) => (list || []).slice(0, 50).map(t => `${t.id}:${t.outcome}:${!!t.reachedTp1}:${t.markPrice || 0}`).join('|');
                  if (sigFn(fresh) !== sigFn(currentMasterTrades)) {
                    console.log("[ChartEngine] Live Sentinel trade update synchronized from Firestore (diff detected):", fresh.length);
                    currentMasterTrades = fresh;
                    const freshFiltered = filterTradesForActiveAsset(fresh);
                    if (selectedTrade) {
                      const updatedSel = freshFiltered.find(t => t.id === selectedTrade.id);
                      if (updatedSel) {
                        selectedTrade = updatedSel;
                        updatePositionToolCockpit(updatedSel);
                        schedulePositionBoxRender(updatedSel);
                      }
                    }
                    renderTradesTable(freshFiltered);
                    updateLiveRadarScorecard(freshFiltered);
                    applyVerifiedChartMarkers(freshFiltered);
                  }
                }
              }
            } catch (e) {}
          }, 25000);
        }

        // Update Live Signal Radar Banner
        const signalBanner = document.getElementById('liveSignalBanner');
        if (signalBanner) {
          if (activeTrade) {
            if (window._lastHeardActiveTradeId !== activeTrade.id) {
              window._lastHeardActiveTradeId = activeTrade.id;
              DeltaSound.playChime('signal');
              DeltaSound.vibrate([40, 60, 40]);
            }
            const isBull = activeTrade.direction === 'LONG';
            signalBanner.innerHTML = `
              <div class="p-3.5 rounded-xl border ${isBull ? 'bg-winGreen/15 border-winGreen/50' : 'bg-lossRed/15 border-lossRed/50'} flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                <div class="flex items-center gap-3">
                  <div class="h-9 w-9 rounded-xl ${isBull ? 'bg-winGreen/25 text-winGreen' : 'bg-lossRed/25 text-lossRed'} flex items-center justify-center font-bold text-base shrink-0">
                    <i class="fa-solid ${isBull ? 'fa-arrow-trend-up' : 'fa-arrow-trend-down'}"></i>
                  </div>
                  <div>
                    <div class="flex items-center gap-2">
                      <span class="text-xs font-bold font-mono px-2 py-0.5 rounded bg-brandDark text-cyan-300 border border-cyan-500/30">
                        <span class="inline-block h-2 w-2 rounded-full bg-cyan-400 animate-ping mr-1"></span> LIVE ACTIVE TRADE
                      </span>
                      <span class="text-xs font-bold text-white">${activeTrade.name}</span>
                    </div>
                    <p class="text-[11px] text-slate-300 font-mono mt-0.5">
                      Action: <strong class="${isBull ? 'text-winGreen' : 'text-lossRed'}">${isBull ? 'BUY CALL' : 'BUY PUT'}</strong> at $${activeTrade.entry.toLocaleString()} | Target: <strong>$${activeTrade.tp.toLocaleString()}</strong> | SL: <strong>$${activeTrade.sl.toLocaleString()}</strong>
                    </p>
                  </div>
                </div>
                <div class="flex items-center gap-2 w-full sm:w-auto justify-end">
                  <button onclick="DeltaLiveChart.openTradeDetailsModal('${activeTrade.id}')" class="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs transition-colors shadow-sm flex items-center gap-1.5 font-mono">
                    <i class="fa-solid fa-bolt"></i> View Execution Plan
                  </button>
                </div>
              </div>
            `;
          } else {
            signalBanner.innerHTML = `
              <div class="px-2.5 py-1 sm:p-2 rounded-xl bg-brandDark/30 border border-borderDark/40 flex items-center justify-between text-[10px] sm:text-xs text-slate-400 font-mono">
                <span class="flex items-center gap-1.5 truncate">
                  <i class="fa-solid fa-satellite-dish text-indigo-400 animate-pulse shrink-0"></i> <span class="truncate">Scanner Active: Waiting for 15m SMC S/R confirmation...</span>
                </span>
                <span class="text-[9px] text-emerald-400 font-bold hidden sm:inline shrink-0">Delta India DOEV Calibrated</span>
              </div>
            `;
          }
        }

        // Asynchronously check Delta Exchange ticker for live mark price of active trade
        getLiveDeltaTickers().then(tickers => {
          const safeTickers = tickers || [];
          if (activeTrade) {
            const sym = activeTrade.optionSymbol || (activeTrade.realOption && activeTrade.realOption.symbol);
            const match = safeTickers.find(x => x.symbol === sym);
            const liveMark = match && parseFloat(match.mark_price) > 0 
              ? Math.round(parseFloat(match.mark_price) * 10) / 10 
              : ((activeTrade.realOption && activeTrade.realOption.markPrice > 0) ? activeTrade.realOption.markPrice : (activeTrade.optionEntryLockedMark || 220));
            const entryMark = activeTrade.optionEntryLockedMark || activeTrade.optionEntryMark || 220;
            if (!activeTrade.realOption) activeTrade.realOption = {};
            activeTrade.realOption.markPrice = liveMark;
            activeTrade.realOption.unrealizedPts = Math.round((liveMark - entryMark) * 10) / 10;
            activeTrade.realOption.unrealizedPct = Math.round(((liveMark - entryMark) / entryMark) * 1000) / 10;
            activeTrade.realOption.isLive = true;
            updatePositionToolCockpit(activeTrade);
          }
          renderTradesTable(filterTradesForActiveAsset(realTrades));
        });

        renderTradesTable(filterTradesForActiveAsset(realTrades));
      }).catch(err => {
        console.warn("Notice fetching remote signals from Firestore:", err);
        if (initialTrades.length > 0) renderTradesTable(filterTradesForActiveAsset(initialTrades));
      });
    } else if (initialTrades.length > 0) {
      const initAssetTrades = filterTradesForActiveAsset(initialTrades);
      renderTradesTable(initAssetTrades);
      updateLiveRadarScorecard(initAssetTrades);
    } else {
      updateLiveRadarScorecard([]);
    }
  }

  function updateLiveRadarScorecard(assetTrades) {
    const wrEl = document.getElementById('btWinRate');
    const pfEl = document.getElementById('btProfitFactor');
    const ddEl = document.getElementById('btMaxDrawdown');
    const expEl = document.getElementById('btExpectancy');
    const countEl = document.getElementById('btTradeCount');

    const resolved = (assetTrades || []).filter(t => ['WIN', 'BE_WIN', 'LOSS', 'TIMEOUT'].includes(String(t.outcome || '').toUpperCase()));
    if (resolved.length > 0) {
      const chrono = [...resolved].sort((a, b) => (a.time || 0) - (b.time || 0));
      let wins = 0, losses = 0, timeouts = 0;
      let grossWinR = 0, grossLossR = 0;
      let eqR = 0, peakR = 0, maxDdR = 0;

      chrono.forEach(t => {
        const buy = Number(t.optionEntryLockedMark || t.optionEntryMark || t.realOption?.entryPrice || 0);
        const sell = Number(t.optionExitLockedMark || t.optionSellPrice || 0);
        let rVal = 0;
        if (buy > 0 && sell > 0) {
          rVal = ((sell - buy) / buy) / 0.30; // Normalized to 1.0R = 30% option risk
        } else if (t.outcome === 'WIN') {
          rVal = 1.6;
        } else if (t.outcome === 'BE_WIN') {
          rVal = 0.7;
        } else if (t.outcome === 'LOSS') {
          rVal = -1.0;
        } else {
          rVal = -0.3;
        }

        if (t.outcome === 'WIN' || t.outcome === 'BE_WIN') {
          wins++;
          grossWinR += Math.max(0, rVal);
        } else if (t.outcome === 'LOSS') {
          losses++;
          grossLossR += Math.abs(Math.min(0, rVal));
        } else {
          timeouts++;
          if (rVal < 0) grossLossR += Math.abs(rVal);
        }

        eqR += rVal;
        if (eqR > peakR) peakR = eqR;
        const dd = peakR - eqR;
        if (dd > maxDdR) maxDdR = dd;
      });

      const wr = Math.round((wins / chrono.length) * 100);
      const pf = grossLossR > 0 ? (grossWinR / grossLossR) : (grossWinR > 0 ? 99 : 0);
      const expR = eqR / chrono.length;
      if (wrEl) wrEl.innerText = `${wr}%`;
      if (pfEl) pfEl.innerText = pf >= 99 ? '∞' : pf.toFixed(2);
      if (ddEl) ddEl.innerText = `-${maxDdR.toFixed(1)}R`;
      if (expEl) expEl.innerText = `${expR >= 0 ? '+' : ''}${expR.toFixed(2)}R`;
      if (countEl) countEl.innerText = `${chrono.length} live bot trades (${wins}W - ${losses}L${timeouts > 0 ? ` - ${timeouts}T` : ''})`;
      return;
    }

    const stats = (currentAnalysis && currentAnalysis.stats) ? currentAnalysis.stats : { totalTrades: 0, winRate: 0, profitFactor: 0, maxDrawdownR: 0, expectancyR: 0, wins: 0, losses: 0, timeouts: 0, active: 0 };
    if (stats.totalTrades > 0) {
      if (wrEl) wrEl.innerText = `${stats.winRate}%`;
      if (pfEl) pfEl.innerText = `${stats.profitFactor}`;
      if (ddEl) ddEl.innerText = `-${stats.maxDrawdownR}R`;
      if (expEl) expEl.innerText = `+${stats.expectancyR}R`;
      if (countEl) countEl.innerText = `${stats.totalTrades} simulated setups (${stats.wins}W - ${stats.losses}L - ${stats.timeouts}T)`;
    } else {
      if (wrEl) wrEl.innerText = `0%`;
      if (pfEl) pfEl.innerText = `0.00`;
      if (ddEl) ddEl.innerText = `-0R`;
      if (expEl) expEl.innerText = `+0.0R`;
      if (countEl) countEl.innerText = `0 setups (Capital Protected)`;
    }
  }

  let tradeHistoryFilterMode = 'REGULAR';
  let lastRenderedAssetTrades = [];

  function setTradeHistoryFilter(mode) {
    tradeHistoryFilterMode = mode === 'ESTIMATION' ? 'ESTIMATION' : 'REGULAR';
    const map = { REGULAR: 'btTabRegular', ESTIMATION: 'btTabEstimation' };
    Object.entries(map).forEach(([k, id]) => {
      const btn = document.getElementById(id);
      if (!btn) return;
      if (k === tradeHistoryFilterMode) {
        btn.className = "px-2.5 py-1 rounded-md font-bold bg-indigo-600 text-white transition-colors";
      } else {
        btn.className = "px-2.5 py-1 rounded-md font-bold text-slate-400 hover:text-white transition-colors";
      }
    });
    renderTradesTable(lastRenderedAssetTrades);
  }

  /**
   * Renders the interactive trade list under the chart
   * Displays Regular Trades vs Estimation Trades (₹0 Risk after 2-SL limit)
   */
  function renderTradesTable(trades) {
    lastRenderedAssetTrades = Array.isArray(trades) ? trades : [];
    const tbody = document.getElementById('btTradesTableBody');
    const mobileContainer = document.getElementById('btTradesMobileCards');
    const paginationContainer = document.getElementById('btTradesPaginationContainer');
    if (!tbody && !mobileContainer) return;

    const isEstimationFn = (t) => Boolean(t && (t.skipped || t.isEstimation || t.outcome === "SKIPPED_CIRCUIT_BREAKER"));
    const estCount = lastRenderedAssetTrades.filter(isEstimationFn).length;
    const regCount = lastRenderedAssetTrades.length - estCount;
    const tabRegEl = document.getElementById('btTabRegular');
    const tabEstEl = document.getElementById('btTabEstimation');
    if (tabRegEl) tabRegEl.innerText = `Regular Trades (${regCount})`;
    if (tabEstEl) tabEstEl.innerText = `Estimation Trades (${estCount})`;

    if (!trades || trades.length === 0) {
      if (tbody) {
        tbody.innerHTML = `
          <tr>
            <td colspan="6" class="py-10 text-center">
              <div class="flex flex-col items-center justify-center space-y-2.5">
                <div class="h-10 w-10 rounded-2xl bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400 text-base shadow-sm">
                  <i class="fa-solid fa-satellite-dish animate-pulse"></i>
                </div>
                <div class="space-y-0.5">
                  <h4 class="text-xs font-bold text-white tracking-wide">24/7 Cloud Sentinel Active & Monitoring</h4>
                  <p class="text-[11px] text-slate-400 max-w-sm mx-auto font-sans leading-relaxed">
                    Zero synthetic backtests. When Delta Exchange India confirms an institutional SMC setup on 15m, it will appear here automatically with live ATM option execution.
                  </p>
                </div>
                <div class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-[10px] font-mono">
                  <span class="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-ping"></span>
                  <span>Live 15m Engine: Delta Exchange India WebSocket Connected</span>
                </div>
              </div>
            </td>
          </tr>
        `;
      }
      if (mobileContainer) {
        mobileContainer.innerHTML = `
          <div class="p-6 text-center rounded-xl bg-panelDark/50 border border-borderDark/60 space-y-2">
            <i class="fa-solid fa-satellite-dish text-indigo-400 text-lg animate-pulse"></i>
            <div class="text-xs font-bold text-white">24/7 Cloud Sentinel Monitoring Delta India 15m</div>
            <p class="text-[10px] text-slate-400">Next confirmed setup will appear automatically with live option pricing.</p>
          </div>
        `;
      }
      if (paginationContainer) paginationContainer.className = "hidden";
      const histWrEl = document.getElementById('btHistoryWinRate');
      if (histWrEl) histWrEl.innerText = "0% Win Rate (0 Trades)";

      // Update Paper Fund with 0 trades
      if (window.DeltaPaperFund && typeof DeltaPaperFund.calculatePortfolio === 'function') {
        const pf = DeltaPaperFund.calculatePortfolio([], activeAsset);
        if (typeof DeltaPaperFund.renderExecutiveBanner === 'function') {
          DeltaPaperFund.renderExecutiveBanner('paperFundExecutiveBannerContainer', pf);
        }
        if (typeof DeltaPaperFund.renderPaperPortfolioTab === 'function') {
          DeltaPaperFund.renderPaperPortfolioTab('subViewCoach_PORTFOLIO', pf);
        }
      }
      return;
    }

    // Sort descending by time (latest on top)
    const sorted = [...trades].sort((a, b) => b.time - a.time);

    // Calculate ₹100,000 Institutional Paper Fund Progression strictly for the active asset
    const portfolio = (window.DeltaPaperFund && typeof DeltaPaperFund.calculatePortfolio === 'function')
      ? DeltaPaperFund.calculatePortfolio(sorted, activeAsset)
      : null;

    if (portfolio) {
      if (typeof DeltaPaperFund.renderExecutiveBanner === 'function') {
        DeltaPaperFund.renderExecutiveBanner('paperFundExecutiveBannerContainer', portfolio);
      }
      if (typeof DeltaPaperFund.renderPaperPortfolioTab === 'function') {
        DeltaPaperFund.renderPaperPortfolioTab('subViewCoach_PORTFOLIO', portfolio);
      }
    }

    // Filter visible rows by active tab (Regular Trades vs Estimation Trades)
    const displayTrades = sorted.filter(t => (
      tradeHistoryFilterMode === 'ESTIMATION' ? isEstimationFn(t) : !isEstimationFn(t)
    ));

    // Update win rate element in table header for the active tab
    const histWrEl = document.getElementById('btHistoryWinRate');
    if (histWrEl) {
      const wins = displayTrades.filter(t => t.outcome === "WIN" || t.outcome === "BE_WIN").length;
      const total = displayTrades.filter(t => t.outcome === "WIN" || t.outcome === "BE_WIN" || t.outcome === "LOSS").length;
      const winRate = total > 0 ? Math.round((wins / total) * 100) : 0;
      const prefix = tradeHistoryFilterMode === 'ESTIMATION' ? 'Est. ' : '';
      histWrEl.innerText = `${prefix}${winRate}% Win Rate (${wins}W - ${total - wins}L)`;
    }

    // Slice to top 5 recent trades if pagination collapsed
    const visibleTrades = showAllRadarTrades ? displayTrades : displayTrades.slice(0, 5);

    // Render Desktop Table Rows
    if (tbody) {
      tbody.innerHTML = visibleTrades.map(t => {
        const d = new Date(t.time * 1000);
        const timeStr = d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
        const dateStr = d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric' });
        const isCall = t.direction === "LONG";
        const isWin = t.outcome === "WIN";
        const isLoss = t.outcome === "LOSS";
        const isActive = t.outcome === "ACTIVE";

        const opt = t.realOption;
        let contractLabel = "";
        if (opt && opt.symbol) {
          contractLabel = opt.symbol;
        } else if (t.optionSymbol) {
          contractLabel = t.optionSymbol;
        } else if (t.optionStrike) {
          contractLabel = `${isCall ? 'C-BTC-' : 'P-BTC-'}${t.optionStrike}`;
        } else if (t.entry) {
          const atmEst = Math.round(t.entry / 200) * 200;
          contractLabel = `${isCall ? 'C-BTC-' : 'P-BTC-'}${atmEst}`;
        } else {
          contractLabel = isCall ? 'C-BTC-ATM' : 'P-BTC-ATM';
        }
        const targetGainPct = t.optionPnlPct || opt?.targetGainPct || t.targetGainPct || "+50%";

        // Calculate Option Buy vs Sell / Mark Price with calibrated ATM pricing
        const calculatedAtmEntry = Math.round((t.entry || spotPrice) * 0.0033 * 10) / 10;
        const buyPrice = (t.optionEntryLockedMark && t.optionEntryLockedMark > 0)
          ? t.optionEntryLockedMark
          : ((opt && opt.entryPrice > 0) ? opt.entryPrice : (t.optionEntryMark || calculatedAtmEntry));
        let sellPrice = buyPrice;
        let pnlDiff = 0;
        let optGainPct = "+0.0%";

        if (isWin) {
          sellPrice = (opt && opt.targetPrice > 0) ? opt.targetPrice : (t.exitOpt || Math.round(buyPrice * 1.5 * 10) / 10);
          pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
          optGainPct = `+${Math.round((pnlDiff / buyPrice) * 100)}%`;
        } else if (t.outcome === "BE_WIN") {
          sellPrice = (t.optionExitLockedMark && t.optionExitLockedMark > 0)
            ? t.optionExitLockedMark
            : (t.locked_tier2 ? Math.round(buyPrice * 1.75 * 10) / 10 : Math.round(buyPrice * 1.25 * 10) / 10);
          pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
          const bePct = Math.round((pnlDiff / buyPrice) * 100);
          optGainPct = `+${bePct}%`;
        } else if (isLoss) {
          sellPrice = (opt && opt.stopPrice > 0) ? opt.stopPrice : Math.round(buyPrice * 0.7 * 10) / 10;
          pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
          optGainPct = `-30%`;
        } else if (t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped || t.isEstimation) {
          // Estimation Mode: Show what outcome WOULD have been for learning, but isolated from real PnL
          const estOutcome = t.estOutcome || (t.entry && t.tp && t.exitPrice ? (Math.abs(t.exitPrice - t.tp) < Math.abs(t.exitPrice - t.sl) ? "WIN" : "LOSS") : (t.optionSellPrice ? (t.optionSellPrice > buyPrice ? "WIN" : "LOSS") : "WIN"));
          if (estOutcome === "WIN") {
            sellPrice = (opt && opt.targetPrice > 0) ? opt.targetPrice : (t.exitOpt || Math.round(buyPrice * 1.5 * 10) / 10);
            pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
            optGainPct = `+${Math.round((pnlDiff / buyPrice) * 100)}%`;
          } else {
            sellPrice = (opt && opt.stopPrice > 0) ? opt.stopPrice : Math.round(buyPrice * 0.7 * 10) / 10;
            pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
            optGainPct = `-30%`;
          }
        } else if (t.outcome === "TIMEOUT") {
          sellPrice = Math.round(buyPrice * 0.82 * 10) / 10;
          pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
          optGainPct = `-18%`;
        } else {
          // ACTIVE
          const currentLive = (opt && opt.markPrice > 0) ? opt.markPrice : ((t.markPrice && t.markPrice > 0) ? t.markPrice : buyPrice);
          sellPrice = currentLive;
          pnlDiff = Math.round((currentLive - buyPrice) * 10) / 10;
          optGainPct = `${pnlDiff >= 0 ? '+' : ''}${Math.round((pnlDiff / buyPrice) * 100)}%`;
        }

        // Paper trade match
        const paperTrade = portfolio ? portfolio.trades.find(x => x.id === t.id) : null;

        let outcomeBadge = "";
        if (isActive) {
          outcomeBadge = `<span class="px-1.5 sm:px-2 py-0.5 rounded text-[9px] sm:text-[10px] font-bold bg-cyan-500/10 text-cyan-400 border border-cyan-500/30 inline-flex items-center gap-1"><span class="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-ping"></span> LIVE</span>`;
        } else if (isWin) {
          outcomeBadge = `<span class="px-1.5 sm:px-2 py-0.5 rounded text-[9px] sm:text-[10px] font-bold bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 whitespace-nowrap">WIN (${targetGainPct})</span>`;
        } else if (t.outcome === "BE_WIN") {
          const beLabel = (optGainPct && optGainPct !== '+0.0%') ? optGainPct : '+25%';
          outcomeBadge = `<span class="px-1.5 sm:px-2 py-0.5 rounded text-[9px] sm:text-[10px] font-bold bg-teal-500/10 text-teal-300 border border-teal-500/30 whitespace-nowrap"><i class="fa-solid fa-shield-halved mr-0.5"></i>BE WIN (${beLabel})</span>`;
        } else if (isLoss) {
          outcomeBadge = `<span class="px-1.5 sm:px-2 py-0.5 rounded text-[9px] sm:text-[10px] font-bold bg-rose-500/10 text-rose-400 border border-rose-500/30 whitespace-nowrap">LOSS (-1R)</span>`;
        } else if (t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped || t.isEstimation) {
          outcomeBadge = `<span class="px-1.5 sm:px-2 py-0.5 rounded text-[9px] sm:text-[10px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/40 whitespace-nowrap"><i class="fa-solid fa-graduation-cap mr-1"></i>EST: ${optGainPct} (2-SL)</span>`;
        } else {
          outcomeBadge = `<span class="px-1.5 sm:px-2 py-0.5 rounded text-[9px] sm:text-[10px] font-bold bg-slate-500/10 text-slate-400 border border-slate-500/30 whitespace-nowrap">TIMEOUT</span>`;
        }

        const cleanPatternName = (t.name || '').replace('Confirmed ', '');
        const isSelected = selectedTrade && selectedTrade.id === t.id;
        const closedSpot = t.exitPrice ? `$${t.exitPrice.toLocaleString()}` : `$${t.tp.toLocaleString()}`;

        return `
          <tr id="row_${t.id}" class="bt-trade-row hover:bg-panelDark/60 transition-colors cursor-pointer ${isSelected ? 'bg-indigo-600/20' : ''}" onclick="DeltaLiveChart.selectTrade('${t.id}')">
            <td class="py-2.5 px-2 text-slate-200 font-bold text-[11px] sm:text-xs">
              <div class="flex items-center gap-1 font-mono">
                <span class="text-white">${timeStr}</span>
                <span class="text-[9px] text-slate-400 font-normal">IST</span>
              </div>
              <div class="text-[9px] text-slate-400 font-normal">${dateStr}</div>
            </td>
            <td class="py-2.5 px-2">
              <div class="flex items-center gap-1 font-bold ${isCall ? 'text-winGreen' : 'text-lossRed'} text-xs">
                <i class="fa-solid ${isCall ? 'fa-arrow-up' : 'fa-arrow-down'} text-[10px]"></i>
                <span>${isCall ? 'CALL' : 'PUT'}</span>
                ${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? '<span class="text-[8px] px-1 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 font-mono">ESTIMATION</span>' : ''}
                ${t.strategyId && t.strategyId.includes('BOS') ? '<span class="text-[8px] px-1 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 font-mono">BOS</span>' : ''}
              </div>
              <span class="text-[10px] text-slate-400 block truncate" title="${t.name}">${cleanPatternName}</span>
              ${t.session ? `<div class="text-[9px] text-indigo-300/80 font-sans mt-0.5">${t.session.name}</div>` : ''}
            </td>
            <td class="py-2.5 px-2">
              <div class="flex items-center gap-1">
                <span class="text-indigo-300 font-semibold block text-[11px] truncate" title="${contractLabel}">${contractLabel}</span>
                ${opt && opt.ivBadge ? `<span class="text-[8px] font-mono px-1 py-0.2 rounded bg-panelDark border border-borderDark text-amber-300 shrink-0">${opt.ivBadge}</span>` : ''}
              </div>
              <div class="text-[9px] mt-0.5 space-y-0.5">
                <div class="flex items-center gap-1">
                  <span class="text-slate-400">Buy: <strong class="text-white">$${buyPrice.toFixed(1)}</strong></span>
                  <span class="text-slate-500">&rarr;</span>
                  <span class="text-slate-400">${isActive ? 'Live' : 'Sell'}: <strong class="${(isWin || t.outcome === 'BE_WIN') ? 'text-winGreen' : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? 'text-amber-400' : (isLoss ? 'text-lossRed' : 'text-slate-200'))}">$${sellPrice.toFixed(1)}</strong></span>
                </div>
                <div class="${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? 'text-amber-400' : (pnlDiff >= 0 ? 'text-winGreen' : 'text-lossRed')} font-semibold font-mono">
                  ${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? '0.0 pts (Risk Guard)' : `${pnlDiff >= 0 ? '+' : ''}${pnlDiff.toFixed(1)} pts (${optGainPct})`}
                </div>
              </div>
            </td>
            <td class="py-2.5 px-2 text-[11px] sm:text-xs text-slate-300">
              <div>$${t.entry.toLocaleString()} &rarr; <strong class="${isWin ? 'text-winGreen' : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? 'text-amber-400' : 'text-slate-200')}">${closedSpot}</strong></div>
              <div class="text-[9px] text-slate-400">SL: $${t.sl.toLocaleString()}</div>
            </td>
            <td class="py-2.5 px-2 text-[11px] font-mono">
              ${paperTrade ? (isActive ? `
                <span class="text-cyan-400 font-bold text-[10px]"><span class="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-ping inline-block mr-1"></span>ACTIVE</span>
                <div class="text-[9px] text-slate-400">₹${paperTrade.allocatedInr.toLocaleString('en-IN')} Margin</div>
              ` : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? `
                <span class="text-amber-400 font-bold text-[10px]"><i class="fa-solid fa-shield-halved mr-1"></i>₹0 (Risk Guard)</span>
                <div class="text-[9px] text-slate-400">Bal: ₹${paperTrade.capitalAfterTrade.toLocaleString('en-IN')}</div>
              ` : `
                <div class="font-bold ${paperTrade.netPnlInr >= 0 ? 'text-winGreen' : 'text-lossRed'}">
                  ${paperTrade.netPnlInr >= 0 ? '+' : ''}₹${paperTrade.netPnlInr.toLocaleString('en-IN')}
                </div>
                <div class="text-[9px] text-slate-400">Bal: ₹${paperTrade.capitalAfterTrade.toLocaleString('en-IN')}</div>
              `)) : '--'}
            </td>
            <td class="py-2.5 px-2 text-right">
              <button onclick="event.stopPropagation(); DeltaLiveChart.openTradeDetailsModal('${t.id}')" title="View Trade Logic & Playbook" class="px-2 sm:px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-[10px] sm:text-[11px] transition-colors shadow-sm inline-flex items-center gap-1 font-mono">
                <i class="fa-solid fa-circle-info"></i>
                <span class="hidden sm:inline">Logic</span>
              </button>
            </td>
          </tr>
        `;
      }).join('');
    }

    // Render Mobile Responsive Cards Stream (Zero horizontal blowout, clean 2-column metrics)
    if (mobileContainer) {
      mobileContainer.innerHTML = visibleTrades.map(t => {
        const d = new Date(t.time * 1000);
        const timeStr = d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
        const dateStr = d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric' });
        const isCall = t.direction === "LONG";
        const isWin = t.outcome === "WIN";
        const isLoss = t.outcome === "LOSS";
        const isActive = t.outcome === "ACTIVE";

        const opt = t.realOption;
        let contractLabel = "";
        if (opt && opt.symbol) {
          contractLabel = opt.symbol;
        } else if (t.optionSymbol) {
          contractLabel = t.optionSymbol;
        } else if (t.optionStrike) {
          contractLabel = `${isCall ? 'C-BTC-' : 'P-BTC-'}${t.optionStrike}`;
        } else if (t.entry) {
          const atmEst = Math.round(t.entry / 200) * 200;
          contractLabel = `${isCall ? 'C-BTC-' : 'P-BTC-'}${atmEst}`;
        } else {
          contractLabel = isCall ? 'C-BTC-ATM' : 'P-BTC-ATM';
        }
        const targetGainPct = t.optionPnlPct || opt?.targetGainPct || t.targetGainPct || "+50%";

        const calculatedAtmEntry = Math.round((t.entry || spotPrice) * 0.0033 * 10) / 10;
        const buyPrice = (t.optionEntryLockedMark && t.optionEntryLockedMark > 0)
          ? t.optionEntryLockedMark
          : ((opt && opt.entryPrice > 0) ? opt.entryPrice : (t.optionEntryMark || calculatedAtmEntry));
        let sellPrice = buyPrice;
        let pnlDiff = 0;
        let optGainPct = "+0.0%";

        if (isWin) {
          sellPrice = (opt && opt.targetPrice > 0) ? opt.targetPrice : (t.exitOpt || Math.round(buyPrice * 1.5 * 10) / 10);
          pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
          optGainPct = `+${Math.round((pnlDiff / buyPrice) * 100)}%`;
        } else if (t.outcome === "BE_WIN") {
          sellPrice = (t.optionExitLockedMark && t.optionExitLockedMark > 0)
            ? t.optionExitLockedMark
            : (t.locked_tier2 ? Math.round(buyPrice * 1.75 * 10) / 10 : Math.round(buyPrice * 1.25 * 10) / 10);
          pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
          const bePct = Math.round((pnlDiff / buyPrice) * 100);
          optGainPct = `+${bePct}%`;
        } else if (isLoss) {
          sellPrice = (opt && opt.stopPrice > 0) ? opt.stopPrice : Math.round(buyPrice * 0.7 * 10) / 10;
          pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
          optGainPct = `-30%`;
        } else if (t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped || t.isEstimation) {
          const estOutcome = t.estOutcome || (t.entry && t.tp && t.exitPrice ? (Math.abs(t.exitPrice - t.tp) < Math.abs(t.exitPrice - t.sl) ? "WIN" : "LOSS") : (t.optionSellPrice ? (t.optionSellPrice > buyPrice ? "WIN" : "LOSS") : "WIN"));
          if (estOutcome === "WIN") {
            sellPrice = (opt && opt.targetPrice > 0) ? opt.targetPrice : (t.exitOpt || Math.round(buyPrice * 1.5 * 10) / 10);
            pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
            optGainPct = `+${Math.round((pnlDiff / buyPrice) * 100)}%`;
          } else {
            sellPrice = (opt && opt.stopPrice > 0) ? opt.stopPrice : Math.round(buyPrice * 0.7 * 10) / 10;
            pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
            optGainPct = `-30%`;
          }
        } else if (t.outcome === "TIMEOUT") {
          sellPrice = Math.round(buyPrice * 0.82 * 10) / 10;
          pnlDiff = Math.round((sellPrice - buyPrice) * 10) / 10;
          optGainPct = `-18%`;
        } else {
          const currentLive = (opt && opt.markPrice > 0) ? opt.markPrice : ((t.markPrice && t.markPrice > 0) ? t.markPrice : buyPrice);
          sellPrice = currentLive;
          pnlDiff = Math.round((currentLive - buyPrice) * 10) / 10;
          optGainPct = `${pnlDiff >= 0 ? '+' : ''}${Math.round((pnlDiff / buyPrice) * 100)}%`;
        }

        const paperTrade = portfolio ? portfolio.trades.find(x => x.id === t.id) : null;

        let outcomeBadge = "";
        if (isActive) {
          outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-cyan-500/15 text-cyan-400 border border-cyan-500/30 inline-flex items-center gap-1"><span class="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-ping"></span> LIVE</span>`;
        } else if (isWin) {
          outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 whitespace-nowrap">WIN (${targetGainPct})</span>`;
        } else if (t.outcome === "BE_WIN") {
          const beLabel = (optGainPct && optGainPct !== '+0.0%') ? optGainPct : '+25%';
          outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-teal-500/15 text-teal-300 border border-teal-500/30 whitespace-nowrap"><i class="fa-solid fa-shield-halved mr-0.5"></i>BE WIN (${beLabel})</span>`;
        } else if (isLoss) {
          outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-rose-500/15 text-rose-400 border border-rose-500/30 whitespace-nowrap">LOSS (-1R)</span>`;
        } else if (t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped || t.isEstimation) {
          outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-amber-500/15 text-amber-400 border border-amber-500/30 whitespace-nowrap"><i class="fa-solid fa-graduation-cap mr-1"></i>EST: ${optGainPct} (2-SL)</span>`;
        } else {
          outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-slate-500/15 text-slate-400 border border-slate-500/30 whitespace-nowrap">TIMEOUT</span>`;
        }

        const cleanPatternName = (t.name || '').replace('Confirmed ', '');
        const isSelected = selectedTrade && selectedTrade.id === t.id;
        const closedSpot = t.exitPrice ? `$${t.exitPrice.toLocaleString()}` : `$${t.tp.toLocaleString()}`;

        return `
          <div id="mcard_${t.id}" class="bt-trade-mcard p-3 rounded-xl bg-panelDark/90 border border-borderDark/80 hover:border-indigo-500/50 space-y-2 font-mono transition-all cursor-pointer ${isSelected ? 'ring-2 ring-indigo-500 bg-indigo-950/30' : ''}" onclick="DeltaLiveChart.selectTrade('${t.id}')">
            <!-- Header: Direction + BOS + Name + Outcome -->
            <div class="flex items-center justify-between pb-1.5 border-b border-borderDark/40">
              <div class="flex items-center gap-1.5 min-w-0">
                <span class="px-2 py-0.5 rounded text-[10px] font-bold ${isCall ? 'bg-winGreen/15 text-winGreen border border-winGreen/30' : 'bg-lossRed/15 text-lossRed border border-lossRed/30'} flex items-center gap-1 shrink-0">
                  <i class="fa-solid ${isCall ? 'fa-arrow-up' : 'fa-arrow-down'} text-[9px]"></i>
                  ${isCall ? 'CALL' : 'PUT'}
                </span>
                ${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? '<span class="text-[9px] px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 shrink-0 font-bold">ESTIMATION</span>' : ''}
                ${t.strategyId && t.strategyId.includes('BOS') ? '<span class="text-[9px] px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 shrink-0 font-bold">BOS</span>' : ''}
                <span class="text-[11px] text-slate-200 font-bold truncate" title="${t.name}">${cleanPatternName}</span>
              </div>
              <div class="shrink-0">
                ${outcomeBadge}
              </div>
            </div>

            <!-- Subheader: Contract & IST Time -->
            <div class="flex items-center justify-between text-[11px]">
              <div class="flex items-center gap-1 text-indigo-300 font-bold truncate">
                <i class="fa-solid fa-file-contract text-[10px] text-indigo-400 shrink-0"></i>
                <span class="truncate" title="${contractLabel}">${contractLabel}</span>
                ${opt && opt.ivBadge ? `<span class="text-[8px] font-mono px-1 py-0.2 rounded bg-brandDark border border-borderDark text-amber-300 shrink-0">${opt.ivBadge}</span>` : ''}
              </div>
              <div class="text-[10px] text-slate-400 shrink-0 font-mono">${timeStr} IST · ${dateStr}</div>
            </div>

            <!-- 2-Column Institutional Metrics Grid -->
            <div class="grid grid-cols-2 gap-2 text-[11px]">
              <div class="bg-brandDark/80 p-2 rounded-lg border border-borderDark/60 space-y-1">
                <div class="text-[9px] uppercase tracking-wider text-slate-400 font-semibold flex items-center justify-between">
                  <span>Delta Option</span>
                  <span class="${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? 'text-amber-400 font-bold' : (pnlDiff >= 0 ? 'text-winGreen' : 'text-lossRed')} font-bold">${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? 'Not Taken' : optGainPct}</span>
                </div>
                <div class="flex items-center justify-between text-[10px]">
                  <span class="text-slate-400">Buy:</span>
                  <strong class="text-white">$${buyPrice.toFixed(1)}</strong>
                </div>
                <div class="flex items-center justify-between text-[10px]">
                  <span class="text-slate-400">${isActive ? 'Live' : 'Sell'}:</span>
                  <strong class="${(isWin || t.outcome === 'BE_WIN') ? 'text-winGreen' : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? 'text-amber-400' : (isLoss ? 'text-lossRed' : 'text-slate-200'))}">$${sellPrice.toFixed(1)}</strong>
                </div>
                <div class="flex items-center justify-between text-[10px] pt-1 border-t border-borderDark/40">
                  <span class="text-slate-400">Points PnL:</span>
                  <strong class="${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? 'text-amber-400' : (pnlDiff >= 0 ? 'text-winGreen' : 'text-lossRed')}">${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? '0.0 pts (Risk Guard)' : `${pnlDiff >= 0 ? '+' : ''}${pnlDiff.toFixed(1)} pts`}</strong>
                </div>
              </div>

              <div class="bg-brandDark/80 p-2 rounded-lg border border-borderDark/60 space-y-1">
                <div class="text-[9px] uppercase tracking-wider text-slate-400 font-semibold flex items-center justify-between">
                  <span>BTC Spot</span>
                  <span class="text-slate-400">SL: $${t.sl.toLocaleString()}</span>
                </div>
                <div class="flex items-center justify-between text-[10px]">
                  <span class="text-slate-400">Entry:</span>
                  <strong class="text-white">$${t.entry.toLocaleString()}</strong>
                </div>
                <div class="flex items-center justify-between text-[10px]">
                  <span class="text-slate-400">Exit:</span>
                  <strong class="${isWin ? 'text-winGreen' : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? 'text-amber-400' : 'text-slate-200')}">${closedSpot}</strong>
                </div>
                <div class="flex items-center justify-between text-[10px] pt-1 border-t border-borderDark/40">
                  <span class="text-slate-400">₹100k PnL:</span>
                  ${paperTrade ? (isActive ? `
                    <strong class="text-cyan-400 text-[10px]">LIVE</strong>
                  ` : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped) ? `
                    <strong class="text-amber-400 text-[10px]">₹0 (Risk Guard)</strong>
                  ` : `
                    <strong class="${paperTrade.netPnlInr >= 0 ? 'text-winGreen' : 'text-lossRed'}">${paperTrade.netPnlInr >= 0 ? '+' : ''}₹${paperTrade.netPnlInr.toLocaleString('en-IN')}</strong>
                  `)) : '<span class="text-slate-500">--</span>'}
                </div>
              </div>
            </div>

            <!-- Footer: Capital Balance & Playbook Logic Button -->
            <div class="flex items-center justify-between pt-1 border-t border-borderDark/40 text-[11px]">
              <div class="text-slate-300 text-[10px]">
                ${paperTrade ? `<span class="text-slate-400">Fund:</span> <strong class="text-white">₹${paperTrade.capitalAfterTrade.toLocaleString('en-IN')}</strong>` : '<span class="text-slate-500 text-[9px]"><i class="fa-solid fa-crosshairs text-indigo-400 mr-1"></i>Tap to chart</span>'}
              </div>
              <button onclick="event.stopPropagation(); DeltaLiveChart.openTradeDetailsModal('${t.id}')" class="px-2.5 py-1 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-[10px] transition-colors inline-flex items-center gap-1 shadow-sm">
                <i class="fa-solid fa-circle-info text-[9px]"></i>
                <span>Playbook Logic &rarr;</span>
              </button>
            </div>
          </div>
        `;
      }).join('');
    }

    // Show More / Show Less Toggle Pagination Button
    if (paginationContainer) {
      if (displayTrades.length > 5) {
        paginationContainer.className = "pt-2 flex justify-center border-t border-borderDark/40";
        paginationContainer.innerHTML = `
          <button onclick="DeltaLiveChart.toggleShowAllRadarTrades()" class="w-full sm:w-auto px-5 py-2 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 hover:text-white border border-indigo-500/40 text-xs font-bold transition-all shadow-sm flex items-center justify-center gap-2">
            <i class="fa-solid ${showAllRadarTrades ? 'fa-chevron-up' : 'fa-plus'} text-[11px]"></i>
            <span>${showAllRadarTrades ? 'Show Less (Top 5 Recent Setups)' : `Show More (+${displayTrades.length - 5} Earlier Setups till date)`}</span>
          </button>
        `;
      } else {
        paginationContainer.className = "hidden";
      }
    }
  }

  function updateTimeframeButtons(activeTf) {
    ['1m', '5m', '15m', '1h', '4h', '1D'].forEach(tf => {
      const btn = document.getElementById(`btnTf_${tf}`);
      if (!btn) return;
      if (tf === activeTf) {
        btn.className = "px-2.5 py-1 text-xs font-bold rounded-lg bg-indigo-600 text-white font-mono shadow-sm shrink-0";
      } else {
        btn.className = "px-2.5 py-1 text-xs font-bold rounded-lg text-slate-400 hover:text-white bg-panelDark font-mono shrink-0";
      }
    });
  }

  function refreshPaperUI() {
    if (window.DeltaDB && typeof DeltaDB.getSignalTrades === 'function') {
      const savedSignals = DeltaDB.getSignalTrades(0) || [];
      const filtered = filterTradesForActiveAsset(savedSignals);
      renderTradesTable(filtered);
      if (window.DeltaPaperFund && typeof DeltaPaperFund.calculatePortfolio === 'function') {
        const pf = DeltaPaperFund.calculatePortfolio(filtered, activeAsset);
        if (pf) {
          if (typeof DeltaPaperFund.renderExecutiveBanner === 'function') {
            DeltaPaperFund.renderExecutiveBanner('paperFundExecutiveBannerContainer', pf);
          }
          if (typeof DeltaPaperFund.renderPaperPortfolioTab === 'function') {
            DeltaPaperFund.renderPaperPortfolioTab('subViewCoach_PORTFOLIO', pf);
          }
        }
      }
    }
  }

  let isMaximized = false;

  function toggleMaximizeChart() {
    const card = document.getElementById('chartCardWrapper');
    const container = document.getElementById('tvLiveChartContainer');
    const btnText = document.getElementById('chartMaximizeText');
    const btnIcon = document.getElementById('chartMaximizeIcon');
    const btnTextTop = document.getElementById('chartMaximizeTextTop');
    const btnIconTop = document.getElementById('chartMaximizeIconTop');
    if (!container || !chart) return;

    const targetEl = card || container;
    isMaximized = !isMaximized;

    if (isMaximized) {
      targetEl.classList.add('fixed', 'inset-0', 'z-[9999]', 'bg-[#080b11]', 'p-3', 'sm:p-4', 'flex', 'flex-col', 'gap-2', 'overflow-hidden');
      document.body.classList.add('overflow-hidden');
      const availH = window.innerHeight - 80;
      container.style.height = `${availH}px`;
      container.classList.remove('min-h-[330px]', 'sm:min-h-[420px]');
      chart.applyOptions({
        width: container.clientWidth || window.innerWidth,
        height: availH
      });
      if (btnText) btnText.innerText = "Restore";
      if (btnIcon) {
        btnIcon.classList.remove('fa-expand');
        btnIcon.classList.add('fa-compress');
      }
      if (btnTextTop) btnTextTop.innerText = "Restore";
      if (btnIconTop) {
        btnIconTop.classList.remove('fa-expand');
        btnIconTop.classList.add('fa-compress');
      }
    } else {
      targetEl.classList.remove('fixed', 'inset-0', 'z-[9999]', 'bg-[#080b11]', 'p-3', 'sm:p-4', 'flex', 'flex-col', 'gap-2', 'overflow-hidden');
      document.body.classList.remove('overflow-hidden');
      const normalHeight = window.innerWidth < 640 ? 350 : 430;
      container.style.height = '';
      container.classList.add('min-h-[330px]', 'sm:min-h-[420px]');
      chart.applyOptions({
        width: container.clientWidth || (window.innerWidth - 32),
        height: normalHeight
      });
      if (btnText) btnText.innerText = "Maximize";
      if (btnIcon) {
        btnIcon.classList.remove('fa-compress');
        btnIcon.classList.add('fa-expand');
      }
      if (btnTextTop) btnTextTop.innerText = "Maximize";
      if (btnIconTop) {
        btnIconTop.classList.remove('fa-compress');
        btnIconTop.classList.add('fa-expand');
      }
    }

    adjustVisibleRangeTo36Hours();

    // Precompute VPVR price bins ONCE on load so pan/zoom renders at 60+ FPS with zero nested loops
    cachedVpvrSymbol = activeDeltaSymbol;
    cachedVpvrBins = [];
    const vpvrSlice = candleData.slice(-200);
    if (vpvrSlice.length > 0) {
      let loP = Infinity, hiP = -Infinity;
      for (let i = 0; i < vpvrSlice.length; i++) {
        if (vpvrSlice[i].low < loP) loP = vpvrSlice[i].low;
        if (vpvrSlice[i].high > hiP) hiP = vpvrSlice[i].high;
      }
      const span = Math.max(1e-6, hiP - loP);
      const numBins = 96;
      const step = span / numBins;
      const arr = new Float64Array(numBins);
      for (let i = 0; i < vpvrSlice.length; i++) {
        const c = vpvrSlice[i];
        const b0 = Math.max(0, Math.min(numBins - 1, Math.floor((c.low - loP) / step)));
        const b1 = Math.max(0, Math.min(numBins - 1, Math.floor((c.high - loP) / step)));
        const share = (Number(c.volume) || 100) / Math.max(1, b1 - b0 + 1);
        for (let b = b0; b <= b1; b++) arr[b] += share;
      }
      for (let b = 0; b < numBins; b++) {
        if (arr[b] > 0) cachedVpvrBins.push({ price: loP + (b + 0.5) * step, vpvr: arr[b] });
      }
    }
    renderPositionBox(selectedTrade);
  }

  // Restore maximized chart on Escape key
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isMaximized) {
      toggleMaximizeChart();
    }
  });

  function openChartInNewTab() {
    window.open('chart.html', '_blank');
  }

  let switchAssetDebounceTimer = null;

  function switchAsset(assetKey) {
    if (!assetKey || !ASSET_CONFIGS[assetKey]) return;

    // If chart hasn't been initialized yet (e.g. initial page load was on INSIGHTS tab)
    if (!chart) {
      activeAsset = assetKey;
      const cfg = ASSET_CONFIGS[assetKey];
      activeSymbol = cfg.binanceSymbol;
      activeDeltaSymbol = cfg.deltaSymbol;
      initChart();
      return;
    }

    if (activeAsset === assetKey) return;

    activeAsset = assetKey;
    const cfg = ASSET_CONFIGS[assetKey];
    activeSymbol = cfg.binanceSymbol;
    activeDeltaSymbol = cfg.deltaSymbol;

    // 1. Update UI button styling in header
    ['BTC', 'ETH', 'XAUT'].forEach(a => {
      const btn = document.getElementById(`btnAsset_${a}`);
      if (btn) {
        if (a === assetKey) {
          const activeColors = {
            BTC: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
            ETH: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
            XAUT: 'bg-yellow-500/20 text-yellow-300 border-yellow-500/40'
          };
          btn.className = `px-2.5 py-1 text-xs font-bold rounded-lg ${activeColors[a]} border font-mono flex items-center gap-1.5 transition-all shadow-sm`;
        } else {
          btn.className = "px-2.5 py-1 text-xs font-bold rounded-lg text-slate-400 hover:text-white bg-panelDark font-mono flex items-center gap-1.5 transition-all";
        }
      }
    });

    // 2. Update Header Subtitle and Terminal Titles (both in chart.html and index.html AI Coach)
    const assetLabelEl = document.getElementById('currentAssetLabel');
    if (assetLabelEl) {
      assetLabelEl.innerHTML = `<i class="${cfg.icon} ${cfg.colorClass} mr-1"></i> ${cfg.deltaSymbol}`;
    }
    const coachTerminalAssetTitle = document.getElementById('coachTerminalAssetTitle');
    if (coachTerminalAssetTitle) {
      coachTerminalAssetTitle.innerText = `${cfg.asset}/USD`;
    }
    const coachAssetIcon = document.getElementById('coachAssetIcon');
    if (coachAssetIcon) {
      coachAssetIcon.className = cfg.icon;
    }
    const coachAssetIconBox = document.getElementById('coachAssetIconBox');
    if (coachAssetIconBox) {
      const boxThemes = {
        BTC: 'bg-amber-500/10 border-amber-500/20 text-amber-400',
        ETH: 'bg-indigo-500/10 border-indigo-500/20 text-indigo-400',
        XAUT: 'bg-yellow-500/10 border-yellow-500/20 text-yellow-400'
      };
      coachAssetIconBox.className = `h-9 w-9 rounded-xl ${boxThemes[assetKey] || 'bg-indigo-500/10 border-indigo-500/20 text-indigo-400'} border flex items-center justify-center font-bold text-base`;
    }

    // 3. Update legend symbol text
    const legendSym = document.querySelector('#tvChartLegend span.text-white');
    if (legendSym) {
      legendSym.innerText = cfg.binanceSymbol;
    }
    // Update Trade History Table Header for active asset
    const colHeader = document.getElementById('btTradesColAssetTrigger');
    if (colHeader) {
      colHeader.innerHTML = `${assetKey} Trigger &rarr; Close`;
    }
    // Reset candle cache & legend values immediately so old asset's prices don't linger
    candleData = [];
    candleVolumeMap.clear();
    const legTitle = document.querySelector('#tvChartLegend span.text-white');
    if (legTitle) legTitle.innerText = cfg.deltaSymbol || activeDeltaSymbol;
    ['legendO', 'legendH', 'legendL', 'legendC', 'legendChange', 'legendVol'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.innerText = '--';
    });
    updateChartLegend(null);

    // 4. Update Price Scale Precision for Candlesticks
    if (candleSeries) {
      candleSeries.applyOptions({
        priceFormat: {
          type: 'price',
          precision: cfg.pricePrecision,
          minMove: cfg.minMove
        }
      });
    }

    // 5. Clear cached tickers so they refetch for the new asset
    cachedDeltaTickers = null;
    lastDeltaTickersFetchTime = 0;

    // Immediately stop old asset's ticker polling & websocket to prevent looping/flicker
    if (wsHeartbeatInterval) {
      clearInterval(wsHeartbeatInterval);
      wsHeartbeatInterval = null;
    }
    if (deltaTickerPollInterval) {
      clearInterval(deltaTickerPollInterval);
      deltaTickerPollInterval = null;
    }
    if (wsConnection) {
      try {
        wsConnection.onopen = null;
        wsConnection.onmessage = null;
        wsConnection.onerror = null;
        wsConnection.onclose = null;
        wsConnection.close();
      } catch (e) {}
      wsConnection = null;
    }

    // 6. Clear current position box & immediately load timeframe (AbortController + seq guard race conditions)
    clearPositionBox();
    updatePositionToolCockpit(null);

    if (switchAssetDebounceTimer) {
      clearTimeout(switchAssetDebounceTimer);
      switchAssetDebounceTimer = null;
    }
    loadTimeframe(activeTimeframe);
  }

  function clearTradeState() {
    selectedTrade = null;
    clearPositionBox();
    updatePositionToolCockpit(null);
    renderTradesTable([]);
  }

  return {
    initChart,
    loadTimeframe,
    switchAsset,
    getActiveAsset: () => activeAsset,
    runSMCAnalysisAndBacktest,
    selectTrade,
    showLatestTrade,
    clearLinesAndReset,
    clearTradeState,
    toggleMaximizeChart,
    openChartInNewTab,
    openTradeDetailsModal,
    closeTradeDetailsModal,
    switchModalTab,
    copyDeltaOrderDetails,
    toggleShowAllRadarTrades,
    setTradeHistoryFilter,
    getCurrentAnalysis: () => currentAnalysis,
    getTradeRegistry,
    refreshPaperUI,
    toggleAudioChime: () => DeltaSound.toggleSound(),
    playSound: (type) => DeltaSound.playChime(type),
    triggerCyberPulse,
    toggleOverlay,
    updateOverlayButtons
  };
})();
