/**
 * DELTA TRADING JOURNAL - INSTITUTIONAL PAPER FUND COCKPIT (₹100,000 INR)
 * Simulates systematic execution with ₹100,000 INR starting capital.
 * Accurately tracks option Buy Price, Exit/Sell Price, and compound capital growth.
 */

window.DeltaPaperFund = (function() {
  const DEFAULT_CAPITAL = 100000; // ₹1,00,000 INR
  const STORAGE_KEY_RISK_MODEL = 'dtj_paper_risk_model_v1';
  const STORAGE_KEY_CUSTOM_CAPITAL = 'dtj_paper_custom_capital_v1';

  function getRiskModel(asset = null) {
    const key = asset ? `${STORAGE_KEY_RISK_MODEL}_${asset}` : STORAGE_KEY_RISK_MODEL;
    return localStorage.getItem(key) || 'BALANCED'; // BALANCED (25%), MODERATE (50%), COMPOUND (100%)
  }

  function getAllocPct(riskModel) {
    if (riskModel === 'COMPOUND') return 1.0;
    if (riskModel === 'MODERATE') return 0.50;
    return 0.25; // BALANCED default 25% tranche
  }

  function setRiskModel(model, asset = null) {
    const key = asset ? `${STORAGE_KEY_RISK_MODEL}_${asset}` : STORAGE_KEY_RISK_MODEL;
    localStorage.setItem(key, model);
    if (window.DeltaLiveChart && typeof DeltaLiveChart.refreshPaperUI === 'function') {
      DeltaLiveChart.refreshPaperUI();
    }
  }

  function getStartingCapital(asset = null) {
    const key = asset ? `${STORAGE_KEY_CUSTOM_CAPITAL}_${asset}` : STORAGE_KEY_CUSTOM_CAPITAL;
    const raw = localStorage.getItem(key);
    return raw ? parseFloat(raw) : DEFAULT_CAPITAL;
  }

  const lastPortfolioByAsset = {};

  function resetPortfolio(asset = null) {
    const keyCap = asset ? `${STORAGE_KEY_CUSTOM_CAPITAL}_${asset}` : STORAGE_KEY_CUSTOM_CAPITAL;
    const keyRisk = asset ? `${STORAGE_KEY_RISK_MODEL}_${asset}` : STORAGE_KEY_RISK_MODEL;
    localStorage.setItem(keyCap, DEFAULT_CAPITAL.toString());
    localStorage.setItem(keyRisk, 'BALANCED');
    if (asset && lastPortfolioByAsset[asset.toUpperCase()]) {
      delete lastPortfolioByAsset[asset.toUpperCase()];
    }
  }

  function resolveTpPrices(opt, buyPrice, exitOpt) {
    const tp1Price = (opt && opt.tp1Price > 0) ? opt.tp1Price : Math.round(buyPrice * 1.45 * 10) / 10;
    const tp2Price = (opt && opt.targetPrice > 0) ? opt.targetPrice : (exitOpt || Math.round(buyPrice * 2.00 * 10) / 10);
    return { tp1Price, tp2Price };
  }

  function getPortfolio(asset = null) {
    if (asset) {
      const key = String(asset).toUpperCase();
      if (lastPortfolioByAsset[key]) return lastPortfolioByAsset[key];
    }
    return lastRenderedPortfolio || null;
  }

  /**
   * Processes a list of trades and simulates real ₹100,000 institutional account progression for a specific asset or portfolio
   */
  function calculatePortfolio(trades, asset = null) {
    const targetAsset = asset || (trades && trades.length > 0 && trades[0].asset ? trades[0].asset : null);
    const startingCapital = getStartingCapital(targetAsset);
    const riskModel = getRiskModel(targetAsset);
    const allocPct = riskModel === 'COMPOUND' ? 1.0 : (riskModel === 'MODERATE' ? 0.50 : 0.25);

    // Strictly filter trades to the target asset if specified (unless 'ALL')
    const filteredTrades = (targetAsset && targetAsset.toUpperCase() !== 'ALL')
      ? (trades || []).filter(t => {
          if (!t) return false;
          const tAsset = (t.asset || (t.optionSymbol ? (t.optionSymbol.includes('ETH') ? 'ETH' : (t.optionSymbol.includes('XAUT') ? 'XAUT' : 'BTC')) : 'BTC')).toUpperCase();
          return tAsset === targetAsset.toUpperCase();
        })
      : (trades || []);

    if (!filteredTrades || filteredTrades.length === 0) {
      return {
        startingCapital,
        currentEquity: startingCapital,
        realizedPnlInr: 0,
        realizedPnlPct: 0,
        unrealizedPnlInr: 0,
        peakEquity: startingCapital,
        maxDrawdownInr: 0,
        maxDrawdownPct: 0,
        wins: 0,
        losses: 0,
        winRate: 0,
        riskModel,
        trades: []
      };
    }

    // Sort chronologically (oldest to newest) to model realistic sequential capital progression
    const chronoTrades = [...filteredTrades].sort((a, b) => a.time - b.time);

    let currentBalance = startingCapital;
    let peakEquity = startingCapital;
    let maxDrawdownInr = 0;
    let wins = 0;
    let losses = 0;
    let unrealizedPnlInr = 0;

    const processedTrades = chronoTrades.map(t => {
      const opt = t.realOption;
      const calculatedAtmEntry = Math.round((t.entry || 65000) * 0.0033 * 10) / 10;
      const buyPrice = (opt && opt.lockedEntryMark > 0) ? opt.lockedEntryMark : ((opt && opt.entryPrice > 0) ? opt.entryPrice : (t.optionEntryLockedMark || t.optionEntryMark || calculatedAtmEntry));
      let sellPrice = buyPrice;
      let isResolved = false;
      const isSkipped = t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped || t.isEstimation;

      // Simulated Estimation Calculation for 2-SL rule (Knowledge Gathering)
      let estOutcome = t.estOutcome || (t.entry && t.tp && t.exitPrice ? (Math.abs(t.exitPrice - t.tp) < Math.abs(t.exitPrice - t.sl) ? "WIN" : "LOSS") : (t.optionSellPrice ? (t.optionSellPrice > buyPrice ? "WIN" : "LOSS") : "WIN"));
      let estSellPrice = buyPrice;
      let estPnlPts = 0;
      let estPnlPctStr = "0.0%";
      let estNetPnlInr = 0;

      if (isSkipped) {
        if (estOutcome === "WIN") {
          const { tp1Price, tp2Price } = resolveTpPrices(opt, buyPrice, t.exitOpt);
          estSellPrice = Math.round(((tp1Price * 0.5) + (tp2Price * 0.5)) * 10) / 10;
        } else {
          estSellPrice = (opt && opt.stopPrice > 0) ? opt.stopPrice : Math.round(buyPrice * 0.7 * 10) / 10;
        }
        estPnlPts = Math.round((estSellPrice - buyPrice) * 10) / 10;
        const estPnlPct = buyPrice > 0 ? (estPnlPts / buyPrice) : 0;
        estPnlPctStr = `${estPnlPts >= 0 ? '+' : ''}${(estPnlPct * 100).toFixed(1)}%`;
        const simMarginInr = Math.round(Math.max(0, currentBalance) * allocPct);
        const simGrossInr = Math.round(simMarginInr * estPnlPct);
        const simFeeInr = simGrossInr > 0 ? Math.round(simGrossInr * 0.10) : Math.round(simMarginInr * 0.005);
        estNetPnlInr = simGrossInr - simFeeInr;
      }

      const resolvedExitOpt = (t.optionExitLockedMark && t.optionExitLockedMark > 0)
        ? t.optionExitLockedMark
        : ((t.optionSellPrice && t.optionSellPrice > 0) ? t.optionSellPrice : 0);

      if (t.outcome === "WIN") {
        // Scaled Exit: 50% booked at TP1 (+45%), remaining 50% runner closed at TP2 (structural target)
        const { tp1Price, tp2Price } = resolveTpPrices(opt, buyPrice, t.exitOpt);
        sellPrice = resolvedExitOpt > 0 ? resolvedExitOpt : Math.round(((tp1Price * 0.5) + (tp2Price * 0.5)) * 10) / 10;
        isResolved = true;
      } else if (t.outcome === "BE_WIN") {
        // Trailed Stop-Loss Simulation (50% locked at TP1, remainder exited at Breakeven)
        const { tp1Price } = resolveTpPrices(opt, buyPrice, t.exitOpt);
        sellPrice = resolvedExitOpt > 0 ? resolvedExitOpt : Math.round(((tp1Price * 0.5) + (buyPrice * 0.5)) * 10) / 10;
        isResolved = true;
      } else if (t.outcome === "LOSS") {
        sellPrice = resolvedExitOpt > 0 ? resolvedExitOpt : ((opt && opt.stopPrice > 0) ? opt.stopPrice : Math.round(buyPrice * 0.7 * 10) / 10);
        isResolved = true;
      } else if (isSkipped) {
        // 🛡️ Estimation Mode: 2 SL Daily Limit Protected (Real capital = ₹0)
        sellPrice = estSellPrice;
        isResolved = true;
      } else if (t.outcome === "TIMEOUT") {
        sellPrice = resolvedExitOpt > 0 ? resolvedExitOpt : Math.round(buyPrice * 0.90 * 10) / 10;
        isResolved = true;
      } else {
        // ACTIVE
        const isTp1Reached = !!(t.reachedTp1 || t.reached_tp1);
        const { tp1Price } = resolveTpPrices(opt, buyPrice, t.exitOpt);
        const currentLive = (opt && opt.markPrice > 0) ? opt.markPrice : ((t.markPrice && t.markPrice > 0) ? t.markPrice : buyPrice);
        if (isTp1Reached) {
          // 50% booked at TP1, 50% active runner at current live mark
          sellPrice = Math.round(((tp1Price * 0.5) + (currentLive * 0.5)) * 10) / 10;
        } else {
          sellPrice = currentLive;
        }
        isResolved = false;
      }

      const pnlPts = isSkipped ? estPnlPts : Math.round((sellPrice - buyPrice) * 10) / 10;
      const pnlPct = (buyPrice <= 0) ? 0 : (pnlPts / buyPrice);
      const pnlPctStr = isSkipped ? estPnlPctStr : `${pnlPts >= 0 ? '+' : ''}${(pnlPct * 100).toFixed(1)}%`;

      // Real Position allocation in INR for this setup (Zero capital at risk if Estimation / skipped by 2-SL rule)
      const allocatedInr = isSkipped ? 0 : Math.round(Math.max(0, currentBalance) * allocPct);

      // Delta Exchange India transaction fee + 18% GST modeling
      const grossPnlInr = isSkipped ? 0 : Math.round(allocatedInr * pnlPct);
      // Delta Exchange India transaction fee + 18% GST modeling (~10% of gross profits; 0.5% on losses)
      const feeInr = isSkipped ? 0 : (grossPnlInr > 0 ? Math.round(grossPnlInr * 0.10) : Math.round(allocatedInr * 0.005));
      const netPnlInr = isSkipped ? 0 : (grossPnlInr - feeInr);

      if (isResolved) {
        if (!isSkipped) {
          currentBalance += netPnlInr;
          if (currentBalance > peakEquity) peakEquity = currentBalance;
          const dd = peakEquity - currentBalance;
          if (dd > maxDrawdownInr) maxDrawdownInr = dd;

          if (netPnlInr > 0) wins++;
          else if (netPnlInr < 0) losses++;
        }
      } else {
        unrealizedPnlInr += netPnlInr;
      }

      return {
        ...t,
        isEstimation: isSkipped,
        estOutcome,
        estSellPrice,
        estPnlPts,
        estPnlPctStr,
        estNetPnlInr,
        buyPrice,
        sellPrice,
        pnlPts,
        pnlPct,
        pnlPctStr,
        allocatedInr,
        grossPnlInr,
        feeInr,
        netPnlInr,
        capitalAfterTrade: currentBalance,
        isResolved
      };
    });

    const totalTrades = wins + losses;
    const winRate = totalTrades > 0 ? Math.round((wins / totalTrades) * 1000) / 10 : 0;
    const realizedPnlInr = currentBalance - startingCapital;
    const realizedPnlPct = startingCapital > 0 ? Math.round((realizedPnlInr / startingCapital) * 1000) / 10 : 0;
    const maxDrawdownPct = peakEquity > 0 ? Math.round((maxDrawdownInr / peakEquity) * 1000) / 10 : 0;
    const currentEquity = currentBalance + unrealizedPnlInr;

    const result = {
      startingCapital,
      currentBalance,
      currentEquity,
      realizedPnlInr,
      realizedPnlPct,
      unrealizedPnlInr,
      peakEquity,
      maxDrawdownInr,
      maxDrawdownPct,
      wins,
      losses,
      winRate,
      riskModel,
      asset: targetAsset,
      trades: processedTrades
    };
    if (targetAsset) {
      lastPortfolioByAsset[targetAsset.toUpperCase()] = result;
    }
    lastRenderedPortfolio = result;
    return result;
  }

  let lastRenderedContainerId = null;
  let lastRenderedPortfolio = null;
  let showAllTrades = false;

  function toggleShowAllTrades() {
    showAllTrades = !showAllTrades;
    if (lastRenderedContainerId && lastRenderedPortfolio) {
      renderPaperPortfolioTab(lastRenderedContainerId, lastRenderedPortfolio);
    }
  }

  /**
   * Renders executive summary banner above the trade history table
   */
  function renderExecutiveBanner(containerId, portfolio) {
    const el = document.getElementById(containerId);
    if (!el) return;

    const isProfit = portfolio.realizedPnlInr >= 0;
    const sign = isProfit ? '+' : '';

    el.innerHTML = `
      <div class="bg-gradient-to-r from-panelDark via-brandDark to-panelDark border border-indigo-500/30 rounded-xl p-3 sm:p-3.5 space-y-2.5 shadow-md font-mono">
        <div class="flex flex-wrap justify-between items-center gap-2 border-b border-borderDark/60 pb-2">
          <div class="flex items-center gap-2">
            <div class="h-6 w-6 rounded-lg bg-indigo-500/20 text-indigo-400 flex items-center justify-center text-xs">
              <i class="fa-solid fa-wallet"></i>
            </div>
            <div>
              <span class="text-xs font-bold text-white uppercase tracking-wider">₹100,000 Institutional Paper Fund</span>
              <span class="text-[9px] text-slate-400 block font-sans">Simulating real ATM option buy/sell fills with Delta fee & GST deductions</span>
            </div>
          </div>
          <div class="flex items-center gap-2 flex-wrap">
            ${(() => {
              if (portfolio.asset && portfolio.asset.toUpperCase() !== 'ALL' && window.DeltaDB && typeof DeltaDB.getSignalTrades === 'function') {
                const allSig = DeltaDB.getSignalTrades(0) || [];
                if (allSig.length > portfolio.trades.length) {
                  const comb = calculatePortfolio(allSig, 'ALL');
                  const cSign = comb.realizedPnlInr >= 0 ? '+' : '';
                  return `<span class="text-[10px] px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/30">Combined All-Assets: <strong>₹${comb.currentEquity.toLocaleString('en-IN')}</strong> (${cSign}${comb.realizedPnlPct}%)</span>`;
                }
              }
              return '';
            })()}
            <span class="text-[10px] px-2 py-0.5 rounded bg-indigo-500/10 text-indigo-300 border border-indigo-500/30">
              Risk Sizing: <strong>${portfolio.riskModel === 'COMPOUND' ? '100% Compounding' : (portfolio.riskModel === 'MODERATE' ? '50% Moderate' : '25% Institutional')}</strong>
            </span>
            <button onclick="DeltaPaperFund.promptRiskModelChange('${portfolio.asset || ''}')" title="Cycle Risk Sizing (25% Institutional -> 50% Moderate -> 100% Compounding)" class="text-[10px] text-slate-300 hover:text-white px-2 py-1 rounded bg-panelDark hover:bg-indigo-600/30 border border-borderDark hover:border-indigo-500/50 transition-all flex items-center gap-1 active:scale-95 cursor-pointer">
              <i class="fa-solid fa-sliders text-indigo-400"></i>
              <span class="hidden sm:inline font-mono">Cycle Sizing</span>
            </button>
          </div>
        </div>

        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center">
          <div class="bg-brandDark/70 p-2 rounded-lg border border-borderDark/50">
            <span class="text-[9px] uppercase tracking-wider text-slate-400 block font-sans">Starting Capital</span>
            <span class="text-xs sm:text-sm font-bold text-slate-200">₹${portfolio.startingCapital.toLocaleString('en-IN')}</span>
          </div>

          <div class="bg-brandDark/70 p-2 rounded-lg border border-borderDark/50">
            <span class="text-[9px] uppercase tracking-wider text-slate-400 block font-sans">Current Fund Value</span>
            <span class="text-xs sm:text-sm font-bold ${isProfit ? 'text-winGreen' : 'text-lossRed'}">
              ₹${portfolio.currentEquity.toLocaleString('en-IN')}
            </span>
          </div>

          <div class="bg-brandDark/70 p-2 rounded-lg border border-borderDark/50">
            <span class="text-[9px] uppercase tracking-wider text-slate-400 block font-sans">Cumulative Net PnL</span>
            <span class="text-xs sm:text-sm font-bold ${isProfit ? 'text-winGreen' : 'text-lossRed'}">
              ${sign}₹${portfolio.realizedPnlInr.toLocaleString('en-IN')} (${sign}${portfolio.realizedPnlPct}%)
            </span>
          </div>

          <div class="bg-brandDark/70 p-2 rounded-lg border border-borderDark/50">
            <span class="text-[9px] uppercase tracking-wider text-slate-400 block font-sans">Max Drawdown</span>
            <span class="text-xs sm:text-sm font-bold text-amber-400">
              -₹${portfolio.maxDrawdownInr.toLocaleString('en-IN')} (-${portfolio.maxDrawdownPct}%)
            </span>
          </div>
        </div>
      </div>
    `;
  }

  /**
   * Renders the dedicated ₹100,000 Paper Portfolio Dashboard in Sub-Tab 4
   * Simulates full demo account growth across all trades till date.
   * Descending order (latest trade on top), scrollable container, top 5 default + Show More toggle.
   */
  function renderPaperPortfolioTab(containerId, portfolio) {
    const container = document.getElementById(containerId);
    if (!container) return;

    lastRenderedContainerId = containerId;
    lastRenderedPortfolio = portfolio;

    const isProfit = portfolio.realizedPnlInr >= 0;
    const sign = isProfit ? '+' : '';
    // Descending order: newest/latest trade at top
    const reversedTrades = [...portfolio.trades].reverse();
    const totalCount = reversedTrades.length;
    const visibleTrades = showAllTrades ? reversedTrades : reversedTrades.slice(0, 5);

    // Idea 12: Daily Loss Circuit Breaker calculation
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const todayTrades = portfolio.trades.filter(t => {
      const d = new Date(t.time * 1000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      return d === todayStr;
    });
    const todayLosses = todayTrades.filter(t => t.outcome === 'LOSS').length;
    const isCircuitBreakerTripped = todayLosses >= 2;

    // Idea 11: Daily Performance Heatmap & Calendar View aggregation
    const dailyMap = {};
    portfolio.trades.forEach(t => {
      const d = new Date(t.time * 1000);
      const dateKey = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      const displayDate = d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric', weekday: 'short' });
      if (!dailyMap[dateKey]) {
        dailyMap[dateKey] = {
          dateKey,
          displayDate,
          trades: [],
          wins: 0,
          losses: 0,
          netPnl: 0
        };
      }
      dailyMap[dateKey].trades.push(t);
      if (t.outcome === 'WIN' || t.outcome === 'BE_WIN') dailyMap[dateKey].wins++;
      else if (t.outcome === 'LOSS') dailyMap[dateKey].losses++;
      dailyMap[dateKey].netPnl += (t.netPnlInr || 0);
    });

    const dailySummaryList = Object.values(dailyMap).sort((a, b) => b.dateKey.localeCompare(a.dateKey));

    container.innerHTML = `
      <div class="space-y-4 font-mono">
        <!-- Hero Fund Performance Card -->
        <div class="bg-cardDark border border-borderDark p-4 md:p-5 rounded-2xl shadow-md space-y-4">
          <div class="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
            <div>
              <div class="flex items-center gap-2">
                <h2 class="font-bold text-base sm:text-lg text-white flex items-center gap-2">
                  <i class="fa-solid fa-wallet text-amber-400"></i> ₹100,000 Institutional Paper Fund
                </h2>
                <span class="text-[9px] px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 font-bold">DEMO ACCOUNT SIMULATION</span>
              </div>
              <p class="text-xs text-slate-400 font-sans mt-0.5">Automated paper trading demo account tracking cumulative account growth from ₹100,000 inception till date.</p>
            </div>

            <div class="flex items-center gap-2 w-full sm:w-auto justify-end flex-wrap">
              <!-- Idea 12: Circuit Breaker Status Badge -->
              ${isCircuitBreakerTripped ? `
                <span class="px-2.5 py-1 rounded-xl bg-rose-500/15 text-rose-400 border border-rose-500/30 text-xs font-bold flex items-center gap-1.5 shadow-sm">
                  <i class="fa-solid fa-shield-halved animate-pulse"></i> 🔴 CIRCUIT BREAKER ACTIVE (${todayLosses}/2 Losses)
                </span>
              ` : `
                <span class="px-2.5 py-1 rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 text-xs font-bold flex items-center gap-1.5">
                  <i class="fa-solid fa-shield-halved"></i> 🛡️ Risk Guard: 🟢 Normal (${todayLosses}/2 Limit)
                </span>
              `}
              <button onclick="DeltaPaperFund.promptRiskModelChange('${portfolio.asset || ''}')" class="px-3 py-1.5 rounded-xl bg-panelDark hover:bg-borderDark text-slate-300 text-xs font-bold transition-colors flex items-center gap-1.5 border border-borderDark">
                <i class="fa-solid fa-sliders text-indigo-400"></i> Mode: ${portfolio.riskModel}
              </button>
              <button onclick="DeltaPaperFund.resetPortfolioPrompt('${portfolio.asset || ''}')" class="px-3 py-1.5 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 text-xs font-bold transition-colors flex items-center gap-1.5">
                <i class="fa-solid fa-rotate-left"></i> Reset ₹1L
              </button>
            </div>
          </div>

          <!-- Key Quantitative Metrics Grid -->
          <div class="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div class="bg-brandDark/70 p-3.5 rounded-xl border border-borderDark">
              <span class="text-[10px] uppercase text-slate-400 block font-sans">Current Total Equity</span>
              <div class="text-xl font-bold ${isProfit ? 'text-winGreen' : 'text-lossRed'} mt-0.5">
                ₹${portfolio.currentEquity.toLocaleString('en-IN')}
              </div>
              <span class="text-[9px] text-slate-500 font-sans">Initial ₹${portfolio.startingCapital.toLocaleString('en-IN')}</span>
            </div>

            <div class="bg-brandDark/70 p-3.5 rounded-xl border border-borderDark">
              <span class="text-[10px] uppercase text-slate-400 block font-sans">Total Cumulative Net Alpha (Till Date)</span>
              <div class="text-xl font-bold ${isProfit ? 'text-winGreen' : 'text-lossRed'} mt-0.5">
                ${sign}₹${portfolio.realizedPnlInr.toLocaleString('en-IN')}
              </div>
              <span class="text-[9px] ${isProfit ? 'text-winGreen' : 'text-lossRed'} font-sans">${sign}${portfolio.realizedPnlPct}% total return</span>
            </div>

            <div class="bg-brandDark/70 p-3.5 rounded-xl border border-borderDark">
              <span class="text-[10px] uppercase text-slate-400 block font-sans">Simulated Win Rate</span>
              <div class="text-xl font-bold text-winGreen mt-0.5">
                ${portfolio.winRate}%
              </div>
              <span class="text-[9px] text-slate-500 font-sans">${portfolio.wins} Wins - ${portfolio.losses} Losses</span>
            </div>

            <div class="bg-brandDark/70 p-3.5 rounded-xl border border-borderDark">
              <span class="text-[10px] uppercase text-slate-400 block font-sans">Max Capital Drawdown</span>
              <div class="text-xl font-bold text-amber-400 mt-0.5">
                -₹${portfolio.maxDrawdownInr.toLocaleString('en-IN')}
              </div>
              <span class="text-[9px] text-slate-500 font-sans">-${portfolio.maxDrawdownPct}% from peak</span>
            </div>
          </div>

          <!-- Idea 11: Daily Performance Heatmap & Calendar View Matrix -->
          ${dailySummaryList.length > 0 ? `
            <div class="bg-brandDark/70 border border-borderDark/80 rounded-xl p-3 sm:p-3.5 space-y-2.5">
              <div class="flex justify-between items-center pb-2 border-b border-borderDark/60">
                <div class="flex items-center gap-2">
                  <i class="fa-solid fa-calendar-days text-indigo-400 text-xs"></i>
                  <span class="text-xs font-bold text-white">Daily Performance Heatmap & Growth Calendar</span>
                </div>
                <span class="text-[10px] text-slate-400 font-mono">${dailySummaryList.length} Active Trading Day${dailySummaryList.length > 1 ? 's' : ''}</span>
              </div>
              <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-2">
                ${dailySummaryList.map(day => {
                  const isGreen = day.netPnl >= 0;
                  const evaluated = day.wins + day.losses;
                  const winRate = evaluated > 0 ? Math.round((day.wins / evaluated) * 100) : 0;
                  return `
                    <div class="p-2.5 rounded-lg border ${isGreen ? 'bg-emerald-950/20 border-emerald-500/30' : 'bg-rose-950/20 border-rose-500/30'} flex flex-col justify-between">
                      <div class="flex justify-between items-center text-[10px]">
                        <span class="text-slate-300 font-bold">${day.displayDate}</span>
                        <span class="${isGreen ? 'text-emerald-400' : 'text-rose-400'} font-bold">${winRate}% WR</span>
                      </div>
                      <div class="text-sm font-bold font-mono mt-1 ${isGreen ? 'text-winGreen' : 'text-lossRed'}">
                        ${isGreen ? '+' : ''}₹${Math.round(day.netPnl).toLocaleString('en-IN')}
                      </div>
                      <div class="text-[9px] text-slate-400 font-sans mt-0.5">
                        ${day.trades.length} setup${day.trades.length > 1 ? 's' : ''} (${day.wins}W - ${day.losses}L)
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            </div>
          ` : ''}
        </div>

        <!-- Detailed Execution Ledger -->
        <div class="bg-brandDark/70 border border-borderDark rounded-xl p-3 sm:p-3.5 space-y-3">
          <div class="flex flex-wrap justify-between items-center pb-2 border-b border-borderDark/60 gap-1.5">
            <div class="flex items-center gap-1.5">
              <i class="fa-solid fa-receipt text-indigo-400 text-xs"></i>
              <span class="text-xs font-bold text-white">Institutional Demo Account Execution Ledger (Till Date)</span>
            </div>
            <div class="flex items-center gap-2">
              <span class="text-[10px] text-slate-400 font-mono">${totalCount} setups till date (showing ${visibleTrades.length})</span>
            </div>
          </div>

          <!-- Mobile Cards Stream for Paper Trades (Scrollable box: only trades inside scroll, not whole page) -->
          <div class="grid grid-cols-1 gap-2.5 md:hidden max-h-[460px] overflow-y-auto overscroll-contain pr-1 custom-scroll">
            ${visibleTrades.length === 0 ? `
              <div class="p-6 text-center rounded-xl bg-panelDark/50 border border-borderDark/60 space-y-2">
                <i class="fa-solid fa-wallet text-indigo-400 text-lg animate-pulse"></i>
                <div class="text-xs font-bold text-white">₹100,000 Paper Fund Initialized (Standby)</div>
                <p class="text-[10px] text-slate-400">Zero backtest pollution. Next live SMC setup will begin automated execution from ₹1,00,000.</p>
              </div>
            ` : visibleTrades.map(t => {
              const d = new Date(t.time * 1000);
              const timeStr = d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
              const dateStr = d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric' });
              const isCall = t.direction === 'LONG';
              const isWin = t.outcome === 'WIN';
              const isLoss = t.outcome === 'LOSS';
              const isActive = t.outcome === 'ACTIVE';

              const pnlClass = t.netPnlInr >= 0 ? 'text-winGreen' : 'text-lossRed';
              const pnlSign = t.netPnlInr >= 0 ? '+' : '';

              let outcomeBadge = "";
              if (isActive) {
                outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-cyan-500/15 text-cyan-400 border border-cyan-500/30 inline-flex items-center gap-1"><span class="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-ping"></span> LIVE</span>`;
              } else if (isWin) {
                outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 whitespace-nowrap">WIN (${t.pnlPctStr})</span>`;
              } else if (t.outcome === "BE_WIN") {
                outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-teal-500/15 text-teal-300 border border-teal-500/30 whitespace-nowrap"><i class="fa-solid fa-shield-halved mr-1"></i>BE WIN (${t.pnlPctStr})</span>`;
              } else if (isLoss) {
                outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-rose-500/15 text-rose-400 border border-rose-500/30 whitespace-nowrap">LOSS (${t.pnlPctStr})</span>`;
              } else if (t.outcome === "SKIPPED_CIRCUIT_BREAKER" || t.skipped || t.isEstimation) {
                outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-amber-500/15 text-amber-400 border border-amber-500/30 whitespace-nowrap"><i class="fa-solid fa-graduation-cap mr-1"></i>EST: ${t.pnlPctStr} (2-SL Protected)</span>`;
              } else {
                outcomeBadge = `<span class="px-2 py-0.5 rounded text-[9px] font-bold bg-slate-500/15 text-slate-400 border border-slate-500/30 whitespace-nowrap">TIMEOUT</span>`;
              }

              const contractLabel = (t.realOption && t.realOption.symbol) 
                ? t.realOption.symbol 
                : (t.optionSymbol 
                    ? t.optionSymbol 
                    : (t.optionStrike 
                        ? `${isCall ? 'C-BTC-' : 'P-BTC-'}${t.optionStrike}` 
                        : (t.entry ? `${isCall ? 'C-BTC-' : 'P-BTC-'}${Math.round(t.entry / 200) * 200}` : (isCall ? 'C-BTC-ATM' : 'P-BTC-ATM'))));

              return `
                <div class="p-3 rounded-xl bg-panelDark/90 border border-borderDark/80 hover:border-indigo-500/50 space-y-2 font-mono shadow-sm cursor-pointer transition-colors" onclick="DeltaLiveChart.openTradeDetailsModal('${t.id}')">
                  <!-- Header: Badge + Symbol + Outcome -->
                  <div class="flex items-center justify-between pb-1.5 border-b border-borderDark/40">
                    <div class="flex items-center gap-1.5 min-w-0">
                      <span class="px-2 py-0.5 rounded text-[10px] font-bold ${isCall ? 'bg-winGreen/15 text-winGreen border border-winGreen/30' : 'bg-lossRed/15 text-lossRed border border-lossRed/30'} flex items-center gap-1 shrink-0">
                        <i class="fa-solid ${isCall ? 'fa-arrow-up' : 'fa-arrow-down'} text-[9px]"></i>
                        ${isCall ? 'CALL' : 'PUT'}
                      </span>
                      ${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? '<span class="text-[9px] px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 shrink-0 font-bold">ESTIMATION</span>' : ''}
                      <span class="text-indigo-300 font-bold text-[11px] truncate" title="${contractLabel}">
                        ${contractLabel}
                      </span>
                    </div>
                    <div class="shrink-0">
                      ${outcomeBadge}
                    </div>
                  </div>

                  <!-- Subheader: IST Time + Allocated Margin -->
                  <div class="flex items-center justify-between text-[11px]">
                    <div class="text-[10px] text-slate-400 shrink-0 font-mono">
                      <i class="fa-regular fa-clock text-[9px] text-slate-500 mr-1"></i>${timeStr} IST · ${dateStr}
                    </div>
                    <div class="text-[10px] text-slate-300">
                      <span class="text-slate-500">Margin:</span> ${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? '<strong class="text-amber-400">₹0 (Estimation)</strong>' : `<strong class="text-slate-200">₹${t.allocatedInr.toLocaleString('en-IN')}</strong>`}
                    </div>
                  </div>

                  <!-- 2-Column Metrics Grid -->
                  <div class="grid grid-cols-2 gap-2 text-[11px]">
                    <div class="bg-brandDark/80 p-2 rounded-lg border border-borderDark/60 space-y-1">
                      <div class="text-[9px] uppercase tracking-wider text-slate-400 font-semibold flex items-center justify-between">
                        <span>Option Price</span>
                        <span class="${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? 'text-amber-400 font-bold' : (t.pnlPts >= 0 ? 'text-winGreen' : 'text-lossRed')}">${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? `Est: ${t.pnlPctStr}` : t.pnlPctStr}</span>
                      </div>
                      <div class="flex items-center justify-between text-[10px]">
                        <span class="text-slate-400">Buy:</span>
                        <strong class="text-white">$${t.buyPrice.toFixed(1)}</strong>
                      </div>
                      <div class="flex items-center justify-between text-[10px]">
                        <span class="text-slate-400">${isActive ? 'Live' : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? 'Est Exit' : 'Sell')}:</span>
                        <strong class="${(isWin || t.outcome === 'BE_WIN') ? 'text-winGreen' : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? 'text-amber-400' : (isLoss ? 'text-lossRed' : 'text-slate-200'))}">$${t.sellPrice.toFixed(1)}</strong>
                      </div>
                      <div class="flex items-center justify-between text-[10px] pt-1 border-t border-borderDark/40">
                        <span class="text-slate-400">Points PnL:</span>
                        <strong class="${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? 'text-amber-400' : (t.pnlPts >= 0 ? 'text-winGreen' : 'text-lossRed')}">${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? `Est: ${t.pnlPts >= 0 ? '+' : ''}${t.pnlPts.toFixed(1)} pts` : `${t.pnlPts >= 0 ? '+' : ''}${t.pnlPts.toFixed(1)} pts`}</strong>
                      </div>
                    </div>

                    <div class="bg-brandDark/80 p-2 rounded-lg border border-borderDark/60 space-y-1">
                      <div class="text-[9px] uppercase tracking-wider text-slate-400 font-semibold flex items-center justify-between">
                        <span>₹100k Impact</span>
                        <span class="text-slate-500 text-[8px]">${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? 'Excluded P&L' : `Fee ₹${t.feeInr}`}</span>
                      </div>
                      <div class="flex items-center justify-between text-[10px]">
                        <span class="text-slate-400">Net Return:</span>
                        ${isActive ? `
                          <strong class="${pnlClass} text-[10px]">${pnlSign}₹${t.netPnlInr.toLocaleString('en-IN')} (Live)</strong>
                        ` : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? `
                          <strong class="text-amber-400 text-[10px]">₹0 (Est: ${t.estNetPnlInr >= 0 ? '+' : ''}₹${Math.abs(t.estNetPnlInr || 0).toLocaleString('en-IN')})</strong>
                        ` : `
                          <strong class="${pnlClass}">${pnlSign}₹${t.netPnlInr.toLocaleString('en-IN')}</strong>
                        `)}
                      </div>
                      <div class="flex items-center justify-between text-[10px]">
                        <span class="text-slate-400">Brokerage:</span>
                        <span class="text-slate-400">${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? '₹0 (Estimation)' : `₹${t.feeInr} (incl. GST)`}</span>
                      </div>
                      <div class="flex items-center justify-between text-[10px] pt-1 border-t border-borderDark/40">
                        <span class="text-slate-400">Post-Trade:</span>
                        <strong class="text-white">₹${t.capitalAfterTrade.toLocaleString('en-IN')}</strong>
                      </div>
                    </div>
                  </div>

                  <!-- Footer: Capital Balance & Playbook Logic Button -->
                  <div class="flex items-center justify-between pt-1 border-t border-borderDark/40 text-[11px]">
                    <div>
                      <span class="text-slate-400 text-[10px]">Capital Balance:</span>
                      <strong class="text-white text-xs ml-1">₹${t.capitalAfterTrade.toLocaleString('en-IN')}</strong>
                    </div>
                    <button onclick="event.stopPropagation(); DeltaLiveChart.openTradeDetailsModal('${t.id}')" class="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-[10px] transition-colors inline-flex items-center gap-1 shadow-sm">
                      <i class="fa-solid fa-circle-info text-[9px]"></i>
                      <span>Playbook Logic &rarr;</span>
                    </button>
                  </div>
                </div>
              `;
            }).join('')}
          </div>

          <!-- Desktop Table (Scrollable box: only trades inside scroll, not whole page) -->
          <div class="hidden md:block w-full max-h-[400px] overflow-y-auto overscroll-contain pr-1 custom-scroll">
            <table class="w-full text-left text-xs font-mono table-fixed">
              <thead>
                <tr class="text-[10px] text-slate-400 uppercase border-b border-borderDark/80">
                  <th class="py-2 px-2 w-[13%]">Time (IST)</th>
                  <th class="py-2 px-2 w-[20%]">Contract / Strike</th>
                  <th class="py-2 px-2 w-[18%]">Buy &rarr; Sell Price</th>
                  <th class="py-2 px-2 w-[14%]">Allocated (₹)</th>
                  <th class="py-2 px-2 w-[14%]">Net PnL (₹)</th>
                  <th class="py-2 px-2 w-[11%]">Capital After</th>
                  <th class="py-2 px-2 text-right w-[10%]">Action</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-borderDark/40">
                ${visibleTrades.length === 0 ? `
                  <tr>
                    <td colspan="7" class="py-10 text-center">
                      <div class="flex flex-col items-center justify-center space-y-2">
                        <div class="h-10 w-10 rounded-2xl bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400 text-base shadow-sm">
                          <i class="fa-solid fa-wallet animate-pulse"></i>
                        </div>
                        <div class="text-xs font-bold text-white tracking-wide">₹100,000 Institutional Paper Fund Standby</div>
                        <p class="text-[11px] text-slate-400 max-w-sm mx-auto font-sans leading-relaxed">
                          Zero backtest pollution. When 24/7 Cloud Sentinel confirms the next live SMC setup on Delta India, paper execution will begin automatically from ₹1,00,000 inception capital.
                        </p>
                      </div>
                    </td>
                  </tr>
                ` : visibleTrades.map(t => {
                  const d = new Date(t.time * 1000);
                  const timeStr = d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
                  const dateStr = d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', month: 'short', day: 'numeric' });
                  const isCall = t.direction === 'LONG';
                  const isWin = t.outcome === 'WIN';
                  const isLoss = t.outcome === 'LOSS';
                  const isActive = t.outcome === 'ACTIVE';

                  const pnlClass = t.netPnlInr >= 0 ? 'text-winGreen' : 'text-lossRed';
                  const pnlSign = t.netPnlInr >= 0 ? '+' : '';

                  const contractLabel = (t.realOption && t.realOption.symbol) 
                    ? t.realOption.symbol 
                    : (t.optionSymbol 
                        ? t.optionSymbol 
                        : (t.optionStrike 
                            ? `${isCall ? 'C-BTC-' : 'P-BTC-'}${t.optionStrike}` 
                            : (t.entry ? `${isCall ? 'C-BTC-' : 'P-BTC-'}${Math.round(t.entry / 200) * 200}` : (isCall ? 'C-BTC-ATM' : 'P-BTC-ATM'))));

                  return `
                    <tr class="hover:bg-panelDark/60 transition-colors cursor-pointer" onclick="DeltaLiveChart.openTradeDetailsModal('${t.id}')">
                      <td class="py-2.5 px-2 text-slate-200 font-bold text-[11px] font-mono">
                        <div>${timeStr} <span class="text-[9px] text-slate-400 font-normal">IST</span></div>
                        <div class="text-[9px] text-slate-400 font-normal">${dateStr}</div>
                      </td>
                      <td class="py-2.5 px-2">
                        <div class="flex items-center gap-1 font-bold ${isCall ? 'text-winGreen' : 'text-lossRed'} text-[11px]">
                          <i class="fa-solid ${isCall ? 'fa-arrow-up' : 'fa-arrow-down'} text-[9px]"></i>
                          <span>${isCall ? 'CALL' : 'PUT'}</span>
                          ${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? '<span class="text-[8px] px-1 py-0.2 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 font-mono">ESTIMATION</span>' : ''}
                        </div>
                        <span class="text-indigo-300 font-semibold block text-[10px] truncate" title="${contractLabel}">${contractLabel}</span>
                      </td>
                      <td class="py-2.5 px-2 text-[11px]">
                        <div>Buy: <strong class="text-white">$${t.buyPrice.toFixed(1)}</strong></div>
                        <div>${isActive ? 'Live' : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? 'Est Exit' : 'Sell')}: <strong class="${(isWin || t.outcome === 'BE_WIN') ? 'text-winGreen' : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? 'text-amber-400' : (isLoss ? 'text-lossRed' : 'text-slate-200'))}">$${t.sellPrice.toFixed(1)}</strong> <span class="text-[9px] ${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? 'text-amber-400 font-semibold' : 'text-slate-400'}">(${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? `Est: ${t.pnlPctStr}` : t.pnlPctStr})</span></div>
                      </td>
                      <td class="py-2.5 px-2 text-[11px] text-slate-300">
                        ${(t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? '<span class="text-amber-400 font-bold">₹0 <span class="text-[9px] text-slate-400 font-normal block sm:inline">(Estimation)</span></span>' : `₹${t.allocatedInr.toLocaleString('en-IN')}`}
                      </td>
                      <td class="py-2.5 px-2 font-bold text-[11px] ${pnlClass}">
                        ${isActive ? `
                          <div><span class="h-1.5 w-1.5 rounded-full bg-cyan-400 animate-ping inline-block mr-1"></span>${pnlSign}₹${t.netPnlInr.toLocaleString('en-IN')}</div>
                          <div class="text-[9px] text-cyan-400 font-normal">Floating Mark</div>
                        ` : ((t.outcome === 'SKIPPED_CIRCUIT_BREAKER' || t.skipped || t.isEstimation) ? `
                          <div class="text-amber-400 font-bold">₹0 <span class="text-[9px] font-normal text-slate-400">(Excluded)</span></div>
                          <div class="text-[9px] ${t.pnlPts >= 0 ? 'text-winGreen' : 'text-lossRed'} font-normal">Est: ${t.estNetPnlInr >= 0 ? '+' : ''}₹${Math.abs(t.estNetPnlInr || 0).toLocaleString('en-IN')} (${t.pnlPctStr})</div>
                        ` : `
                          <div>${pnlSign}₹${t.netPnlInr.toLocaleString('en-IN')}</div>
                          <div class="text-[9px] text-slate-500 font-normal">Fee: ₹${t.feeInr}</div>
                        `)}
                      </td>
                      <td class="py-2.5 px-2 font-bold text-[11px] text-white">
                        ₹${t.capitalAfterTrade.toLocaleString('en-IN')}
                      </td>
                      <td class="py-2.5 px-2 text-right">
                        <button onclick="event.stopPropagation(); DeltaLiveChart.openTradeDetailsModal('${t.id}')" title="View Trade Logic & Playbook" class="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-[10px] transition-colors shadow-sm inline-flex items-center gap-1 font-mono">
                          <i class="fa-solid fa-circle-info"></i>
                          <span>Logic</span>
                        </button>
                      </td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>

          <!-- Show More / Show Less Toggle (5 Default) -->
          ${totalCount > 5 ? `
            <div class="pt-2 flex justify-center border-t border-borderDark/40">
              <button onclick="DeltaPaperFund.toggleShowAllTrades()" class="w-full sm:w-auto px-5 py-2 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 hover:text-white border border-indigo-500/40 text-xs font-bold transition-all shadow-sm flex items-center justify-center gap-2">
                <i class="fa-solid ${showAllTrades ? 'fa-chevron-up' : 'fa-plus'} text-[11px]"></i>
                <span>${showAllTrades ? 'Show Less (Top 5 Recent Trades)' : `Show More (+${totalCount - 5} Earlier Trades till date)`}</span>
              </button>
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }

  function promptRiskModelChange(asset = null) {
    const targetAsset = asset || (window.DeltaLiveChart && typeof DeltaLiveChart.getActiveAsset === 'function' ? DeltaLiveChart.getActiveAsset() : null);
    const current = getRiskModel(targetAsset);
    const next = current === 'BALANCED' ? 'MODERATE' : (current === 'MODERATE' ? 'COMPOUND' : 'BALANCED');
    setRiskModel(next, targetAsset);
  }

  function resetPortfolioPrompt(asset = null) {
    const targetAsset = asset || (window.DeltaLiveChart && typeof DeltaLiveChart.getActiveAsset === 'function' ? DeltaLiveChart.getActiveAsset() : null);
    const label = targetAsset ? `${targetAsset} ` : '';
    if (confirm(`Reset ${label}Institutional Paper Fund back to ₹100,000 INR starting capital?`)) {
      resetPortfolio(targetAsset);
      if (window.DeltaLiveChart && typeof DeltaLiveChart.refreshPaperUI === 'function') {
        DeltaLiveChart.refreshPaperUI();
      }
    }
  }

  return {
    getRiskModel,
    setRiskModel,
    getStartingCapital,
    resetPortfolio,
    getPortfolio,
    calculatePortfolio,
    renderExecutiveBanner,
    renderPaperPortfolioTab,
    toggleShowAllTrades,
    promptRiskModelChange,
    resetPortfolioPrompt
  };
})();
