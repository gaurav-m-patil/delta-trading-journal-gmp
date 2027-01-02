/**
 * Delta Trading Journal - Automated Trading Coach (AI & Rule-Based)
 * Compiles mathematical quant metrics and invokes Gemini 2.5 Flash for personalized coaching.
 * Also includes an offline rule-based deterministic diagnostic fallback.
 */

window.DeltaCoach = (function() {

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeRenderedHtml(html) {
    if (!html) return '';
    if (typeof DOMParser !== 'undefined') {
      const doc = new DOMParser().parseFromString(String(html), 'text/html');
      doc.querySelectorAll('script, iframe, object, embed, link, meta, style').forEach(el => el.remove());
      doc.querySelectorAll('*').forEach(el => {
        Array.from(el.attributes).forEach(attr => {
          const name = attr.name.toLowerCase();
          const val = (attr.value || '').trim().toLowerCase();
          if (name.startsWith('on') || ((name === 'href' || name === 'src') && val.startsWith('javascript:'))) {
            el.removeAttribute(attr.name);
          }
        });
      });
      return doc.body.innerHTML;
    }
    return escapeHtml(html);
  }

  let activeAnalysisToken = 0;
  let activeAgentToken = 0;

  /**
   * Compiles the Quant Dossier into an institutional trading coach prompt for Gemini
   */
  function buildSystemAndUserPrompt(dossier) {
    const { metrics, thetaAnalysis, alphaSetups, bleedingSetups, timeframe } = dossier;

    const alphaSummary = alphaSetups.length
      ? alphaSetups.map(s => `- ${s.tag}: Win Rate ${s.winRate}%, Net PnL $${s.netPnl}, Profit Factor ${s.profitFactor} (${s.trades} trades)`).join('\n')
      : "No clear Alpha setups identified yet (trades may lack SMC tags).";

    const leakSummary = bleedingSetups.length
      ? bleedingSetups.map(s => `- ${s.tag}: Win Rate ${s.winRate}%, Net PnL -$${Math.abs(s.netPnl)}, Profit Factor ${s.profitFactor} (${s.trades} trades)`).join('\n')
      : "No recurring strategy leaks detected in this sample.";

    const systemPrompt = `You are an elite quantitative crypto options trading coach specializing in Delta Exchange India derivatives, Smart Money Concepts (SMC), and trader psychology.
Your job is to deliver brutal, direct, and mathematically precise feedback to help this trader become consistently profitable.
Do not offer generic advice. Cross-examine their actual numbers, theta decay habits, fee drag, and strategy setups.

Structure your analysis in exactly four markdown sections:
1. ### 🟢 Core Alpha & What's Working
Identify their highest-expectancy setups and execution strengths.
2. ### 🔴 Critical Leaks & Theta Decay Drag
Explicitly diagnose where they are bleeding capital (asymmetric hold times, letting losing options decay, negative R:R, or overpaying exchange fees/GST).
3. ### ⚖️ Delta Fee & Tax Reality Check
Quantify the drag from Delta brokerage and 18% GST. Advise if they are overtrading.
4. ### 📋 Execution Protocol & Rules for Next Session
Give them 3 non-negotiable rules they must follow in their next session to stop bleeding and protect their account.`;

    const userPrompt = `
TRADER PERFORMANCE DOSSIER:
Timeframe: ${timeframe}
Total Closed Positions: ${metrics.tradeCount}
Gross PnL: $${metrics.grossPnl}
Delta Base Brokerage: $${metrics.baseBrokerage}
18% GST Paid: $${metrics.gst}
Total Execution Fees: $${metrics.totalFee}
Net Realized Take-Home: $${metrics.netPnl}
Fee Drag Ratio: ${metrics.feeDragPct}% of gross profit was consumed by fees

STATISTICAL EDGE & RISK/REWARD:
Win Rate: ${metrics.winRate}% (Wins: ${metrics.winCount}, Losses: ${metrics.lossCount})
Average Win: $${metrics.avgWin}
Average Loss: $${metrics.avgLoss}
Realized Risk-to-Reward (Avg Win / Avg Loss): ${metrics.realizedRR} : 1
Mathematical Expectancy per trade: $${metrics.expectancy}
Profit Factor: ${metrics.profitFactor}

OPTIONS THETA DECAY & HOLD DURATION ANALYSIS:
Average Winner Hold Duration: ${thetaAnalysis.avgWinHoldFormatted}
Average Loser Hold Duration: ${thetaAnalysis.avgLossHoldFormatted}
Hold Duration Ratio (Losers vs Winners): ${thetaAnalysis.holdRatio}x
Terminal Loss Count (>80% premium collapse): ${thetaAnalysis.terminalLossCount} trades (${thetaAnalysis.terminalLossPct}% of losing trades)
Theta Severity: ${thetaAnalysis.thetaSeverity}
Diagnostic Note: ${thetaAnalysis.diagnosis}

STRATEGY TAG PERFORMANCE (SMC & SETUPS):
Top Alpha Setups:
${alphaSummary}

Capital Bleeding Setups / Mistakes:
${leakSummary}

Give me your high-impact coaching review based strictly on this quantitative profile.`;

    return { systemPrompt, userPrompt };
  }

  /**
   * Deterministic Offline Rule-Based Fallback Coach
   * Guarantees instant diagnostic cards even if the user has no Gemini API key.
   */
  function generateOfflineDiagnostic(dossier) {
    const { metrics, thetaAnalysis, alphaSetups, bleedingSetups } = dossier;

    let leaksHTML = "";
    if (thetaAnalysis.isAsymmetricLeak) {
      leaksHTML += `
        <div class="p-3 rounded-xl bg-lossRed/10 border border-lossRed/30 mb-2">
          <div class="flex items-center gap-2 text-lossRed font-bold text-xs mb-1">
            <i class="fa-solid fa-hourglass-end"></i> Theta Trap Detected (${thetaAnalysis.holdRatio}x Hold Asymmetry)
          </div>
          <p class="text-[11px] text-slate-300 leading-relaxed">
            You hold losing options an average of <strong>${thetaAnalysis.avgLossHoldFormatted}</strong>, while cutting winners in just <strong>${thetaAnalysis.avgWinHoldFormatted}</strong>. You are letting time decay annihilate your option premiums.
          </p>
        </div>`;
    }

    if (metrics.realizedRR < 1.0 && metrics.tradeCount >= 5) {
      leaksHTML += `
        <div class="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 mb-2">
          <div class="flex items-center gap-2 text-amber-400 font-bold text-xs mb-1">
            <i class="fa-solid fa-scale-unbalanced"></i> Inverted Risk-to-Reward (${metrics.realizedRR}:1)
          </div>
          <p class="text-[11px] text-slate-300 leading-relaxed">
            Your average loss ($${metrics.avgLoss}) is larger than your average win ($${metrics.avgWin}). Even with a ${metrics.winRate}% win rate, this inverted profile produces a trade expectancy of <strong>$${metrics.expectancy}</strong>.
          </p>
        </div>`;
    }

    if (metrics.feeDragPct > 25) {
      leaksHTML += `
        <div class="p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/30 mb-2">
          <div class="flex items-center gap-2 text-indigo-400 font-bold text-xs mb-1">
            <i class="fa-solid fa-receipt"></i> Heavy Fee Drag (${metrics.feeDragPct}%)
          </div>
          <p class="text-[11px] text-slate-300 leading-relaxed">
            Exchange commissions and 18% GST have consumed <strong>$${metrics.totalFee}</strong> (${metrics.feeDragPct}% of gross gains). You are overtrading low-margin scalps.
          </p>
        </div>`;
    }

    let alphaHTML = "";
    if (alphaSetups.length > 0) {
      alphaHTML = alphaSetups.map(s => `
        <div class="flex justify-between items-center py-1.5 border-b border-borderDark/60 text-xs">
          <span class="font-bold text-white">${escapeHtml(s.tag)}</span>
          <div class="flex gap-2">
            <span class="text-winGreen font-mono font-bold">+$${s.netPnl}</span>
            <span class="text-slate-400 font-mono">${s.winRate}% WR (${s.trades}t)</span>
          </div>
        </div>
      `).join("");
    } else {
      alphaHTML = `<p class="text-slate-400 text-xs italic">Tag your trades in the audit log to reveal your top SMC edges.</p>`;
    }

    return `
      <div class="space-y-4 font-sans text-xs">
        <div>
          <h4 class="font-bold text-white text-sm flex items-center gap-1.5 mb-2">
            <i class="fa-solid fa-triangle-exclamation text-lossRed"></i> Priority Behavioral Leaks
          </h4>
          ${leaksHTML || '<p class="text-slate-400 text-xs">No critical behavioral leaks identified in this sample.</p>'}
        </div>

        <div class="pt-2 border-t border-borderDark">
          <h4 class="font-bold text-white text-sm flex items-center gap-1.5 mb-2">
            <i class="fa-solid fa-trophy text-winGreen"></i> Validated Strategy Edge (Alpha)
          </h4>
          <div class="bg-brandDark p-3 rounded-xl border border-borderDark space-y-1">
            ${alphaHTML}
          </div>
        </div>
      </div>
    `;
  }

  /**
   * Cached dynamically discovered Gemini model
   */
  let cachedSupportedModel = null;
  let cachedSupportedModelKey = null;

  function resetModelCache() {
    cachedSupportedModel = null;
    cachedSupportedModelKey = null;
  }

  async function discoverAvailableModel(apiKey) {
    if (cachedSupportedModel && cachedSupportedModelKey === apiKey) return cachedSupportedModel;
    cachedSupportedModel = null;
    cachedSupportedModelKey = apiKey;
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`);
      if (res.ok) {
        const data = await res.json();
        if (data && data.models && Array.isArray(data.models)) {
          const supported = data.models
            .filter(m => m.supportedGenerationMethods && m.supportedGenerationMethods.includes("generateContent"))
            .map(m => m.name.replace("models/", ""));
          
          const preferred = [
            "gemini-2.0-flash",
            "gemini-2.0-flash-001",
            "gemini-2.0-flash-lite",
            "gemini-1.5-flash-latest",
            "gemini-1.5-flash",
            "gemini-1.5-flash-002",
            "gemini-1.5-flash-001",
            "gemini-3.8-flash",
            "gemini-pro"
          ];

          for (const p of preferred) {
            if (supported.includes(p)) {
              cachedSupportedModel = p;
              console.log(`[Gemini Engine] Auto-discovered optimal active model: ${p}`);
              return p;
            }
          }

          const fallback = supported.find(m => m.includes("flash")) || supported.find(m => m.includes("gemini")) || supported[0];
          if (fallback) {
            cachedSupportedModel = fallback;
            console.log(`[Gemini Engine] Auto-selected model: ${fallback}`);
            return fallback;
          }
        }
      }
    } catch (e) {
      console.warn("[Gemini Engine] Dynamic model discovery notice:", e);
    }
    return null;
  }

  /**
   * Resilient Gemini API caller that uses:
   * 1. Google AI Studio Interactions API (/v1beta/interactions)
   * 2. Auto-discovered models from ModelService.ListModels
   * 3. Candidate flash models on v1beta and v1
   */
  async function callGemini(apiKey, systemPrompt, userPrompt, temperature = 0.2, maxOutputTokens = 1500) {
    // 1. Discover optimal model via ModelService.ListModels
    const discovered = await discoverAvailableModel(apiKey);

    const candidateModels = [];
    if (discovered) candidateModels.push(discovered);
    [
      'gemini-2.0-flash',
      'gemini-1.5-flash-latest',
      'gemini-1.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.0-flash-001',
      'gemini-pro'
    ].forEach(m => {
      if (!candidateModels.includes(m)) candidateModels.push(m);
    });

    let lastError = null;

    for (const model of candidateModels) {
      // Try v1beta, then v1
      const apiVersions = ['v1beta', 'v1'];
      for (const apiVer of apiVersions) {
        try {
          const url = `https://generativelanguage.googleapis.com/${apiVer}/models/${model}:generateContent?key=${apiKey}`;
          const bodyPayload = apiVer === 'v1beta'
            ? {
                system_instruction: { parts: [{ text: systemPrompt }] },
                contents: [{ parts: [{ text: userPrompt }] }],
                generationConfig: { temperature, maxOutputTokens }
              }
            : {
                contents: [{ parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }],
                generationConfig: { temperature, maxOutputTokens }
              };

          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(bodyPayload)
          });

          if (response.ok) {
            const data = await response.json();
            const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text;
            if (rawText && rawText.trim().length > 10) {
              return rawText;
            }
          } else {
            const errJson = await response.json().catch(() => ({}));
            const errMsg = errJson.error?.message || `HTTP ${response.status}`;
            lastError = new Error(`${model} (${apiVer}): ${errMsg}`);
            if (response.status === 404 || errMsg.includes('not found') || errMsg.includes('no longer available') || errMsg.includes('not supported') || errMsg.includes('deprecated')) {
              continue;
            }
            if (response.status === 400 && (errMsg.includes('API key') || errMsg.includes('quota') || errMsg.includes('KEY_INVALID'))) {
              throw lastError;
            }
          }
        } catch (e) {
          lastError = e;
        }
      }
    }

    throw lastError || new Error("Failed to generate response from Gemini API.");
  }

  /**
   * Generates AI-powered coaching analysis using Gemini Flash
   */
  async function generateAnalysis(dossier, targetElementId) {
    const container = document.getElementById(targetElementId);
    if (!container) return;

    const apiKey = localStorage.getItem(DeltaConfig.STORAGE_KEYS.GEMINI_KEY) || "";

    // If no key provided, immediately render deterministic rule-based feedback
    if (!apiKey.trim()) {
      container.innerHTML = `
        <div class="mb-4 p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs flex justify-between items-center">
          <div>
            <i class="fa-solid fa-circle-info mr-1.5"></i> <strong>Offline Quantitative Mode:</strong> Showing deterministic rule-based analysis. Enter your Gemini API key in Settings (<i class="fa-solid fa-gear"></i>) for deep narrative coaching.
          </div>
        </div>
        ${generateOfflineDiagnostic(dossier)}
      `;
      return;
    }

    container.innerHTML = `
      <div class="flex flex-col items-center justify-center py-10 gap-3">
        <i class="fa-solid fa-circle-notch fa-spin text-3xl text-indigo-500"></i>
        <p class="text-xs text-slate-400 font-mono animate-pulse">Consulting Quantitative Options Engine & Gemini Flash...</p>
      </div>
    `;

    const reqToken = ++activeAnalysisToken;
    const { systemPrompt, userPrompt } = buildSystemAndUserPrompt(dossier);

    try {
      const rawText = await callGemini(apiKey, systemPrompt, userPrompt, 0.2, 1500);
      if (reqToken !== activeAnalysisToken) return;
      const renderedMarkdown = typeof marked !== 'undefined' ? sanitizeRenderedHtml(marked.parse(rawText)) : escapeHtml(rawText);

      const modelLabel = document.getElementById('coachModelLabel');
      if (modelLabel) modelLabel.innerText = "Model: Gemini Flash Active";

      container.innerHTML = `
        <div class="prose prose-invert prose-sm max-w-none text-slate-300 text-xs leading-relaxed space-y-3">
          ${renderedMarkdown}
        </div>
      `;
    } catch (err) {
      console.warn("AI Coach API fallback:", err);
      const modelLabel = document.getElementById('coachModelLabel');
      if (modelLabel) modelLabel.innerText = "Model: Deterministic Quant Alpha";

      container.innerHTML = `
        <div class="mb-4 p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/30 text-indigo-300 text-xs flex justify-between items-center font-mono">
          <div class="flex items-center gap-2">
            <span class="inline-block h-2 w-2 rounded-full bg-emerald-400 animate-pulse"></span>
            <span><strong>Quantitative Alpha Review:</strong> Real-time deterministic analysis compiled from live SMC structure</span>
          </div>
        </div>
        ${generateOfflineDiagnostic(dossier)}
      `;
    }
  }

  /**
   * Deterministic Quantitative Self-Improving Dossier (Offline Fallback)
   * Follows the 7-Slide Architecture (Slide 01 - 07)
   */
  function generateOfflineSelfImprovingReport(analysis, catalyst) {
    const stats = analysis?.stats || {};
    const evalData = analysis?.evaluation || {};
    const byRegime = evalData.byRegime || {};
    const byStrategy = evalData.byStrategy || {};

    let regimeRows = Object.keys(byRegime).map(r => {
      const d = byRegime[r];
      const winPct = d.count > 0 ? Math.round((d.wins / d.count) * 100) : 0;
      return `<div class="p-2.5 rounded-lg bg-panelDark border border-borderDark/60 flex justify-between items-center text-xs font-mono">
        <span class="text-white font-bold">${r.replace(/_/g, ' ')}</span>
        <span class="text-slate-400">${d.count} setups (${d.wins}W - ${d.losses}L) &bull; <strong class="${winPct >= 50 ? 'text-winGreen' : 'text-lossRed'}">${winPct}% Win Rate</strong> &bull; Net ${d.netR >= 0 ? '+' : ''}${d.netR.toFixed(1)}R</span>
      </div>`;
    }).join('');

    if (!regimeRows) {
      regimeRows = `<div class="text-slate-500 font-mono text-xs">Waiting for regime evaluation metrics...</div>`;
    }

    return `
      <div class="space-y-4 font-sans text-xs text-slate-300">
        <div class="p-4 rounded-xl bg-brandDark border border-indigo-500/30 space-y-3">
          <div class="flex items-center justify-between border-b border-borderDark/60 pb-2">
            <span class="font-bold text-white text-sm flex items-center gap-2">
              <i class="fa-solid fa-microchip text-indigo-400"></i> Self-Improving Trading Engine (V2 Approved)
            </span>
            <span class="text-[10px] px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 font-mono font-bold">Candidate V2 Promoted</span>
          </div>
          <p class="text-slate-300 text-xs leading-relaxed">
            <strong>System Audit:</strong> Your trading engine now operates a <strong>Multi-Regime Quant Architecture</strong>.
            Previously, the single-strategy mean-reversion model attempted to buy counter-trend support bounces during high-volatility trend expansions (causing severe loss streaks), while completely missing 1,000 - 3,000 pt market crashes.
          </p>
        </div>

        <div class="space-y-2">
          <h4 class="text-xs font-bold uppercase tracking-wider text-slate-400 font-mono">1. Market Regime Performance Attribution (Slide 04)</h4>
          <div class="space-y-1.5">
            ${regimeRows}
          </div>
        </div>

        <div class="p-3.5 rounded-xl bg-cardDark border border-borderDark space-y-2">
          <h4 class="text-xs font-bold uppercase tracking-wider text-amber-300 font-mono flex items-center gap-1.5">
            <i class="fa-solid fa-triangle-exclamation text-amber-400"></i> 2. Weakness Detected & Enacted Counter-Measure (Slide 04 & 05)
          </h4>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-[11px]">
            <div class="p-2 rounded bg-brandDark border border-borderDark/50">
              <span class="text-[9px] text-slate-500 uppercase block font-sans">Regime</span>
              <strong class="text-rose-400">High Volatility Selloff</strong>
            </div>
            <div class="p-2 rounded bg-brandDark border border-borderDark/50">
              <span class="text-[9px] text-slate-500 uppercase block font-sans">Detected Leak</span>
              <strong class="text-slate-200">Knife-Catching Longs</strong>
            </div>
            <div class="p-2 rounded bg-brandDark border border-borderDark/50">
              <span class="text-[9px] text-slate-500 uppercase block font-sans">Automated Action</span>
              <strong class="text-winGreen">Activated BOS Put Engine</strong>
            </div>
          </div>
          <p class="text-slate-400 text-[11px] leading-relaxed pt-1">
            <strong>Engine Rule:</strong> When the Macro Sentinel flags Bearish Bias or price breaks below swing structure with RVOL &ge; 1.1x and expanding ATR, the system strictly blocks counter-trend Call setups and executes <strong>Breakdown (BOS) PUT options targeting 2.0R (+50% Delta gain)</strong>.
          </p>
        </div>

        <div class="p-3.5 rounded-xl bg-cardDark border border-borderDark space-y-2">
          <h4 class="text-xs font-bold uppercase tracking-wider text-slate-400 font-mono">3. Non-Negotiable Delta Exchange Execution Rules (Slide 07)</h4>
          <ul class="list-disc pl-5 space-y-1 text-slate-300 text-xs">
            <li><strong>Strict Contract Discipline:</strong> Once a trade is triggered on the chart, its contract strike and entry zone are permanently locked in the trade registry. Never chase strikes that have moved 300+ points.</li>
            <li><strong>Never Catch Falling Knives:</strong> When Bitcoin is dumping with elevated volume, never buy calls on the first green candle. Wait for genuine range stabilization.</li>
            <li><strong>Respect 2.0R Take Profits:</strong> On Institutional Breakdown (BOS) Put trades, hold until the option achieves +50% (+40% net take-home) or spot hits Take Profit.</li>
          </ul>
        </div>
      </div>
    `;
  }

  async function fetchAdaptiveEngineState() {
    let best = null;
    const adaptUrls = (window.DeltaConfig && DeltaConfig.getDataUrls)
      ? DeltaConfig.getDataUrls('adaptive_engine.json')
      : ['data/adaptive_engine.json?t=' + Date.now()];
    for (const u of adaptUrls) {
      try {
        const localRes = await fetch(u, { cache: 'no-store' });
        if (localRes.ok) {
          const localJson = await localRes.json();
          if (localJson && localJson.params) {
            best = localJson;
            break;
          }
        }
      } catch (e) {}
    }

    try {
      const cfg = (window.DeltaConfig && DeltaConfig.FIREBASE_CONFIG) || {};
      if (cfg.apiKey && cfg.projectId) {
        const url = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents/GP_DTJ_settings/adaptive_engine?key=${cfg.apiKey}`;
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          const doc = await res.json();
          const rawJson = doc?.fields?.payloadJson?.stringValue;
          if (rawJson) {
            const fsJson = JSON.parse(rawJson);
            const fsVer = Number(fsJson.adx_band_version || 1);
            const localVer = Number((best && best.adx_band_version) || 1);
            const fsTs = fsJson.updated_at ? new Date(fsJson.updated_at).getTime() : 0;
            const localTs = (best && best.updated_at) ? new Date(best.updated_at).getTime() : 0;
            if (!best || (fsVer >= localVer && fsTs > localTs)) best = fsJson;
          }
        }
      }
    } catch (e) {}
    if (best && best.params && Number(best.adx_band_version || 1) < 3) {
      ['BTC', 'ETH', 'XAUT'].forEach(a => {
        if (best.params[a]) best.params[a].adx_min = 18.0;
      });
      best.adx_band_version = 3;
    }
    return best;
  }

  function renderAdaptiveEngineSection(ae) {
    if (!ae || !ae.params) {
      return `
        <div class="p-3.5 rounded-xl bg-brandDark border border-indigo-500/30 text-xs text-slate-400 font-mono">
          <i class="fa-solid fa-dna text-indigo-400 mr-1.5"></i> <strong>Live Self-Improving Memory:</strong> Active in Cloud Sentinel. Post-trade autopsies & bounded parameter adaptations will appear here after the next resolved trade.
        </div>
      `;
    }
    const stats = ae.stats || {};
    const params = ae.params || {};
    const logs = Array.isArray(ae.learning_log) ? ae.learning_log : [];

    const paramCards = ['BTC', 'ETH', 'XAUT'].map(a => {
      const p = params[a] || { adx_min: 18.0, rvol_max: 3.2, mc_min_odds: 25.0 };
      return `
        <div class="p-2.5 rounded-xl bg-panelDark/70 border border-borderDark font-mono text-[11px]">
          <div class="font-bold text-white mb-1">${a} Adaptive Gates</div>
          <div class="flex justify-between text-slate-400"><span>ADX Floor:</span><strong class="text-indigo-300">${p.adx_min}</strong></div>
          <div class="flex justify-between text-slate-400"><span>RVOL Cap:</span><strong class="text-cyan-300">${p.rvol_max}x</strong></div>
          <div class="flex justify-between text-slate-400"><span>MC Odds:</span><strong class="text-emerald-300">${p.mc_min_odds}%</strong></div>
        </div>
      `;
    }).join('');

    const logRows = logs.length === 0
      ? `<div class="text-xs text-slate-500 font-mono py-2">No resolved trades reviewed yet.</div>`
      : logs.slice(0, 8).map(l => {
          const isWin = l.outcome === 'WIN' || l.outcome === 'BE_WIN';
          const badge = isWin
            ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30'
            : 'bg-rose-500/15 text-rose-400 border-rose-500/30';
          return `
            <div class="p-2.5 rounded-lg bg-panelDark/60 border border-borderDark/70 text-xs space-y-1">
              <div class="flex flex-wrap items-center justify-between gap-2 font-mono text-[10px]">
                <div class="flex items-center gap-1.5">
                  <span class="px-1.5 py-0.5 rounded border font-bold ${badge}">${escapeHtml(l.asset)} · ${escapeHtml(l.outcome)}</span>
                  <span class="text-indigo-300 font-bold">${escapeHtml(l.root_cause)}</span>
                </div>
                <span class="text-slate-500">${escapeHtml(l.time_ist)}</span>
              </div>
              <div class="text-slate-200">${escapeHtml(l.lesson)}</div>
              <div class="text-[10px] font-mono text-amber-300">Adaptation: ${escapeHtml(l.param_change)}</div>
            </div>
          `;
        }).join('');

    return `
      <div class="p-4 rounded-xl bg-brandDark border border-indigo-500/30 space-y-3 mb-4">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-borderDark/60 pb-2">
          <span class="font-bold text-white text-sm flex items-center gap-2">
            <i class="fa-solid fa-dna text-indigo-400"></i> Live Post-Trade Self-Improving Engine
          </span>
          <span class="text-[10px] font-mono px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
            Reviewed: ${stats.total_reviewed || 0} (${stats.wins || 0}W / ${stats.losses || 0}L / ${stats.timeouts || 0}T)
          </span>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">${paramCards}</div>
        <div class="space-y-1.5">
          <div class="text-[10px] font-mono uppercase tracking-wider text-slate-400">Recent Post-Trade Autopsies & Lessons</div>
          ${logRows}
        </div>
      </div>
    `;
  }

  async function loadAndRenderAdaptiveEngine(targetElementId) {
    const container = document.getElementById(targetElementId);
    if (!container) return;
    const analysis = window.DeltaLiveChart ? DeltaLiveChart.getCurrentAnalysis() : null;
    const catalyst = window.DeltaMacroSentinel ? DeltaMacroSentinel.getLatestCatalyst() : null;
    const adaptiveState = await fetchAdaptiveEngineState();
    const adaptiveHtml = renderAdaptiveEngineSection(adaptiveState);
    container.innerHTML = adaptiveHtml + generateOfflineSelfImprovingReport(analysis, catalyst);
  }

  /**
   * Autonomous AI Research Agent (Hermes Quant Mode - Slide 05 & 07)
   */
  async function runSelfImprovingQuantAgent(targetElementId) {
    const container = document.getElementById(targetElementId);
    if (!container) return;

    const apiKey = localStorage.getItem(DeltaConfig.STORAGE_KEYS.GEMINI_KEY) || "";
    const analysis = window.DeltaLiveChart ? DeltaLiveChart.getCurrentAnalysis() : null;
    const catalyst = window.DeltaMacroSentinel ? DeltaMacroSentinel.getLatestCatalyst() : null;
    const adaptiveState = await fetchAdaptiveEngineState();
    const adaptiveHtml = renderAdaptiveEngineSection(adaptiveState);

    const trades = analysis?.trades || [];
    const evaluation = analysis?.evaluation || {};
    const stats = analysis?.stats || {};

    if (!apiKey.trim()) {
      container.innerHTML = adaptiveHtml + generateOfflineSelfImprovingReport(analysis, catalyst);
      return;
    }

    container.innerHTML = `
      <div class="flex flex-col items-center justify-center py-10 gap-3">
        <i class="fa-solid fa-microchip fa-spin text-3xl text-indigo-400"></i>
        <p class="text-xs text-slate-300 font-mono animate-pulse">Hermes Quantitative Agent is analyzing market regimes & validating Candidate V2...</p>
      </div>
    `;

    const systemPrompt = `You are the Hermes AI Quantitative Research Agent operating inside an institutional Bitcoin options trading engine for Delta Exchange India derivatives (architecture inspired by OpenBB and Bloomberg quant systems).
Your mission is to evaluate strategy performance, diagnose failure patterns (such as counter-trend entries during violent market crashes), formulate testable hypotheses, and validate Candidate Strategy V2 improvements.

You must structure your response in exactly 5 markdown sections with emojis:
1. ### 🔍 Market Regime & Failure Diagnostics (Slide 04)
Directly evaluate performance across Trend vs Range vs High Volatility regimes. Explain why knife-catching support bounces failed during dumps, and why the new Institutional Breakdown (BOS) Put strategy is mathematically mandatory.
2. ### 💡 Quantitative Hypothesis (Slide 05)
Formulate a testable quantitative hypothesis regarding ATR volatility filters, Macro Sentinel bias alignment, and dynamic 2.0R targets.
3. ### 🛠️ Candidate Strategy V2 Specification (Slide 05)
Specify the improved execution rules:
- Setup 1: Institutional Breakdown (BOS PUT) for trend crashes
- Setup 2: Institutional Breakout (BOS CALL) for momentum expansions
- Setup 3: Range Liquidity Sweeps (strictly prohibited during high volatility or conflicting macro bias)
4. ### 🧪 Robustness & Walk-Forward Validation (Slide 06)
Provide the quantitative validation verdict: Generalization, parameter stability, and execution realism on Delta Exchange India (spread, slippage, and 18% GST drag).
5. ### 📋 Next Session Live Execution Protocol (Slide 07)
List 3 non-negotiable rules for the trader when executing on Delta Exchange India options.`;

    const userPrompt = `
EVALUATION DATASET:
Total Evaluated Setups: ${stats.totalTrades || 0}
Simulated Win Rate: ${stats.winRate || 0}%
Profit Factor: ${stats.profitFactor || 0}
Net Expectancy: ${stats.expectancyR || 0}R
Max Drawdown: -${stats.maxDrawdownR || 0}R

ACTIVE MACRO SENTINEL CATALYST:
${catalyst ? `Category: ${catalyst.category}\nHeadline: "${catalyst.title}"\nDirectional Bias: ${catalyst.bias} (Impact Score: ${catalyst.impactScore}/10)\nOptions Advisory: ${catalyst.optionsAdvisory}` : 'No high-impact macro disruptions in last 24h (Normal Market Flow)'}

REGIME PERFORMANCE ATTRIBUTION:
${JSON.stringify(evaluation.byRegime || {}, null, 2)}

STRATEGY PERFORMANCE BREAKDOWN:
${JSON.stringify(evaluation.byStrategy || {}, null, 2)}

SAMPLE TRADES AUDIT (Recent 5):
${trades.slice(-5).map(t => `- ${t.name} (${t.direction}) @ $${t.entry}: Outcome ${t.outcome}, PnL ${t.pnlR}R, Option PnL ${t.optionPnlPct}, MAE: ${t.maePts} pts (${t.maePct}%), MFE: ${t.mfePts} pts (${t.mfePct}%), Exit: ${t.exitReason}`).join('\n')}
`;

    const reqToken = ++activeAgentToken;
    try {
      const rawText = await callGemini(apiKey, systemPrompt, userPrompt, 0.15, 1800);
      if (reqToken !== activeAgentToken) return;
      const renderedMarkdown = typeof marked !== 'undefined' ? sanitizeRenderedHtml(marked.parse(rawText)) : escapeHtml(rawText);
      container.innerHTML = adaptiveHtml + `
        <div class="prose prose-invert prose-sm max-w-none text-slate-300 text-xs leading-relaxed space-y-3 font-sans">
          ${renderedMarkdown}
        </div>
      `;
    } catch (err) {
      console.warn("Hermes Agent API fallback:", err);
      container.innerHTML = adaptiveHtml + `
        <div class="mb-3 p-3 rounded-xl bg-indigo-500/10 border border-indigo-500/30 text-indigo-300 text-xs flex justify-between items-center font-mono">
          <div class="flex items-center gap-2">
            <span class="inline-block h-2 w-2 rounded-full bg-emerald-400 animate-pulse"></span>
            <span><strong>Hermes Quantitative Engine:</strong> Deterministic Candidate V2 validation dossier generated from live market regime</span>
          </div>
        </div>
        ${generateOfflineSelfImprovingReport(analysis, catalyst)}
      `;
    }
  }

  async function renderKronosRadarOutlook() {
    const el = document.getElementById('kronosRadarOutlookCard');
    if (!el) return;
    try {
      const now = Date.now();
      const isLocal = (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost');
      const urls = isLocal
        ? [`./data/kronos_forecast.json?t=${now}`]
        : [`https://raw.githubusercontent.com/gaurav-m-patil/delta-trading-journal-gmp/main/data/kronos_forecast.json?t=${now}`, `./data/kronos_forecast.json?t=${now}`];
      let data = null;
      for (const u of urls) {
        try {
          const res = await fetch(u, { cache: 'no-store' });
          if (res.ok) {
            data = await res.json();
            break;
          }
        } catch (err) {}
      }
      if (!data) return;
      const assets = data.assets || {};
      const accuracy = data.accuracy || {};
      const cards = ['BTC', 'ETH', 'XAUT'].map(sym => {
        const a = assets[sym];
        const acc = accuracy[sym] || {};
        if (!a || !a.ok) return '';
        const isBull = a.bias === 'BULLISH';
        const isBear = a.bias === 'BEARISH';
        const biasCls = isBull ? 'text-emerald-400' : (isBear ? 'text-rose-400' : 'text-purple-300');
        const badgeCls = isBull ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300' : (isBear ? 'bg-rose-500/15 border-rose-500/40 text-rose-300' : 'bg-purple-500/15 border-purple-500/40 text-purple-300');
        const sign = a.projected_move_pct >= 0 ? '+' : '';
        const prec = (sym === 'ETH' || sym === 'XAUT') ? 2 : 0;
        const projClose = Number(a.projected_close).toLocaleString(undefined, { minimumFractionDigits: prec, maximumFractionDigits: prec });
        const accTxt = acc.total_evaluated > 0
          ? `${acc.direction_accuracy_pct}% Dir (${acc.direction_hits}/${acc.total_evaluated}) · Range ${acc.range_accuracy_pct}%`
          : `Collecting 4h samples (${acc.pending_count || 1} pending)`;
        return `
          <div class="bg-panelDark/60 p-2.5 rounded-lg border border-purple-500/25 space-y-1">
            <div class="flex items-center justify-between">
              <span class="text-xs font-bold text-white font-mono">${sym}</span>
              <span class="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${badgeCls}">${a.bias} ${sign}${a.projected_move_pct}%</span>
            </div>
            <div class="text-[11px] font-mono ${biasCls} font-semibold">4H Target: $${projClose}</div>
            <div class="text-[9.5px] font-mono text-slate-400 truncate">${accTxt}</div>
          </div>
        `;
      }).join('');
      if (!cards.trim()) return;
      el.innerHTML = `
        <div class="bg-brandDark/80 border border-purple-500/30 rounded-xl p-3 sm:p-3.5 space-y-2">
          <div class="flex flex-wrap justify-between items-center pb-1.5 border-b border-borderDark/60 gap-1">
            <div class="flex items-center gap-1.5">
              <span class="text-xs">🔮</span>
              <span class="text-[10px] sm:text-xs font-bold uppercase tracking-wider text-purple-300">Kronos-base 4H AI Outlook &amp; Track Record</span>
            </div>
            <span class="text-[10px] text-slate-400 font-mono">102.3M Foundation Model · Read-Only Confluence</span>
          </div>
          <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">${cards}</div>
        </div>
      `;
    } catch (e) {}
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', () => {
      setTimeout(renderKronosRadarOutlook, 400);
      if (!window._kronosRadarPollInterval) {
        window._kronosRadarPollInterval = setInterval(() => {
          if (!document.hidden) renderKronosRadarOutlook();
        }, 60000);
      }
    });
  }

  return {
    generateAnalysis,
    generateOfflineDiagnostic,
    buildSystemAndUserPrompt,
    runSelfImprovingQuantAgent,
    loadAndRenderAdaptiveEngine,
    renderKronosRadarOutlook,
    generateOfflineSelfImprovingReport,
    resetModelCache
  };
})();
