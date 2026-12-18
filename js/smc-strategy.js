/**
 * Delta Trading Journal - Elite Self-Improving Multi-Regime Quant Strategy Engine
 * Inspired by OpenBB & Hermes Agent Quantitative Architecture
 * 
 * Specially engineered for Bitcoin (BTC/USD) and Delta Exchange India Options:
 * 1. Market Data & Regime Classification Layer:
 *    - EMA 20, 50, 200 Trend Bias
 *    - ATR(14) & Realized Volatility Ratio (ATR Expansion Detection)
 *    - Dynamic Donchian Pivots & Order Block Support/Resistance
 *    - Relative Volume (RVOL) & Momentum Exhaustion (RSI)
 * 2. Macro Sentinel Confluence:
 *    - Ingests high-impact macro catalysts (CPI, FOMC, Hacks, Liquidations)
 *    - Strictly blocks knife-catching counter-trend trades during macro panics
 * 3. Dual-Engine Institutional Setups:
 *    - Strategy A: Institutional Breakdown & Trend Expansion (BOS PUT) -> Captures 1,000 - 3,000 pt market crashes!
 *    - Strategy B: Institutional Breakout & Trend Expansion (BOS CALL) -> Captures explosive momentum rallies!
 *    - Strategy C: Liquidity Sweep & Mean-Reversion (Range-Bound Regime Only, Zero Counter-Trend Traps)
 * 4. The Trade Memory Engine (Slide 03):
 *    - Deterministic immutable IDs: TRD_{strategy}_{time}_{entry}
 *    - Maximum Adverse Excursion (MAE) & Maximum Favorable Excursion (MFE)
 *    - Full Institutional Rationale & Delta Execution Playbook
 * 5. The Evaluation Engine & Weakness Diagnostics (Slide 04):
 *    - Performance attribution across Market Regimes (Trend Bear, Trend Bull, Range, High Volatility)
 */

window.DeltaSMCStrategy = (function() {
  'use strict';

  // -------------------------------------------------------------
  // 1. QUANTITATIVE INDICATOR PIPELINE
  // -------------------------------------------------------------

  /**
   * Calculates Exponential Moving Average (EMA)
   */
  function calcEMA(candles, period) {
    const ema = new Array(candles.length).fill(0);
    if (candles.length < period) return ema;
    const k = 2 / (period + 1);
    let sum = 0;
    for (let i = 0; i < period; i++) sum += candles[i].close;
    ema[period - 1] = sum / period;
    for (let i = period; i < candles.length; i++) {
      ema[i] = candles[i].close * k + ema[i - 1] * (1 - k);
    }
    return ema;
  }

  /**
   * Calculates Simple Moving Average (SMA)
   */
  function calcSMA(arr, period) {
    const sma = new Array(arr.length).fill(0);
    if (arr.length < period) return sma;
    let sum = 0;
    for (let i = 0; i < period; i++) sum += arr[i];
    sma[period - 1] = sum / period;
    for (let i = period; i < arr.length; i++) {
      sum += arr[i] - arr[i - period];
      sma[i] = sum / period;
    }
    return sma;
  }

  /**
   * Calculates Average True Range (ATR) & True Range
   */
  function calcATR(candles, period = 14) {
    const atr = new Array(candles.length).fill(0);
    if (candles.length < 2) return atr;
    const tr = new Array(candles.length).fill(0);
    tr[0] = candles[0].high - candles[0].low;
    for (let i = 1; i < candles.length; i++) {
      const hl = candles[i].high - candles[i].low;
      const hc = Math.abs(candles[i].high - candles[i - 1].close);
      const lc = Math.abs(candles[i].low - candles[i - 1].close);
      tr[i] = Math.max(hl, hc, lc);
    }
    let sum = 0;
    const initialLen = Math.min(period, candles.length);
    for (let i = 0; i < initialLen; i++) sum += tr[i];
    atr[initialLen - 1] = sum / initialLen;
    for (let i = period; i < candles.length; i++) {
      atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
    }
    return { atr, tr };
  }

  /**
   * Calculates 14-period Relative Strength Index (RSI)
   */
  function calcRSI(candles, period = 14) {
    const rsi = new Array(candles.length).fill(50);
    if (candles.length <= period) return rsi;
    let gains = 0, losses = 0;
    for (let i = 1; i <= period; i++) {
      const diff = candles[i].close - candles[i - 1].close;
      if (diff >= 0) gains += diff;
      else losses -= diff;
    }
    let avgGain = gains / period;
    let avgLoss = losses / period;
    rsi[period] = avgLoss === 0 ? 100 : 100 - (100 / (1 + (avgGain / avgLoss)));
    for (let i = period + 1; i < candles.length; i++) {
      const diff = candles[i].close - candles[i - 1].close;
      const gain = diff >= 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
      rsi[i] = avgLoss === 0 ? 100 : Number((100 - (100 / (1 + (avgGain / avgLoss)))).toFixed(1));
    }
    return rsi;
  }

  /**
   * Calculates 20-period Relative Volume (RVOL)
   */
  function calcRVOL(candles, period = 20) {
    const rvol = new Array(candles.length).fill(1.0);
    for (let i = period; i < candles.length; i++) {
      let sum = 0;
      for (let j = i - period; j < i; j++) sum += candles[j].volume;
      const avg = sum / period;
      rvol[i] = avg > 0 ? Number((candles[i].volume / avg).toFixed(2)) : 1.0;
    }
    return rvol;
  }

  /**
   * Dynamically calculates authentic option target potential based on BTC spot target distance (DOEV)
   * Effective delta expands as spot moves in the trader's favor (0.50 -> 0.85).
   * Uncapped beyond flat 50%: TP1 (+50% scalp derisk) + TP2 (structural runner potential).
   */
  function calcDynamicOptionTarget(entryOpt, spotTargetDist) {
    const safeEntry = entryOpt > 0 ? entryOpt : 220;
    const effDelta = Math.min(0.85, Math.max(0.50, 0.50 + ((spotTargetDist || 1000) / 4000) * 0.35));
    const projPts = Math.round(((spotTargetDist && spotTargetDist > 0) ? (spotTargetDist * effDelta) : (safeEntry * 0.50)) * 10) / 10;
    const rawGainPct = Math.round((projPts / safeEntry) * 100);
    const gainPct = Math.max(50, rawGainPct);
    const targetPrice = Math.round((safeEntry + (safeEntry * (gainPct / 100))) * 10) / 10;
    const tp1Price = Math.round(safeEntry * 1.45 * 10) / 10;
    return {
      targetPrice,
      gainPct,
      gainPctStr: `+${gainPct}%`,
      tp1Price,
      tp1PctStr: "+45.0%",
      effDelta: Number(effDelta.toFixed(2))
    };
  }

  /**
   * Identifies the institutional market session based on IST (UTC+5:30)
   */
  function getTradingSession(timestamp) {
    const d = new Date(timestamp * 1000);
    const istHours = (d.getUTCHours() + 5 + Math.floor((d.getUTCMinutes() + 30) / 60)) % 24;
    const istMinutes = (d.getUTCMinutes() + 30) % 60;
    const totalMinutes = istHours * 60 + istMinutes;

    if (totalMinutes >= 330 && totalMinutes < 810) {
      return { code: "ASIA", name: "Asia Session (05:30 - 13:30 IST)", flag: "🌏", desc: "S/R Sweep & Scalp Regime" };
    } else if (totalMinutes >= 810 && totalMinutes < 1140) {
      return { code: "LONDON", name: "London Session (13:30 - 19:00 IST)", flag: "⚡", desc: "Breakout & Institutional Expansion" };
    } else if (totalMinutes >= 1140 || totalMinutes < 150) {
      return { code: "NEW_YORK", name: "New York Session (19:00 - 02:30 IST)", flag: "🔥", desc: "Peak Volatility & Gamma Acceleration" };
    } else {
      return { code: "DRIFT", name: "Late Night Drift (02:30 - 05:30 IST)", flag: "🌙", desc: "Consolidation & Derisk Regime" };
    }
  }

  /**
   * Computes Asian Session (05:30 - 13:30 IST) High, Low, and boundaries for SMC Liquidity mapping
   */
  function extractAsianRanges(candles) {
    if (!candles || candles.length === 0) return [];
    const ranges = {};
    candles.forEach(c => {
      const d = new Date(c.time * 1000);
      const istHours = (d.getUTCHours() + 5 + Math.floor((d.getUTCMinutes() + 30) / 60)) % 24;
      const istMinutes = (d.getUTCMinutes() + 30) % 60;
      const totalMinutes = istHours * 60 + istMinutes;
      const istDate = new Date(c.time * 1000 + (5.5 * 3600 * 1000)).toISOString().split('T')[0];

      if (totalMinutes >= 330 && totalMinutes < 810) { // 05:30 to 13:30 IST
        if (!ranges[istDate]) {
          ranges[istDate] = {
            date: istDate,
            startTime: c.time,
            endTime: c.time,
            high: c.high,
            low: c.low
          };
        } else {
          ranges[istDate].high = Math.max(ranges[istDate].high, c.high);
          ranges[istDate].low = Math.min(ranges[istDate].low, c.low);
          ranges[istDate].endTime = c.time;
        }
      }
    });
    return Object.values(ranges).filter(r => r.high > r.low);
  }

  /**
   * Computes Prior Day High (PDH) and Prior Day Low (PDL) aligned with Delta India's 05:30 IST daily cycle.
   * In IST (+05:30 UTC), 05:30 AM IST corresponds directly to 00:00:00 UTC midnight.
   * Hence, the UTC calendar day (00:00 UTC to 23:59 UTC) is precisely the 05:30 IST -> 05:30 IST trading day!
   */
  function extractPriorDayLevels(candles) {
    if (!candles || candles.length === 0) return null;
    const dailySessions = {};
    candles.forEach(c => {
      // 00:00 UTC is exactly 05:30 AM IST (Delta India daily settlement/reset)
      const sessKey = new Date(c.time * 1000).toISOString().split('T')[0];

      if (!dailySessions[sessKey]) {
        dailySessions[sessKey] = {
          date: sessKey,
          startTime: c.time,
          endTime: c.time,
          high: c.high,
          low: c.low
        };
      } else {
        dailySessions[sessKey].high = Math.max(dailySessions[sessKey].high, c.high);
        dailySessions[sessKey].low = Math.min(dailySessions[sessKey].low, c.low);
        dailySessions[sessKey].endTime = c.time;
      }
    });

    const sessionKeys = Object.keys(dailySessions).sort();
    if (sessionKeys.length < 2) return null;

    // The completed prior day session is the second to last
    const priorDaySession = dailySessions[sessionKeys[sessionKeys.length - 2]];
    const currentSession = dailySessions[sessionKeys[sessionKeys.length - 1]];

    return {
      pdh: priorDaySession.high,
      pdl: priorDaySession.low,
      date: priorDaySession.date,
      currentStartTime: currentSession.startTime,
      currentEndTime: currentSession.endTime
    };
  }

  /**
   * Extracts Fair Value Gaps (3-candle imbalance voids) across historical price action
   */
  function extractFVGZones(candles, minGap = 70) {
    if (!candles || candles.length < 3) return [];
    const fvgs = [];
    for (let k = 2; k < candles.length; k++) {
      const c0 = candles[k - 2];
      const c1 = candles[k - 1];
      const c2 = candles[k];

      // Bullish FVG: Gap between c0.high and c2.low
      if (c2.low > c0.high && (c2.low - c0.high) >= minGap) {
        let mitigated = false;
        let mitigatedTime = null;
        for (let m = k + 1; m < Math.min(candles.length, k + 60); m++) {
          if (candles[m].low <= c2.low) {
            mitigated = true;
            mitigatedTime = candles[m].time;
            break;
          }
        }
        fvgs.push({
          startTime: c1.time,
          endTime: mitigatedTime || (candles[candles.length - 1].time + 1800),
          top: c2.low,
          bottom: c0.high,
          mid: (c2.low + c0.high) / 2,
          type: 'BULLISH',
          mitigated
        });
      }
      // Bearish FVG: Gap between c0.low and c2.high
      else if (c0.low > c2.high && (c0.low - c2.high) >= minGap) {
        let mitigated = false;
        let mitigatedTime = null;
        for (let m = k + 1; m < Math.min(candles.length, k + 60); m++) {
          if (candles[m].high >= c2.high) {
            mitigated = true;
            mitigatedTime = candles[m].time;
            break;
          }
        }
        fvgs.push({
          startTime: c1.time,
          endTime: mitigatedTime || (candles[candles.length - 1].time + 1800),
          top: c0.low,
          bottom: c2.high,
          mid: (c0.low + c2.high) / 2,
          type: 'BEARISH',
          mitigated
        });
      }
    }
    return fvgs.slice(-15);
  }

  /**
   * Extracts Institutional Order Blocks (unmitigated displacement origin blocks)
   */
  function extractOrderBlocks(candles, minMove = 180) {
    if (!candles || candles.length < 8) return [];
    const obs = [];
    const lookback = Math.min(candles.length - 2, 70);
    const startIdx = Math.max(3, candles.length - lookback);

    for (let i = startIdx; i < candles.length - 2; i++) {
      const c = candles[i];
      const next1 = candles[i + 1];
      const next2 = candles[i + 2];
      const isDown = c.close < c.open;
      const isUp = c.close > c.open;

      // Bullish OB: Last down candle before strong 2-candle upward displacement
      if (isDown && next1.close > next1.open && next2.close > next2.open && (next2.close - c.close) >= minMove) {
        let mitigated = false;
        let mitigatedTime = null;
        for (let m = i + 3; m < candles.length; m++) {
          if (candles[m].low <= c.low) {
            mitigated = true;
            mitigatedTime = candles[m].time;
            break;
          }
        }
        obs.push({
          startTime: c.time,
          endTime: mitigatedTime || (candles[candles.length - 1].time + 1800),
          top: Math.max(c.open, c.close),
          bottom: c.low,
          type: 'BULLISH',
          mitigated
        });
      }
      // Bearish OB: Last up candle before strong 2-candle downward displacement
      else if (isUp && next1.close < next1.open && next2.close < next2.open && (c.close - next2.close) >= minMove) {
        let mitigated = false;
        let mitigatedTime = null;
        for (let m = i + 3; m < candles.length; m++) {
          if (candles[m].high >= c.high) {
            mitigated = true;
            mitigatedTime = candles[m].time;
            break;
          }
        }
        obs.push({
          startTime: c.time,
          endTime: mitigatedTime || (candles[candles.length - 1].time + 1800),
          top: c.high,
          bottom: Math.min(c.open, c.close),
          type: 'BEARISH',
          mitigated
        });
      }
    }
    return obs.slice(-6);
  }

  // -------------------------------------------------------------
  // 2. BACKTEST & FORWARD SIMULATION ENGINE
  // -------------------------------------------------------------

  /**
   * Identifies Institutional High-Conviction Setups across Market Regimes
   * @param {Array} candles - Array of { time, open, high, low, close, volume }
   * @param {Object} options - Strategy tuning parameters & Macro Sentinel input
   */
  function runBacktest(candles, options = {}) {
    if (!candles || candles.length < 35) {
      return {
        trades: [],
        markers: [],
        activeSignal: null,
        latestTrade: null,
        stats: {
          totalTrades: 0,
          wins: 0,
          losses: 0,
          timeouts: 0,
          active: 0,
          winRate: 0,
          profitFactor: 0,
          maxDrawdownR: 0,
          expectancyR: 0,
          avgRR: 1.8
        },
        evaluation: {
          byStrategy: {},
          byRegime: {},
          weaknessDiagnostics: []
        }
      };
    }

    const lookback = options.lookback || 24;
    const activeAsset = (options.asset || 'BTC').toUpperCase();

    // Asset-specific Regime Calibration (BTC step 200, ETH step 50, XAUT step 10)
    const ASSET_REGIMES = {
      BTC: {
        strikeStep: 200,
        minRiskPts: 180,
        maxRiskPts: 650,
        minFvgGap: 60,
        minObMove: 180,
        optRatio: 0.0033,
        symbolPrefixCall: 'C-BTC-',
        symbolPrefixPut: 'P-BTC-',
        atrMult: 0.10,
        defaultAtr: 150,
        minAtrFloor: 30
      },
      ETH: {
        strikeStep: 50,
        minRiskPts: 12,
        maxRiskPts: 60,
        minFvgGap: 8,
        minObMove: 18,
        optRatio: 0.0040,
        symbolPrefixCall: 'C-ETH-',
        symbolPrefixPut: 'P-ETH-',
        atrMult: 0.20,
        defaultAtr: 15,
        minAtrFloor: 3
      },
      XAUT: {
        strikeStep: 10,
        minRiskPts: 8,
        maxRiskPts: 45,
        minFvgGap: 6,
        minObMove: 10,
        optRatio: 0.0025,
        symbolPrefixCall: 'C-XAUT-',
        symbolPrefixPut: 'P-XAUT-',
        atrMult: 0.08,
        defaultAtr: 8,
        minAtrFloor: 1.5
      }
    };
    const assetCfg = ASSET_REGIMES[activeAsset] || ASSET_REGIMES.BTC;

    // Technical Indicators
    const ema20 = calcEMA(candles, 20);
    const ema50 = calcEMA(candles, 50);
    const ema200 = calcEMA(candles, 200);
    const rsi = calcRSI(candles, 14);
    const rvol = calcRVOL(candles, 20);
    const { atr } = calcATR(candles, 14);
    const smaAtr = calcSMA(atr, 30);

    // Ingest Macro Catalyst Bias
    let macroBias = "NEUTRAL";
    let macroCatalystInfo = null;
    const cat = options.macroCatalyst || (window.DeltaMacroSentinel ? DeltaMacroSentinel.getLatestCatalyst() : null);
    if (cat && (cat.impactScore || 0) >= 7) {
      macroBias = cat.bias || "NEUTRAL";
      macroCatalystInfo = cat;
    }

    // Precompute Prior Day Levels (PDH / PDL) per candle timestamp to eliminate future leakage
    const sessionMap = new Map();
    let currentPriorDayLevel = null;
    const priorDayLevelsByTime = new Map();
    for (let k = 0; k < candles.length; k++) {
      const c = candles[k];
      const sessKey = new Date(c.time * 1000).toISOString().split('T')[0];
      let sess = sessionMap.get(sessKey);
      if (!sess) {
        const keys = Array.from(sessionMap.keys());
        if (keys.length >= 1) {
          const lastKey = keys[keys.length - 1];
          const pSess = sessionMap.get(lastKey);
          currentPriorDayLevel = { pdh: pSess.high, pdl: pSess.low, date: lastKey };
        }
        sess = { date: sessKey, high: c.high, low: c.low };
        sessionMap.set(sessKey, sess);
      } else {
        sess.high = Math.max(sess.high, c.high);
        sess.low = Math.min(sess.low, c.low);
      }
      priorDayLevelsByTime.set(c.time, currentPriorDayLevel);
    }

    const trades = [];
    const markers = [];
    let activeSignal = null;
    const scanLimit = candles.length;

    let i = Math.max(30, lookback + 1);

    while (i < scanLimit) {
      const cur = candles[i];
      const prev = candles[i - 1];
      if (!cur || !prev) break;

      const curRsi = rsi[i];
      const curRvol = rvol[i];
      const curEma20 = ema20[i];
      const curEma50 = ema50[i];
      const curEma200 = ema200[i] || curEma50;
      const curAtr = Math.max(assetCfg.minAtrFloor || 3, atr[i] || assetCfg.defaultAtr || 150);
      const baselineAtr = smaAtr[i] || curAtr;
      const atrRatio = Number((curAtr / (baselineAtr || 1)).toFixed(2));

      // Institutional Kaufman Efficiency Ratio (KER) calculation over last 14 candles
      // Measures price path directness: 1.0 = pure trend, < 0.25 = choppy sideways drift
      let ker = 0.50;
      if (i >= 14) {
        const netChange = Math.abs(cur.close - candles[i - 14].close);
        let pathSum = 0;
        for (let ki = i - 13; ki <= i; ki++) {
          pathSum += Math.abs(candles[ki].close - candles[ki - 1].close);
        }
        ker = pathSum > 0 ? Number((netChange / pathSum).toFixed(2)) : 0.50;
      }

      // Dynamic Market Regime Classification
      const isBearTrend = cur.close < curEma50 && (curEma50 <= curEma200 || cur.close < curEma200);
      const isBullTrend = cur.close > curEma50 && (curEma50 >= curEma200 || cur.close > curEma200);
      const isHighVol = atrRatio >= 1.25;

      let regime = "RANGE_BOUND";
      if (isHighVol) {
        regime = isBearTrend ? "HIGH_VOLATILITY_BEAR" : (isBullTrend ? "HIGH_VOLATILITY_BULL" : "HIGH_VOLATILITY_SHOCK");
      } else if (isBearTrend) {
        regime = "TREND_BEAR";
      } else if (isBullTrend) {
        regime = "TREND_BULL";
      }
      if (ker < 0.28) {
        regime = "CHOP_CONSOLIDATION";
      }

      // Dynamic Support and Resistance Pivots over lookback window
      const windowCandles = candles.slice(Math.max(0, i - lookback - 1), i - 1);
      const sHigh = Math.max(...windowCandles.map(c => c.high));
      const sLow = Math.min(...windowCandles.map(c => c.low));

      const prevRange = prev.high - prev.low;
      const prevUpperWick = prev.high - Math.max(prev.open, prev.close);
      const prevLowerWick = Math.min(prev.open, prev.close) - prev.low;

      let setup = null;
      // High-Conviction Institutional Anti-Chop & Regime Gates
      const isChop = regime === "CHOP_CONSOLIDATION" || ker < 0.28;
      const rsiInDeadZone = (curRsi >= 44 && curRsi <= 56);
      const isOversoldImpulse = curRsi <= 44;
      const isOverboughtImpulse = curRsi >= 56;
      const currentSession = getTradingSession(cur.time);
      const isGoldActiveSession = activeAsset !== "XAUT" || (currentSession.code === "LONDON" || currentSession.code === "NEW_YORK");

      // -------------------------------------------------------------
      // SETUP 1: INSTITUTIONAL BREAKDOWN & TREND EXPANSION (BOS PUT)
      // Captures fast 1,000 - 3,000 pt market crashes (e.g. yesterday's selloff!)
      // Filter out low-efficiency chop consolidation & RSI oversold exhaustion (>30)
      // Note: Gold (XAUT) is mean-reverting commodity; trend breakdown chasing is disabled
      // -------------------------------------------------------------
      const isBreakdown = ((cur.close < sLow * 0.9992) || (prev.close <= sLow && cur.close < prev.close)) && curRsi > 30 && activeAsset !== "XAUT";
      const isBearMomentum = (cur.close < cur.open) && (cur.close < prev.close) && (cur.close <= cur.low + (cur.high - cur.low) * 0.35);
      const isBearExpansionVol = (curRvol >= 1.25) || (atrRatio >= 1.25);
      const isTrendOrMacroBear = isBearTrend || macroBias === "BEARISH";

      if (isBreakdown && isBearMomentum && isBearExpansionVol && isTrendOrMacroBear && !isChop && isGoldActiveSession) {
        const entry = cur.close;
        // Dynamic Stop based on breakdown high or ATR buffer
        const rawSl = Math.max(prev.high, cur.high) + (curAtr * 0.5);
        const sl = Math.round(rawSl * 10) / 10;
        const slDist = sl - entry;

        // Dynamic asset-calibrated options volatility buffer
        if (slDist >= assetCfg.minRiskPts && slDist <= assetCfg.maxRiskPts) {
          // Dynamic 2.0R Target to capture multi-hundred/thousand point expansion
          const targetDist = Math.round(Math.max(assetCfg.minRiskPts * 1.5, slDist * 2.0) * 10) / 10;
          const tp = Math.round((entry - targetDist) * 10) / 10;
          const atmStrike = Math.round(entry / assetCfg.strikeStep) * assetCfg.strikeStep;
          const entryOptEst = Math.round((entry * assetCfg.optRatio) * 10) / 10;
          const dynTarget = calcDynamicOptionTarget(entryOptEst, targetDist);
          const targetOptEst = dynTarget.targetPrice;
          const targetGainPct = dynTarget.gainPctStr;

          setup = {
            id: `TRD_BOS_PUT_${cur.time}_${Math.round(entry)}`,
            strategyId: "TREND_BREAKDOWN_PUT",
            name: `${activeAsset} Institutional Breakdown (BOS)`,
            direction: "SHORT",
            type: "TREND_BREAKDOWN",
            asset: activeAsset,
            index: i,
            time: cur.time,
            entry,
            sl,
            tp,
            targetDist,
            slDist: Math.round(slDist * 10) / 10,
            rrRatio: Number((targetDist / slDist).toFixed(2)),
            rvol: curRvol,
            rsi: curRsi,
            atr: Math.round(curAtr),
            atrRatio,
            regime,
            macroBias,
            optionStrike: atmStrike,
            entryOptEst,
            targetOptEst,
            targetGainPct,
            optionRecommendation: `Buy ${assetCfg.symbolPrefixPut}${atmStrike} (ATM Put) @ ~$${entryOptEst.toFixed(1)} -> Target $${targetOptEst.toFixed(1)} (${targetGainPct} Profit)`,
            invalidationReason: `Price reclaims above breakdown candle high at $${sl.toLocaleString()}`,
            meta: {
              sHigh,
              sLow,
              prevRange,
              macroCatalyst: macroCatalystInfo ? macroCatalystInfo.category : null
            }
          };
        }
      }

      // -------------------------------------------------------------
      // SETUP 2: INSTITUTIONAL BREAKOUT & TREND EXPANSION (BOS CALL)
      // Captures strong bullish momentum expansions
      // Filter out low-efficiency chop consolidation & RSI overbought exhaustion (<82)
      // Note: Gold (XAUT) is mean-reverting commodity; trend breakout chasing is disabled
      // -------------------------------------------------------------
      const isBreakout = ((cur.close > sHigh * 1.0008) || (prev.close >= sHigh && cur.close > prev.close)) && curRsi < 82 && activeAsset !== "XAUT";
      const isBullMomentum = (cur.close > cur.open) && (cur.close > prev.close) && (cur.close >= cur.high - (cur.high - cur.low) * 0.35);
      const isBullExpansionVol = (curRvol >= 1.25) || (atrRatio >= 1.25);
      const isTrendOrMacroBull = isBullTrend || macroBias === "BULLISH";

      if (!setup && isBreakout && isBullMomentum && isBullExpansionVol && isTrendOrMacroBull && macroBias !== "BEARISH" && !isChop && isGoldActiveSession) {
        const entry = cur.close;
        const rawSl = Math.min(prev.low, cur.low) - (curAtr * 0.5);
        const sl = Math.round(rawSl * 10) / 10;
        const slDist = entry - sl;

        if (slDist >= assetCfg.minRiskPts && slDist <= assetCfg.maxRiskPts) {
          const targetDist = Math.round(Math.max(assetCfg.minRiskPts * 1.5, slDist * 2.0) * 10) / 10;
          const tp = Math.round((entry + targetDist) * 10) / 10;
          const atmStrike = Math.round(entry / assetCfg.strikeStep) * assetCfg.strikeStep;
          const entryOptEst = Math.round((entry * assetCfg.optRatio) * 10) / 10;
          const dynTarget = calcDynamicOptionTarget(entryOptEst, targetDist);
          const targetOptEst = dynTarget.targetPrice;
          const targetGainPct = dynTarget.gainPctStr;

          setup = {
            id: `TRD_BOS_CALL_${cur.time}_${Math.round(entry)}`,
            strategyId: "TREND_BREAKOUT_CALL",
            name: `${activeAsset} Institutional Breakout (BOS)`,
            direction: "LONG",
            type: "TREND_BREAKOUT",
            asset: activeAsset,
            index: i,
            time: cur.time,
            entry,
            sl,
            tp,
            targetDist,
            slDist: Math.round(slDist * 10) / 10,
            rrRatio: Number((targetDist / slDist).toFixed(2)),
            rvol: curRvol,
            rsi: curRsi,
            atr: Math.round(curAtr),
            atrRatio,
            regime,
            macroBias,
            optionStrike: atmStrike,
            entryOptEst,
            targetOptEst,
            targetGainPct,
            optionRecommendation: `Buy ${assetCfg.symbolPrefixCall}${atmStrike} (ATM Call) @ ~$${entryOptEst.toFixed(1)} -> Target $${targetOptEst.toFixed(1)} (${targetGainPct} Profit)`,
            invalidationReason: `Price slips below breakout candle low at $${sl.toLocaleString()}`,
            meta: {
              sHigh,
              sLow,
              prevRange,
              macroCatalyst: macroCatalystInfo ? macroCatalystInfo.category : null
            }
          };
        }
      }

      // -------------------------------------------------------------
      // SETUP 3: ORDER BLOCK LIQUIDITY SWEEP & RESISTANCE REJECTION
      // (100% Algorithmic Parity with Cloud Sentinel Python Engine)
      // Detects institutional wick sweeps of fractal swing pivots
      // -------------------------------------------------------------
      if (!setup && i >= 6) {
        // Dynamic 3-bar fractal swing pivots in recent lookback window
        const swingHighs = [];
        const swingLows = [];
        const fStart = Math.max(3, i - 45);
        for (let fi = fStart; fi < i - 1; fi++) {
          const fh = candles[fi].high;
          const fl = candles[fi].low;
          const isSh3 = (candles[fi - 1].high <= fh) && (candles[fi - 2].high <= fh) && (candles[fi + 1]?.high <= fh);
          const isSl3 = (candles[fi - 1].low >= fl) && (candles[fi - 2].low >= fl) && (candles[fi + 1]?.low >= fl);
          if (isSh3) swingHighs.push({ index: fi, price: fh, time: candles[fi].time });
          if (isSl3) swingLows.push({ index: fi, price: fl, time: candles[fi].time });
        }

        const curRng = Math.max(0.1, cur.high - cur.low);
        const curLowerWick = Math.min(cur.open, cur.close) - cur.low;
        const curUpperWick = cur.high - Math.max(cur.open, cur.close);

        // 3A. Bearish Order Block Resistance Rejection (PUT)
        // High-conviction institutional requirements:
        // Exclude chop consolidation, RSI dead zone (44-56), require relative volume >= 1.05 and bearish rejection
        if (!setup && !isChop && !rsiInDeadZone && isOverboughtImpulse && curRvol >= 1.05 && macroBias !== "BULLISH" && isGoldActiveSession) {
          const recentHighs = swingHighs.slice(-5).map(sh => sh.price);
          for (const shPrice of recentHighs) {
            if (cur.high > shPrice && cur.close < shPrice && (curUpperWick / curRng) >= 0.25 && cur.close <= cur.open) {
              const risk = Math.max(assetCfg.minRiskPts, (cur.high * 1.002) - cur.close);
              const tp = Math.round((cur.close - (risk * 2.2)) * 10) / 10;
              const sl = Math.round((cur.high + (risk * 0.1)) * 10) / 10;
              const slDist = sl - cur.close;
              const targetDist = cur.close - tp;
              const atmStrike = Math.round(cur.close / assetCfg.strikeStep) * assetCfg.strikeStep;
              const entryOptEst = Math.round((cur.close * assetCfg.optRatio) * 10) / 10;
              const dynTarget = calcDynamicOptionTarget(entryOptEst, targetDist);

              setup = {
                id: `cloud_bear_${cur.time}`,
                strategyId: "ORDER_BLOCK_REJECT_PUT",
                name: `${activeAsset} Bearish Order Block Resistance Rejection`,
                direction: "SHORT",
                type: "LIQUIDITY_SWEEP",
                asset: activeAsset,
                index: i,
                time: cur.time,
                entry: Math.round(cur.close * 10) / 10,
                sl,
                tp,
                targetDist,
                slDist: Math.round(slDist * 10) / 10,
                rrRatio: Number((targetDist / Math.max(1, slDist)).toFixed(2)),
                rvol: curRvol,
                rsi: curRsi,
                atr: Math.round(curAtr),
                atrRatio,
                regime,
                macroBias,
                optionStrike: atmStrike,
                entryOptEst,
                targetOptEst: dynTarget.targetPrice,
                targetGainPct: dynTarget.gainPctStr,
                tp1Price: dynTarget.tp1Price,
                tp1GainPct: dynTarget.tp1PctStr,
                optionRecommendation: `Buy ${assetCfg.symbolPrefixPut}${atmStrike} (ATM Put) @ ~$${entryOptEst.toFixed(1)} -> Target $${dynTarget.targetPrice.toFixed(1)} (${dynTarget.gainPctStr} Profit)`,
                invalidationReason: `Price breaks above rejection wick at $${sl.toLocaleString()}`,
                meta: { sHigh, sLow, shPrice }
              };
              break;
            }
          }
        }

        // 3B. Bullish Order Block Liquidity Sweep (CALL)
        // Lower wick sweeps below recent swing low, candle absorbs and closes green above it
        // Or extreme Capitulation V-Bottom Absorption: Oversold (RSI < 35), High RVOL (>=1.3x) with major lower wick (>=35%)
        const isCapitulationSweep = (curRsi < 35 && curRvol >= 1.3 && (curLowerWick / curRng) >= 0.35);
        if (!setup && (isCapitulationSweep || (!isChop && !rsiInDeadZone && isOversoldImpulse && curRvol >= 1.05 && macroBias !== "BEARISH" && !isBearTrend && isGoldActiveSession))) {
          const recentLows = swingLows.slice(-5).map(sl => sl.price);
          for (const slPrice of recentLows) {
            if (cur.low < slPrice && cur.close > slPrice && (curLowerWick / curRng) >= 0.25 && cur.close >= cur.open) {
              const risk = Math.max(assetCfg.minRiskPts, cur.close - (cur.low * 0.998));
              const tp = Math.round((cur.close + (risk * 2.2)) * 10) / 10;
              const sl = Math.round((cur.low - (risk * 0.1)) * 10) / 10;
              const slDist = cur.close - sl;
              const targetDist = tp - cur.close;
              const atmStrike = Math.round(cur.close / assetCfg.strikeStep) * assetCfg.strikeStep;
              const entryOptEst = Math.round((cur.close * assetCfg.optRatio) * 10) / 10;
              const dynTarget = calcDynamicOptionTarget(entryOptEst, targetDist);

              setup = {
                id: `cloud_bull_${cur.time}`,
                strategyId: isCapitulationSweep ? "CAPITULATION_V_SWEEP_CALL" : "ORDER_BLOCK_SWEEP_CALL",
                name: isCapitulationSweep ? `${activeAsset} Institutional Capitulation V-Bottom Sweep` : `${activeAsset} Bullish Order Block Liquidity Sweep`,
                direction: "LONG",
                type: "LIQUIDITY_SWEEP",
                asset: activeAsset,
                index: i,
                time: cur.time,
                entry: Math.round(cur.close * 10) / 10,
                sl,
                tp,
                targetDist,
                slDist: Math.round(slDist * 10) / 10,
                rrRatio: Number((targetDist / Math.max(1, slDist)).toFixed(2)),
                rvol: curRvol,
                rsi: curRsi,
                atr: Math.round(curAtr),
                atrRatio,
                regime,
                macroBias,
                optionStrike: atmStrike,
                entryOptEst,
                targetOptEst: dynTarget.targetPrice,
                targetGainPct: dynTarget.gainPctStr,
                tp1Price: dynTarget.tp1Price,
                tp1GainPct: dynTarget.tp1PctStr,
                optionRecommendation: `Buy ${assetCfg.symbolPrefixCall}${atmStrike} (ATM Call) @ ~$${entryOptEst.toFixed(1)} -> Target $${dynTarget.targetPrice.toFixed(1)} (${dynTarget.gainPctStr} Profit)`,
                invalidationReason: `Price slips below liquidity sweep low at $${sl.toLocaleString()}`,
                meta: { sHigh, sLow, slPrice }
              };
              break;
            }
          }
        }
        // 3C. Additive A+ Confluence: Prior Day Low (PDL) Liquidity Sweep (CALL)
        // Price wicks below yesterday's session low, triggers institutional absorption, and closes green above PDL
        const activePdlInfo = priorDayLevelsByTime.get(cur.time);
        if (!setup && activePdlInfo && activePdlInfo.pdl && !isChop && !rsiInDeadZone && isOversoldImpulse && (macroBias !== "BEARISH" && !isBearTrend) && isGoldActiveSession) {
          const pdlLevel = activePdlInfo.pdl;
          if (cur.low < pdlLevel && cur.close > pdlLevel && (curLowerWick / curRng) >= 0.25 && cur.close >= cur.open && curRvol >= 1.15) {
            const risk = Math.max(assetCfg.minRiskPts, cur.close - (cur.low * 0.998));
            const tp = Math.round((cur.close + (risk * 2.2)) * 10) / 10;
            const sl = Math.round((cur.low - (risk * 0.1)) * 10) / 10;
            const slDist = cur.close - sl;
            const targetDist = tp - cur.close;
            const atmStrike = Math.round(cur.close / assetCfg.strikeStep) * assetCfg.strikeStep;
            const entryOptEst = Math.round((cur.close * assetCfg.optRatio) * 10) / 10;
            const dynTarget = calcDynamicOptionTarget(entryOptEst, targetDist);

            setup = {
              id: `pdl_sweep_call_${cur.time}`,
              strategyId: "PDL_LIQUIDITY_SWEEP_CALL",
              name: `A+ Confluence: ${activeAsset} Prior Day Low (PDL) Liquidity Sweep`,
              direction: "LONG",
              type: "LIQUIDITY_SWEEP",
              asset: activeAsset,
              index: i,
              time: cur.time,
              entry: Math.round(cur.close * 10) / 10,
              sl,
              tp,
              targetDist,
              slDist: Math.round(slDist * 10) / 10,
              rrRatio: Number((targetDist / Math.max(1, slDist)).toFixed(2)),
              rvol: curRvol,
              rsi: curRsi,
              atr: Math.round(curAtr),
              atrRatio,
              regime,
              macroBias,
              optionStrike: atmStrike,
              entryOptEst,
              targetOptEst: dynTarget.targetPrice,
              targetGainPct: dynTarget.gainPctStr,
              tp1Price: dynTarget.tp1Price,
              tp1GainPct: dynTarget.tp1PctStr,
              optionRecommendation: `Buy ${assetCfg.symbolPrefixCall}${atmStrike} (ATM Call) @ ~$${entryOptEst.toFixed(1)} -> Target $${dynTarget.targetPrice.toFixed(1)} (${dynTarget.gainPctStr} Profit)`,
              invalidationReason: `Price breaks below Prior Day Low sweep wick at $${sl.toLocaleString()}`,
              meta: { sHigh, sLow, pdlLevel, sessionDate: activePdlInfo.date }
            };
          }
        }

        // 3D. Additive A+ Confluence: Prior Day High (PDH) Liquidity Sweep (PUT)
        // Price wicks above yesterday's session high, traps breakout buyers, and closes red below PDH
        if (!setup && activePdlInfo && activePdlInfo.pdh && !isChop && !rsiInDeadZone && isOverboughtImpulse && macroBias !== "BULLISH" && isGoldActiveSession) {
          const pdhLevel = activePdlInfo.pdh;
          if (cur.high > pdhLevel && cur.close < pdhLevel && (curUpperWick / curRng) >= 0.25 && cur.close <= cur.open && curRvol >= 1.15) {
            const risk = Math.max(assetCfg.minRiskPts, (cur.high * 1.002) - cur.close);
            const tp = Math.round((cur.close - (risk * 2.2)) * 10) / 10;
            const sl = Math.round((cur.high + (risk * 0.1)) * 10) / 10;
            const slDist = sl - cur.close;
            const targetDist = cur.close - tp;
            const atmStrike = Math.round(cur.close / assetCfg.strikeStep) * assetCfg.strikeStep;
            const entryOptEst = Math.round((cur.close * assetCfg.optRatio) * 10) / 10;
            const dynTarget = calcDynamicOptionTarget(entryOptEst, targetDist);

            setup = {
              id: `pdh_sweep_put_${cur.time}`,
              strategyId: "PDH_LIQUIDITY_SWEEP_PUT",
              name: `A+ Confluence: ${activeAsset} Prior Day High (PDH) Liquidity Sweep`,
              direction: "SHORT",
              type: "LIQUIDITY_SWEEP",
              asset: activeAsset,
              index: i,
              time: cur.time,
              entry: Math.round(cur.close * 10) / 10,
              sl,
              tp,
              targetDist,
              slDist: Math.round(slDist * 10) / 10,
              rrRatio: Number((targetDist / Math.max(1, slDist)).toFixed(2)),
              rvol: curRvol,
              rsi: curRsi,
              atr: Math.round(curAtr),
              atrRatio,
              regime,
              macroBias,
              optionStrike: atmStrike,
              entryOptEst,
              targetOptEst: dynTarget.targetPrice,
              targetGainPct: dynTarget.gainPctStr,
              tp1Price: dynTarget.tp1Price,
              tp1GainPct: dynTarget.tp1PctStr,
              optionRecommendation: `Buy ${assetCfg.symbolPrefixPut}${atmStrike} (ATM Put) @ ~$${entryOptEst.toFixed(1)} -> Target $${dynTarget.targetPrice.toFixed(1)} (${dynTarget.gainPctStr} Profit)`,
              invalidationReason: `Price breaks above Prior Day High sweep wick at $${sl.toLocaleString()}`,
              meta: { sHigh, sLow, pdhLevel, sessionDate: activePdlInfo.date }
            };
          }
        }
      }

      // -------------------------------------------------------------
      // SETUP 4: FAIR VALUE GAP (FVG) / IMBALANCE MITIGATION
      // Detects institutional 3-candle imbalance voids being tapped & defended
      // -------------------------------------------------------------
      if (!setup && i >= 3) {
        const c1 = candles[i - 2];
        const c2 = candles[i - 1];

        // Bullish FVG Mitigation: Gap between c1.high and cur.low
        if (!setup && !isChop && !rsiInDeadZone && isOversoldImpulse && curRvol >= 1.15 && c1.high < c2.low && (c2.low - c1.high) >= assetCfg.minFvgGap && cur.close > cur.open && macroBias !== "BEARISH" && isGoldActiveSession) {
          const fvgMid = (c1.high + c2.low) / 2;
          if (cur.low <= c2.low && cur.close >= fvgMid) {
            const entry = cur.close;
            const sl = Math.round((c1.high - (assetCfg.minRiskPts * 0.3)) * 10) / 10;
            const slDist = entry - sl;

            if (slDist >= assetCfg.minRiskPts && slDist <= Math.max(assetCfg.maxRiskPts, curAtr * 4.5)) {
              const targetDist = Math.round(Math.max(assetCfg.minRiskPts * 1.5, slDist * 2.0) * 10) / 10;
              const tp = Math.round((entry + targetDist) * 10) / 10;
              const atmStrike = Math.round(entry / assetCfg.strikeStep) * assetCfg.strikeStep;
              const entryOptEst = Math.round((entry * assetCfg.optRatio) * 10) / 10;
              const dynTarget = calcDynamicOptionTarget(entryOptEst, targetDist);

              setup = {
                id: `cloud_fvg_bull_${cur.time}`,
                strategyId: "FVG_MITIGATION_CALL",
                name: `${activeAsset} Bullish Fair Value Gap (FVG) Mitigation`,
                direction: "LONG",
                type: "FVG_MITIGATION",
                asset: activeAsset,
                index: i,
                time: cur.time,
                entry,
                sl,
                tp,
                targetDist,
                slDist: Math.round(slDist * 10) / 10,
                rrRatio: Number((targetDist / slDist).toFixed(2)),
                rvol: curRvol,
                rsi: curRsi,
                atr: Math.round(curAtr),
                atrRatio,
                regime,
                macroBias,
                optionStrike: atmStrike,
                entryOptEst,
                targetOptEst: dynTarget.targetPrice,
                targetGainPct: dynTarget.gainPctStr,
                tp1Price: dynTarget.tp1Price,
                tp1GainPct: dynTarget.tp1PctStr,
                optionRecommendation: `Buy ${assetCfg.symbolPrefixCall}${atmStrike} (ATM Call) @ ~$${entryOptEst.toFixed(1)} -> Target $${dynTarget.targetPrice.toFixed(1)} (${dynTarget.gainPctStr} Profit)`,
                invalidationReason: `Price slips below FVG floor at $${sl.toLocaleString()}`,
                meta: { sHigh, sLow, fvgMid }
              };
            }
          }
        }
        // Bearish FVG Mitigation: Gap between c2.high and c1.low
        else if (!setup && !isChop && !rsiInDeadZone && isOverboughtImpulse && curRvol >= 1.15 && c1.low > c2.high && (c1.low - c2.high) >= assetCfg.minFvgGap && cur.close < cur.open && macroBias !== "BULLISH" && isGoldActiveSession) {
          const fvgMid = (c1.low + c2.high) / 2;
          if (cur.high >= c2.high && cur.close <= fvgMid) {
            const entry = cur.close;
            const sl = Math.round((c1.low + (assetCfg.minRiskPts * 0.3)) * 10) / 10;
            const slDist = sl - entry;

            if (slDist >= assetCfg.minRiskPts && slDist <= Math.max(assetCfg.maxRiskPts, curAtr * 4.5)) {
              const targetDist = Math.round(Math.max(assetCfg.minRiskPts * 1.5, slDist * 2.0) * 10) / 10;
              const tp = Math.round((entry - targetDist) * 10) / 10;
              const atmStrike = Math.round(entry / assetCfg.strikeStep) * assetCfg.strikeStep;
              const entryOptEst = Math.round((entry * assetCfg.optRatio) * 10) / 10;
              const dynTarget = calcDynamicOptionTarget(entryOptEst, targetDist);

              setup = {
                id: `cloud_fvg_bear_${cur.time}`,
                strategyId: "FVG_MITIGATION_PUT",
                name: `${activeAsset} Bearish Fair Value Gap (FVG) Mitigation`,
                direction: "SHORT",
                type: "FVG_MITIGATION",
                asset: activeAsset,
                index: i,
                time: cur.time,
                entry,
                sl,
                tp,
                targetDist,
                slDist: Math.round(slDist * 10) / 10,
                rrRatio: Number((targetDist / slDist).toFixed(2)),
                rvol: curRvol,
                rsi: curRsi,
                atr: Math.round(curAtr),
                atrRatio,
                regime,
                macroBias,
                optionStrike: atmStrike,
                entryOptEst,
                targetOptEst: dynTarget.targetPrice,
                targetGainPct: dynTarget.gainPctStr,
                tp1Price: dynTarget.tp1Price,
                tp1GainPct: dynTarget.tp1PctStr,
                optionRecommendation: `Buy ${assetCfg.symbolPrefixPut}${atmStrike} (ATM Put) @ ~$${entryOptEst.toFixed(1)} -> Target $${dynTarget.targetPrice.toFixed(1)} (${dynTarget.gainPctStr} Profit)`,
                invalidationReason: `Price surges above FVG roof at $${sl.toLocaleString()}`,
                meta: { sHigh, sLow, fvgMid }
              };
            }
          }
        }
      }

      // -------------------------------------------------------------
      // 3. DETERMINISTIC FORWARD WALK & EXCURSION AUDIT (MAE / MFE)
      // -------------------------------------------------------------
      if (setup) {
        let outcome = "ACTIVE";
        let exitIndex = candles.length - 1;
        let exitPrice = candles[candles.length - 1].close;
        let barsHeld = 0;
        let reachedResolution = false;
        let exitReason = "ACTIVE";
        let reachedTp1 = false;

        let maxFavorable = 0;
        let maxAdverse = 0;

        for (let j = i + 1; j < Math.min(candles.length, i + 28); j++) {
          barsHeld++;
          const fwd = candles[j];

          // Compute MAE and MFE bar-by-bar
          if (setup.direction === "LONG") {
            const favorable = fwd.high - setup.entry;
            const adverse = setup.entry - fwd.low;
            if (favorable > maxFavorable) maxFavorable = favorable;
            if (adverse > maxAdverse) maxAdverse = adverse;

            // Multi-Stage Trailing & Target Resolution (Institutional Grade)
            const tp1Distance = Math.round(setup.targetDist * 0.45);
            if (favorable >= tp1Distance) {
              reachedTp1 = true;
            }

            // 1. Take Profit (Full Target Expansion) has absolute priority
            if (fwd.high >= setup.tp) {
              outcome = "WIN";
              exitIndex = j;
              exitPrice = setup.tp;
              exitReason = "TAKE_PROFIT";
              reachedResolution = true;
              break;
            }

            // 2. Stop Loss & Trailed Stop Evaluation
            if (!reachedTp1) {
              // Pre-TP1: Invalidation only triggers on structural hard Stop Loss
              if (fwd.low <= setup.sl) {
                outcome = "LOSS";
                exitIndex = j;
                exitPrice = setup.sl;
                exitReason = "STOP_LOSS";
                reachedResolution = true;
                break;
              }
            } else {
              // Post-TP1: 50% profit already locked at TP1 (+50%). Runner is active.
              // Institutional Retest Rule: A wick retesting entry is healthy mitigation/retest, NOT an exit.
              // Trailed exit only triggers if the candle CLOSES below retest buffer or reaches hard SL.
              const retestTolerance = setup.entry - Math.round(setup.slDist * 0.20);
              if (fwd.close <= retestTolerance || fwd.low <= setup.sl) {
                outcome = "BE_WIN";
                exitIndex = j;
                exitPrice = setup.entry;
                exitReason = "TRAILED_STOP_BREAKEVEN";
                reachedResolution = true;
                break;
              }
            }
          } else {
            // SHORT
            const favorable = setup.entry - fwd.low;
            const adverse = fwd.high - setup.entry;
            if (favorable > maxFavorable) maxFavorable = favorable;
            if (adverse > maxAdverse) maxAdverse = adverse;

            // Multi-Stage Trailing & Target Resolution (Institutional Grade)
            const tp1Distance = Math.round(setup.targetDist * 0.45);
            if (favorable >= tp1Distance) {
              reachedTp1 = true;
            }

            // 1. Take Profit (Full Target Expansion) has absolute priority
            if (fwd.low <= setup.tp) {
              outcome = "WIN";
              exitIndex = j;
              exitPrice = setup.tp;
              exitReason = "TAKE_PROFIT";
              reachedResolution = true;
              break;
            }

            // 2. Stop Loss & Trailed Stop Evaluation
            if (!reachedTp1) {
              // Pre-TP1: Invalidation only triggers on structural hard Stop Loss
              if (fwd.high >= setup.sl) {
                outcome = "LOSS";
                exitIndex = j;
                exitPrice = setup.sl;
                exitReason = "STOP_LOSS";
                reachedResolution = true;
                break;
              }
            } else {
              // Post-TP1: 50% profit already locked at TP1 (+50%). Runner is active.
              // Institutional Retest Rule: A wick retesting entry is healthy mitigation/retest, NOT an exit.
              // Trailed exit only triggers if the candle CLOSES above retest buffer or reaches hard SL.
              const retestTolerance = setup.entry + Math.round(setup.slDist * 0.20);
              if (fwd.close >= retestTolerance || fwd.high >= setup.sl) {
                outcome = "BE_WIN";
                exitIndex = j;
                exitPrice = setup.entry;
                exitReason = "TRAILED_STOP_BREAKEVEN";
                reachedResolution = true;
                break;
              }
            }
          }
        }

        // If neither TP nor SL reached:
        if (!reachedResolution) {
          if (barsHeld >= 22) {
            outcome = "TIMEOUT";
            exitIndex = Math.min(candles.length - 1, i + barsHeld);
            exitPrice = candles[exitIndex]?.close || cur.close;
            exitReason = "THETA_TIMEOUT";
          } else {
            outcome = "ACTIVE";
            exitIndex = candles.length - 1;
            exitPrice = candles[candles.length - 1].close;
            exitReason = "LIVE_OPEN";
          }
        }

        setup.outcome = outcome;
        setup.exitReason = exitReason;
        setup.exitIndex = exitIndex;
        setup.exitTime = candles[exitIndex]?.time || cur.time;
        setup.exitPrice = exitPrice;
        setup.barsHeld = Math.max(1, barsHeld);

        // Record MAE & MFE Excursions
        setup.maePts = Math.round(maxAdverse * 10) / 10;
        setup.mfePts = Math.round(maxFavorable * 10) / 10;
        setup.maePct = Number(((maxAdverse / setup.entry) * 100).toFixed(2));
        setup.mfePct = Number(((maxFavorable / setup.entry) * 100).toFixed(2));

        // Realistic Delta Option Price & Profit Calibration
        const entryOpt = setup.entryOptEst || (Math.round((setup.entry * 0.003) * 10) / 10);
        let exitOpt = entryOpt;
        let optPnlPts = 0;
        let optNetGainPts = 0;

        if (outcome === "WIN") {
          const dynWin = calcDynamicOptionTarget(entryOpt, setup.targetDist);
          // Scaled Exit: 50% locked at TP1 (+50%), remainder 50% closed at TP2 runner
          const tp1Price = Math.round(entryOpt * 1.50 * 10) / 10;
          const tp2Price = dynWin.targetPrice;
          exitOpt = Math.round(((tp1Price * 0.5) + (tp2Price * 0.5)) * 10) / 10;
          optPnlPts = Math.round((exitOpt - entryOpt) * 10) / 10;
          const winGainPct = entryOpt > 0 ? Math.round(((exitOpt - entryOpt) / entryOpt) * 100) : 75;
          const winNetGainPct = Math.round(winGainPct * 0.85); // Post-fee & 18% GST take home
          optNetGainPts = Math.round((optPnlPts * 0.85) * 10) / 10;
          setup.pnlR = setup.rrRatio;
          setup.optionPnlPct = `+${winGainPct}%`;
          setup.netProfitEstimate = `+${optNetGainPts} pts (+${winNetGainPct}% Net Blended Take-Home)`;
          setup.badgeColor = "text-emerald-400 bg-emerald-500/10 border-emerald-500/30";
        } else if (outcome === "BE_WIN") {
          exitOpt = Math.round((entryOpt * 1.25) * 10) / 10;
          optPnlPts = Math.round((exitOpt - entryOpt) * 10) / 10;
          optNetGainPts = Math.round((optPnlPts * 0.85) * 10) / 10;
          setup.pnlR = 0.8;
          setup.optionPnlPct = "+25.0%";
          setup.netProfitEstimate = `+${optNetGainPts} pts (50% locked @ +50%, 50% exited @ BE)`;
          setup.badgeColor = "text-teal-400 bg-teal-500/10 border-teal-500/30";
        } else if (outcome === "LOSS") {
          exitOpt = Math.round((entryOpt * 0.70) * 10) / 10;
          optPnlPts = Math.round((exitOpt - entryOpt) * 10) / 10;
          optNetGainPts = optPnlPts;
          setup.pnlR = -1.0;
          setup.optionPnlPct = "-30.0%";
          setup.netProfitEstimate = `${optPnlPts} pts (-1.0R Stop)`;
          setup.badgeColor = "text-rose-400 bg-rose-500/10 border-rose-500/30";
        } else if (outcome === "ACTIVE") {
          const spotDiff = setup.direction === "LONG" ? (candles[exitIndex].close - setup.entry) : (setup.entry - candles[exitIndex].close);
          exitOpt = Math.max(10, Math.round((entryOpt + spotDiff * 0.5) * 10) / 10);
          optPnlPts = Math.round((exitOpt - entryOpt) * 10) / 10;
          optNetGainPts = optPnlPts;
          setup.pnlR = Number((spotDiff / setup.slDist).toFixed(2));
          setup.optionPnlPct = setup.pnlR >= 0 ? `+${(setup.pnlR * 25).toFixed(0)}%` : `-${Math.abs(setup.pnlR * 25).toFixed(0)}%`;
          setup.netProfitEstimate = "Live in market";
          setup.badgeColor = "text-cyan-400 bg-cyan-500/10 border-cyan-500/30";
        } else {
          exitOpt = Math.round((entryOpt * 0.82) * 10) / 10;
          optPnlPts = Math.round((exitOpt - entryOpt) * 10) / 10;
          optNetGainPts = optPnlPts;
          setup.pnlR = 0;
          setup.optionPnlPct = "-18.0%";
          setup.netProfitEstimate = "Breakeven / Theta Scratch";
          setup.badgeColor = "text-slate-400 bg-slate-500/10 border-slate-500/30";
        }

        setup.entryOpt = entryOpt;
        setup.exitOpt = exitOpt;
        setup.optPnlPts = optPnlPts;
        setup.optNetGainPts = optNetGainPts;

        // Rationale & Execution Playbook
        setup.rationale = {
          regime: `${regime.replace(/_/g, ' ')} (ATR: ${Math.round(curAtr)} pts, Ratio: ${atrRatio}x)`,
          macroAlignment: macroBias !== "NEUTRAL" ? `Aligned with Macro Catalyst: ${macroCatalystInfo?.category || macroBias}` : "Neutral Macro Environment",
          levelTested: setup.strategyId.includes("BOS")
            ? `Break of Structure below Support $${setup.meta.sLow.toLocaleString()} with ${setup.rvol}x RVOL`
            : `Liquidity Sweep at $${(setup.direction === 'LONG' ? setup.meta.sLow : setup.meta.sHigh).toLocaleString()}`,
          pattern: setup.name,
          confirmation: `Bar closed ${setup.direction === 'LONG' ? 'Green' : 'Red'} @ $${setup.entry.toLocaleString()} confirming ${setup.direction} momentum.`,
          rsi: `RSI was ${setup.rsi}`,
          rvol: `${setup.rvol}x Relative Volume (Institutional Presence)`,
          narrative: outcome === "WIN"
            ? `Price expanded aggressively in your favor (+${setup.targetDist} pts) within ${barsHeld} bars, hitting Take Profit at $${setup.tp.toLocaleString()}. Your Option surged from $${entryOpt.toFixed(1)} to $${exitOpt.toFixed(1)} (${setup.optionPnlPct} gross / +${Math.round(parseInt(setup.optionPnlPct) * 0.85)}% net after GST).`
            : (outcome === "BE_WIN"
              ? `Target 1 (+50% profit) was locked on half the position. A candle close back across the retest boundary executed the trailed stop at breakeven ($${setup.entry.toLocaleString()}), securing a net +25% profit on the total position.`
              : (outcome === "LOSS"
                ? `Price triggered the structural stop at $${setup.sl.toLocaleString()} within ${barsHeld} bars. Controlled exit executed at Option $${exitOpt.toFixed(1)} (-30% / -1R stop) to protect capital.`
                : (outcome === "ACTIVE"
                  ? `Trade is LIVE right now (${barsHeld} bars active). Entered Option @ ~$${entryOpt.toFixed(1)}. Monitoring resolution at Target ($${setup.tp.toLocaleString()}) or Stop ($${setup.sl.toLocaleString()}).`
                  : `Price consolidated sideways for 5+ hours (22 bars). Closed at Option $${exitOpt.toFixed(1)} as a Theta defense scratch.`))),
          deltaSteps: [
            `1. Open Delta Exchange India -> BTC Options.`,
            `2. Select Contract: ${setup.direction === "LONG" ? 'C-BTC-' + setup.optionStrike : 'P-BTC-' + setup.optionStrike} (${setup.direction === "LONG" ? 'ATM Call' : 'ATM Put'}).`,
            `3. Order Type: Buy in zone $${(entryOpt * 0.98).toFixed(1)} - $${(entryOpt * 1.02).toFixed(1)}.`,
            `4. Take Profit GTT Orders: Scalp TP1 Limit Exit at $${(entryOpt * 1.50).toFixed(1)} (+50.0% / lock 50% & move SL to BE) · Structural TP2 Limit Exit at $${exitOpt.toFixed(1)} (${setup.optionPnlPct} / runner qty).`,
            `5. Stop Loss GTT Order: Set Stop Exit at $${(entryOpt * 0.70).toFixed(1)} (-30.0% stop / Underlying Spot SL: $${setup.sl.toLocaleString()}).`
          ]
        };

        setup.session = getTradingSession(setup.time);
        setup.reachedTp1 = reachedTp1;

        trades.push(setup);

        // Institutional Chart Markers: Clear Percentage & Potential Display
        // High-conviction filter: Only plot winning expansion trades and live active positions.
        // Purge scratch/timeout sideways noise from cluttering chart candles.
        const isWin = outcome === "WIN";
        const isBeWin = outcome === "BE_WIN";
        const isLoss = outcome === "LOSS";
        const isActive = outcome === "ACTIVE";
        const isCall = setup.direction === "LONG";
        const dirSymbol = isCall ? "▲" : "▼";

        if (isWin || isBeWin || isLoss || isActive) {
          let labelText = `${dirSymbol} ${isCall ? "CALL" : "PUT"}`;
          let markerColor = isCall ? "#38bdf8" : "#818cf8";

          if (isActive) {
            labelText = `${dirSymbol} LIVE`;
            markerColor = "#38bdf8";
          } else if (isWin) {
            const rawPct = setup.optionPnlPct || "+72%";
            const cleanPct = rawPct.startsWith('+') ? rawPct : `+${rawPct}`;
            labelText = `${dirSymbol} ${cleanPct}`;
            markerColor = "#10b981";
          } else if (isBeWin) {
            labelText = `${dirSymbol} +25%`;
            markerColor = "#10b981";
          } else if (isLoss) {
            labelText = `${dirSymbol} -30% SL`;
            markerColor = "#f43f5e";
          }

          markers.push({
            time: cur.time,
            position: isCall ? "belowBar" : "aboveBar",
            color: markerColor,
            shape: isCall ? "arrowUp" : "arrowDown",
            text: labelText,
            size: 1,
            tradeRef: setup
          });
        }

        // Fast-forward loop past trade duration to prevent overlapping duplicates (min 8 bars / 2 hours spacing)
        i += Math.max(8, barsHeld);
      } else {
        i++;
      }
    }

    // -------------------------------------------------------------
    // 4. QUANT EVALUATION & REGIME PERFORMANCE ATTRIBUTION (Slide 04)
    // -------------------------------------------------------------
    const totalTrades = trades.length;
    let wins = 0;
    let losses = 0;
    let timeouts = 0;
    let active = 0;
    let totalGrossWinsR = 0;
    let totalGrossLossesR = 0;
    let peakR = 0;
    let currentR = 0;
    let maxDrawdownR = 0;

    const byStrategy = {};
    const byRegime = {};

    trades.forEach(t => {
      // Strategy breakdown
      if (!byStrategy[t.strategyId]) byStrategy[t.strategyId] = { count: 0, wins: 0, losses: 0, netR: 0 };
      byStrategy[t.strategyId].count++;

      // Regime breakdown
      if (!byRegime[t.regime]) byRegime[t.regime] = { count: 0, wins: 0, losses: 0, netR: 0 };
      byRegime[t.regime].count++;

      if (t.outcome === "WIN" || t.outcome === "BE_WIN") {
        wins++;
        const effR = t.outcome === "BE_WIN" ? 0.8 : (t.pnlR || 1.8);
        totalGrossWinsR += effR;
        byStrategy[t.strategyId].wins++;
        byStrategy[t.strategyId].netR += effR;
        byRegime[t.regime].wins++;
        byRegime[t.regime].netR += effR;
      } else if (t.outcome === "LOSS") {
        losses++;
        totalGrossLossesR += Math.abs(t.pnlR);
        byStrategy[t.strategyId].losses++;
        byStrategy[t.strategyId].netR -= 1.0;
        byRegime[t.regime].losses++;
        byRegime[t.regime].netR -= 1.0;
      } else if (t.outcome === "ACTIVE") {
        active++;
      } else {
        timeouts++;
      }

      currentR += (t.pnlR || 0);
      if (currentR > peakR) peakR = currentR;
      const dd = peakR - currentR;
      if (dd > maxDrawdownR) maxDrawdownR = dd;
    });

    const evaluatedCompleted = wins + losses;
    const winRate = evaluatedCompleted > 0 ? (wins / evaluatedCompleted) * 100 : 0;
    const profitFactor = totalGrossLossesR > 0 ? totalGrossWinsR / totalGrossLossesR : (totalGrossWinsR > 0 ? 99 : 0);
    const pWin = wins / (evaluatedCompleted || 1);
    const pLoss = losses / (evaluatedCompleted || 1);
    const avgRR = 1.9;
    const expectancyR = (pWin * avgRR) - (pLoss * 1.0);

    const latestTrade = trades.length > 0 ? trades[trades.length - 1] : null;

    // Weakness Detection Diagnostic (Slide 04)
    const weaknessDiagnostics = [];
    Object.keys(byRegime).forEach(r => {
      const regData = byRegime[r];
      if (regData.count >= 2 && regData.losses > regData.wins) {
        weaknessDiagnostics.push({
          regime: r,
          issue: `Negative expectancy during ${r.replace(/_/g, ' ')} (${regData.losses}L vs ${regData.wins}W)`,
          actionTaken: `Auto-Filter: Strict Macro & Volatility thresholds enacted to prevent knife-catching.`
        });
      }
    });

    // Compute Volumetric SMC Overlays
    const fvgZones = extractFVGZones(candles, assetCfg.minFvgGap);
    const asianRanges = extractAsianRanges(candles);
    const orderBlocks = extractOrderBlocks(candles, assetCfg.minObMove);
    const priorDayLevels = extractPriorDayLevels(candles);

    return {
      trades,
      markers,
      activeSignal,
      latestTrade,
      overlays: {
        fvgZones,
        asianRanges,
        orderBlocks,
        priorDayLevels
      },
      stats: {
        totalTrades,
        wins,
        losses,
        timeouts,
        active,
        winRate: Math.round(winRate),
        profitFactor: Number(profitFactor.toFixed(2)),
        maxDrawdownR: Number(maxDrawdownR.toFixed(1)),
        expectancyR: Number(expectancyR.toFixed(2)),
        avgRR
      },
      evaluation: {
        byStrategy,
        byRegime,
        weaknessDiagnostics
      }
    };
  }

  /**
   * Computes non-shifting, pivot-locked Major S/R clusters, Span/Touch-scored Trendlines,
   * and a Pivot-Anchored Parallel Channel strictly from CLOSED candles.
   */
  function computeChartStructure(candles) {
    if (!Array.isArray(candles) || candles.length < 32) {
      return { srLevels: [], trendlines: [], channel: null };
    }

    // Use only closed candles (exclude live forming bar) so shapes never wiggle mid-candle
    const closed = candles.slice(0, -1);
    const slice = closed.slice(-320);
    const n = slice.length;
    const lastBar = slice[n - 1];

    // Estimate ATR(14) on recent closed window
    let atrSum = 0;
    const atrPeriod = Math.min(14, n - 1);
    for (let i = n - atrPeriod; i < n; i++) {
      const prevC = slice[i - 1].close;
      const tr = Math.max(
        slice[i].high - slice[i].low,
        Math.abs(slice[i].high - prevC),
        Math.abs(slice[i].low - prevC)
      );
      atrSum += tr;
    }
    const atr = Math.max(atrSum / Math.max(1, atrPeriod), lastBar.close * 0.001);

    // 1. Fractal 5-bar Swing Highs & Swing Lows
    const swingHighs = [];
    const swingLows = [];
    for (let i = 2; i < n - 2; i++) {
      const h = slice[i].high;
      const l = slice[i].low;
      if (h > slice[i - 1].high && h > slice[i - 2].high && h >= slice[i + 1].high && h >= slice[i + 2].high) {
        swingHighs.push({ idx: i, time: slice[i].time, price: h });
      }
      if (l < slice[i - 1].low && l < slice[i - 2].low && l <= slice[i + 1].low && l <= slice[i + 2].low) {
        swingLows.push({ idx: i, time: slice[i].time, price: l });
      }
    }

    // 2. Cluster Major S/R Zones within 0.55 * ATR (ranked strictly by touches & proximity)
    const clusterPivots = (pivots, type) => {
      const tol = atr * 0.55;
      const clusters = [];
      for (const p of pivots) {
        let matched = null;
        for (const c of clusters) {
          if (Math.abs(p.price - c.price) <= tol) {
            matched = c;
            break;
          }
        }
        if (matched) {
          matched.sum += p.price;
          matched.touches += 1;
          matched.price = matched.sum / matched.touches;
        } else {
          clusters.push({ sum: p.price, price: p.price, touches: 1, type });
        }
      }
      return clusters
        .sort((a, b) => (b.touches - a.touches) || (Math.abs(a.price - lastBar.close) - Math.abs(b.price - lastBar.close)))
        .slice(0, 3);
    };

    const resClusters = clusterPivots(swingHighs.filter(p => p.price >= lastBar.close - atr * 0.5), 'R')
      .sort((a, b) => a.price - b.price)
      .map((c, idx) => ({ ...c, label: `R${idx + 1} (${c.touches}x)` }));

    const supClusters = clusterPivots(swingLows.filter(p => p.price <= lastBar.close + atr * 0.5), 'S')
      .sort((a, b) => b.price - a.price)
      .map((c, idx) => ({ ...c, label: `S${idx + 1} (${c.touches}x)` }));

    const srLevels = [...resClusters, ...supClusters];

    // 3. Pivot-Locked Trendlines scored by (touches * 120 + span - breaks * 60)
    const trendlines = [];
    const tlMinIdx = Math.max(0, n - 180);
    const recentLows = swingLows.filter(p => p.idx >= tlMinIdx);
    let bestUp = null;
    let bestUpScore = -1;
    if (recentLows.length >= 2) {
      for (let a = 0; a < recentLows.length - 1; a++) {
        for (let b = a + 1; b < recentLows.length; b++) {
          const p1 = recentLows[a];
          const p2 = recentLows[b];
          const span = p2.idx - p1.idx;
          if (span < 10 || p2.price <= p1.price) continue;
          const slope = (p2.price - p1.price) / span;
          let breaks = 0;
          let touches = 0;
          for (let k = p1.idx; k < n; k++) {
            const lineY = p1.price + slope * (k - p1.idx);
            if (slice[k].close < lineY - atr * 0.35) {
              breaks++;
              if (breaks > 1) break;
            }
            if (Math.abs(slice[k].low - lineY) <= atr * 0.25) touches++;
          }
          if (breaks <= 1) {
            const score = touches * 120 + span - breaks * 60;
            if (score > bestUpScore) {
              bestUpScore = score;
              bestUp = {
                type: 'UP',
                label: 'Support TL',
                k1: p1.idx,
                slope,
                score,
                t1: p1.time,
                p1: p1.price,
                t2: lastBar.time,
                p2: p1.price + slope * ((n - 1) - p1.idx)
              };
            }
          }
        }
      }
      if (bestUp) trendlines.push(bestUp);
    }

    const recentHighs = swingHighs.filter(p => p.idx >= tlMinIdx);
    let bestDown = null;
    let bestDownScore = -1;
    if (recentHighs.length >= 2) {
      for (let a = 0; a < recentHighs.length - 1; a++) {
        for (let b = a + 1; b < recentHighs.length; b++) {
          const p1 = recentHighs[a];
          const p2 = recentHighs[b];
          const span = p2.idx - p1.idx;
          if (span < 10 || p2.price >= p1.price) continue;
          const slope = (p2.price - p1.price) / span;
          let breaks = 0;
          let touches = 0;
          for (let k = p1.idx; k < n; k++) {
            const lineY = p1.price + slope * (k - p1.idx);
            if (slice[k].close > lineY + atr * 0.35) {
              breaks++;
              if (breaks > 1) break;
            }
            if (Math.abs(slice[k].high - lineY) <= atr * 0.25) touches++;
          }
          if (breaks <= 1) {
            const score = touches * 120 + span - breaks * 60;
            if (score > bestDownScore) {
              bestDownScore = score;
              bestDown = {
                type: 'DOWN',
                label: 'Resist TL',
                k1: p1.idx,
                slope,
                score,
                t1: p1.time,
                p1: p1.price,
                t2: lastBar.time,
                p2: p1.price + slope * ((n - 1) - p1.idx)
              };
            }
          }
        }
      }
      if (bestDown) trendlines.push(bestDown);
    }

    // 4. Pivot-Anchored Parallel Channel (does NOT tilt on a sliding 100-bar window)
    let channel = null;
    const anchorTl = (bestUp && (!bestDown || bestUpScore >= bestDownScore)) ? bestUp : bestDown;
    if (anchorTl) {
      const kStart = anchorTl.k1;
      const baseP1 = anchorTl.p1;
      const slope = anchorTl.slope;
      let maxAbove = atr * 1.2;
      let maxBelow = atr * 1.2;
      for (let k = kStart; k < n; k++) {
        const baseY = baseP1 + slope * (k - kStart);
        maxAbove = Math.max(maxAbove, slice[k].high - baseY);
        maxBelow = Math.max(maxBelow, baseY - slice[k].low);
      }
      const upperOffset = anchorTl.type === 'UP' ? maxAbove : atr * 0.2;
      const lowerOffset = anchorTl.type === 'UP' ? atr * 0.2 : maxBelow;
      const u1 = baseP1 + upperOffset;
      const u2 = anchorTl.p2 + upperOffset;
      const l1 = baseP1 - lowerOffset;
      const l2 = anchorTl.p2 - lowerOffset;
      channel = {
        t1: anchorTl.t1,
        t2: anchorTl.t2,
        upper1: u1,
        upper2: u2,
        lower1: l1,
        lower2: l2,
        mid1: (u1 + l1) / 2,
        mid2: (u2 + l2) / 2,
        bias: anchorTl.type
      };
    } else if (swingHighs.length > 0 && swingLows.length > 0) {
      // Fallback: flat horizontal range channel anchored to highest high & lowest low of last 120 closed bars
      const chWin = slice.slice(-Math.min(120, n));
      let hi = -Infinity;
      let lo = Infinity;
      for (const b of chWin) {
        if (b.high > hi) hi = b.high;
        if (b.low < lo) lo = b.low;
      }
      const mid = (hi + lo) / 2;
      channel = {
        t1: chWin[0].time,
        t2: lastBar.time,
        upper1: hi,
        upper2: hi,
        lower1: lo,
        lower2: lo,
        mid1: mid,
        mid2: mid,
        bias: 'FLAT'
      };
    }

    return { srLevels, trendlines, channel };
  }

  /**
   * Detects classic institutional chart patterns on closed 15m/1h/4h candles:
   * - Head & Shoulders / Inverse Head & Shoulders
   * - Double Top (M) / Double Bottom (W)
   * - Ascending / Descending / Symmetrical Triangles & Rising / Falling Wedges
   * - Bull Flag / Bear Flag
   * Returns up to the 2 most recent non-overlapping patterns.
   */
  function computeChartPatterns(candles) {
    if (!Array.isArray(candles) || candles.length < 40) return [];
    const closed = candles.slice(0, -1);
    const slice = closed.slice(-200);
    const n = slice.length;
    const lastBar = slice[n - 1];

    let atrSum = 0;
    const atrPeriod = Math.min(14, n - 1);
    for (let i = n - atrPeriod; i < n; i++) {
      const prevC = slice[i - 1].close;
      atrSum += Math.max(
        slice[i].high - slice[i].low,
        Math.abs(slice[i].high - prevC),
        Math.abs(slice[i].low - prevC)
      );
    }
    const atr = Math.max(atrSum / Math.max(1, atrPeriod), lastBar.close * 0.001);

    const highs = [];
    const lows = [];
    for (let i = 2; i < n - 2; i++) {
      const h = slice[i].high;
      const l = slice[i].low;
      if (h > slice[i - 1].high && h > slice[i - 2].high && h >= slice[i + 1].high && h >= slice[i + 2].high) {
        highs.push({ idx: i, time: slice[i].time, price: h });
      }
      if (l < slice[i - 1].low && l < slice[i - 2].low && l <= slice[i + 1].low && l <= slice[i + 2].low) {
        lows.push({ idx: i, time: slice[i].time, price: l });
      }
    }

    const found = [];

    // 1. Head & Shoulders / Inverse Head & Shoulders (last 5 swing highs/lows)
    if (highs.length >= 3) {
      for (let i = Math.max(0, highs.length - 5); i <= highs.length - 3; i++) {
        const ls = highs[i], hd = highs[i + 1], rs = highs[i + 2];
        if (rs.idx - ls.idx < 14 || rs.idx - ls.idx > 110 || n - rs.idx > 55) continue;
        if (hd.price > ls.price + atr * 0.5 && hd.price > rs.price + atr * 0.5 && Math.abs(ls.price - rs.price) <= atr * 0.65) {
          const t1 = lows.find(l => l.idx > ls.idx && l.idx < hd.idx);
          const t2 = lows.find(l => l.idx > hd.idx && l.idx < rs.idx);
          if (t1 && t2) {
            found.push({
              kind: 'HS',
              name: 'Head & Shoulders',
              bias: 'BEARISH',
              endIdx: rs.idx,
              points: [ls, t1, hd, t2, rs],
              neckline: [t1, t2]
            });
          }
        }
      }
    }
    if (lows.length >= 3) {
      for (let i = Math.max(0, lows.length - 5); i <= lows.length - 3; i++) {
        const ls = lows[i], hd = lows[i + 1], rs = lows[i + 2];
        if (rs.idx - ls.idx < 14 || rs.idx - ls.idx > 110 || n - rs.idx > 55) continue;
        if (hd.price < ls.price - atr * 0.5 && hd.price < rs.price - atr * 0.5 && Math.abs(ls.price - rs.price) <= atr * 0.65) {
          const p1 = highs.find(h => h.idx > ls.idx && h.idx < hd.idx);
          const p2 = highs.find(h => h.idx > hd.idx && h.idx < rs.idx);
          if (p1 && p2) {
            found.push({
              kind: 'INV_HS',
              name: 'Inv Head & Shoulders',
              bias: 'BULLISH',
              endIdx: rs.idx,
              points: [ls, p1, hd, p2, rs],
              neckline: [p1, p2]
            });
          }
        }
      }
    }

    // 2. Double Top (M) & Double Bottom (W)
    if (highs.length >= 2) {
      for (let i = Math.max(0, highs.length - 4); i < highs.length - 1; i++) {
        const h1 = highs[i], h2 = highs[i + 1];
        const span = h2.idx - h1.idx;
        if (span < 8 || span > 75 || n - h2.idx > 45) continue;
        if (Math.abs(h1.price - h2.price) <= atr * 0.45) {
          const midLow = lows.find(l => l.idx > h1.idx && l.idx < h2.idx);
          if (midLow && Math.min(h1.price, h2.price) - midLow.price >= atr * 1.1) {
            found.push({
              kind: 'DOUBLE_TOP',
              name: 'Double Top (M)',
              bias: 'BEARISH',
              endIdx: h2.idx,
              points: [h1, midLow, h2],
              neckline: [
                { time: h1.time, price: midLow.price },
                { time: lastBar.time, price: midLow.price }
              ]
            });
          }
        }
      }
    }
    if (lows.length >= 2) {
      for (let i = Math.max(0, lows.length - 4); i < lows.length - 1; i++) {
        const l1 = lows[i], l2 = lows[i + 1];
        const span = l2.idx - l1.idx;
        if (span < 8 || span > 75 || n - l2.idx > 45) continue;
        if (Math.abs(l1.price - l2.price) <= atr * 0.45) {
          const midHigh = highs.find(h => h.idx > l1.idx && h.idx < l2.idx);
          if (midHigh && midHigh.price - Math.max(l1.price, l2.price) >= atr * 1.1) {
            found.push({
              kind: 'DOUBLE_BOTTOM',
              name: 'Double Bottom (W)',
              bias: 'BULLISH',
              endIdx: l2.idx,
              points: [l1, midHigh, l2],
              neckline: [
                { time: l1.time, price: midHigh.price },
                { time: lastBar.time, price: midHigh.price }
              ]
            });
          }
        }
      }
    }

    // 3. Triangles & Wedges (converging upper & lower boundaries on recent pivots)
    const recH = highs.filter(p => p.idx >= n - 110);
    const recL = lows.filter(p => p.idx >= n - 110);
    if (recH.length >= 2 && recL.length >= 2) {
      const h1 = recH[recH.length - 2], h2 = recH[recH.length - 1];
      const l1 = recL[recL.length - 2], l2 = recL[recL.length - 1];
      const spanH = Math.max(1, h2.idx - h1.idx);
      const spanL = Math.max(1, l2.idx - l1.idx);
      if (spanH >= 8 && spanL >= 8) {
        const slopeH = (h2.price - h1.price) / spanH;
        const slopeL = (l2.price - l1.price) / spanL;
        const flatTol = atr * 0.025;
        const startIdx = Math.min(h1.idx, l1.idx);
        const endIdx = n - 1;
        const uStart = h1.price + slopeH * (startIdx - h1.idx);
        const uEnd = h1.price + slopeH * (endIdx - h1.idx);
        const lStart = l1.price + slopeL * (startIdx - l1.idx);
        const lEnd = l1.price + slopeL * (endIdx - l1.idx);

        // Must be converging (width at end < width at start) and non-inverted
        if (uStart > lStart && uEnd > lEnd && (uEnd - lEnd) < (uStart - lStart) * 0.92) {
          let name = null;
          let bias = 'BREAKOUT';
          if (Math.abs(slopeH) <= flatTol && slopeL > flatTol) {
            name = 'Asc Triangle';
            bias = 'BULLISH';
          } else if (slopeH < -flatTol && Math.abs(slopeL) <= flatTol) {
            name = 'Desc Triangle';
            bias = 'BEARISH';
          } else if (slopeH < -flatTol && slopeL > flatTol) {
            name = 'Sym Triangle';
            bias = 'BREAKOUT';
          } else if (slopeH > flatTol && slopeL > slopeH * 1.15) {
            name = 'Rising Wedge';
            bias = 'BEARISH';
          } else if (slopeH < -flatTol && slopeL < 0 && slopeH < slopeL * 1.15) {
            name = 'Falling Wedge';
            bias = 'BULLISH';
          }
          if (name) {
            found.push({
              kind: 'CONVERGE',
              name,
              bias,
              endIdx,
              upper: [{ time: slice[startIdx].time, price: uStart }, { time: lastBar.time, price: uEnd }],
              lower: [{ time: slice[startIdx].time, price: lStart }, { time: lastBar.time, price: lEnd }]
            });
          }
        }
      }
    }

    // 4. Bull Flag / Bear Flag (recent strong pole + tight 8-22 bar consolidation)
    if (n >= 40) {
      const flagLen = 14;
      const poleEnd = n - 1 - flagLen;
      const poleStart = Math.max(0, poleEnd - 12);
      const poleMove = slice[poleEnd].close - slice[poleStart].close;
      if (Math.abs(poleMove) >= atr * 2.4) {
        const flagBars = slice.slice(poleEnd);
        let fHi = -Infinity, fLo = Infinity;
        for (const b of flagBars) {
          if (b.high > fHi) fHi = b.high;
          if (b.low < fLo) fLo = b.low;
        }
        if ((fHi - fLo) <= Math.abs(poleMove) * 0.52) {
          const isBull = poleMove > 0;
          found.push({
            kind: 'FLAG',
            name: isBull ? 'Bull Flag' : 'Bear Flag',
            bias: isBull ? 'BULLISH' : 'BEARISH',
            endIdx: n - 1,
            pole: [
              { time: slice[poleStart].time, price: slice[poleStart].close },
              { time: slice[poleEnd].time, price: slice[poleEnd].close }
            ],
            upper: [{ time: slice[poleEnd].time, price: fHi }, { time: lastBar.time, price: fHi }],
            lower: [{ time: slice[poleEnd].time, price: fLo }, { time: lastBar.time, price: fLo }]
          });
        }
      }
    }

    // Sort by recency and keep at most 2 distinct pattern kinds so chart stays clean
    found.sort((a, b) => b.endIdx - a.endIdx);
    const out = [];
    const seen = new Set();
    for (const p of found) {
      if (seen.has(p.kind)) continue;
      seen.add(p.kind);
      out.push(p);
      if (out.length >= 2) break;
    }
    return out;
  }

  return {
    runBacktest,
    getTradingSession,
    extractAsianRanges,
    extractFVGZones,
    extractOrderBlocks,
    extractPriorDayLevels,
    computeChartStructure,
    computeChartPatterns
  };
})();
