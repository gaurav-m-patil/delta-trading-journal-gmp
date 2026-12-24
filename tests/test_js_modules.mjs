import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function loadBrowserModule(relPath, extraGlobals = {}) {
  const code = fs.readFileSync(path.join(root, relPath), 'utf8');
  const storage = new Map();
  const sandbox = {
    window: {},
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => storage.delete(k)
    },
    console,
    Math,
    Date,
    JSON,
    Array,
    Object,
    Number,
    String,
    Boolean,
    RegExp,
    Set,
    Map,
    ...extraGlobals
  };
  sandbox.window = sandbox;
  vm.runInNewContext(code, sandbox, { filename: relPath });
  return sandbox;
}

// 1. Syntax check all JS files
const jsFiles = [
  'js/utils.js',
  'js/config.js',
  'js/db.js',
  'js/app.js',
  'js/chart-engine.js',
  'js/smc-strategy.js',
  'js/macro-sentinel.js',
  'js/paper-fund.js',
  'js/quant.js',
  'js/coach.js',
  'js/pro-features.js',
  'scripts/server.js',
  'sw.js'
];
for (const file of jsFiles) {
  const code = fs.readFileSync(path.join(root, file), 'utf8');
  new vm.Script(code, { filename: file });
}
console.log(`PASS: Syntax verified for ${jsFiles.length} JS files`);

// 2. Test DeltaQuant (maxDrawdown, null guard, unified thresholds)
const quantCtx = loadBrowserModule('js/quant.js');
const emptyMetrics = quantCtx.DeltaQuant.calculateMetrics([]);
assert.strictEqual(emptyMetrics.maxDrawdown, 0);

const sampleTrades = [
  { closeTimeMs: 1000, gross_pnl: 110, net_pnl: 100, total_fee: 10, base_brokerage: 8.47, gst: 1.53 },
  { closeTimeMs: 2000, gross_pnl: -50, net_pnl: -60, total_fee: 10, base_brokerage: 8.47, gst: 1.53 },
  { closeTimeMs: 3000, gross_pnl: -40, net_pnl: -50, total_fee: 10, base_brokerage: 8.47, gst: 1.53 },
  { closeTimeMs: 4000, gross_pnl: 210, net_pnl: 200, total_fee: 10, base_brokerage: 8.47, gst: 1.53 }
];
const m = quantCtx.DeltaQuant.calculateMetrics(sampleTrades);
assert.strictEqual(m.maxDrawdown, 110, 'Peak 100 -> trough -10 = 110 drawdown');
assert.strictEqual(m.winCount, 2);
assert.strictEqual(m.lossCount, 2);
assert.strictEqual(quantCtx.DeltaQuant.calculateStrategyAttribution(null).length, 0);
console.log('PASS: DeltaQuant maxDrawdown & null guards');

// 3. Test DeltaPaperFund (loss fee subtraction, negative balance clamp, getPortfolio)
const pfCtx = loadBrowserModule('js/paper-fund.js');
const pfResult = pfCtx.DeltaPaperFund.calculatePortfolio([
  { id: 't1', asset: 'BTC', time: 1000, entry: 60000, outcome: 'LOSS', realOption: { entryPrice: 200, stopPrice: 140 } }
], 'BTC');
assert.strictEqual(pfResult.trades.length, 1);
const tr = pfResult.trades[0];
assert(tr.feeInr > 0, 'Loss trade must compute feeInr');
assert(tr.netPnlInr < tr.grossPnlInr, 'Loss trade netPnlInr must subtract feeInr');
assert.strictEqual(pfCtx.DeltaPaperFund.getPortfolio('BTC').asset, 'BTC');

const negBalanceResult = pfCtx.DeltaPaperFund.calculatePortfolio([
  { id: 't1', asset: 'ETH', time: 1000, entry: 3000, outcome: 'LOSS', optionEntryLockedMark: 100, optionExitLockedMark: 1 },
  { id: 't2', asset: 'ETH', time: 2000, entry: 3000, outcome: 'LOSS', optionEntryLockedMark: 100, optionExitLockedMark: 50 }
], 'ETH');
assert(negBalanceResult.trades[1].allocatedInr >= 0, 'Allocated INR must never go negative');
console.log('PASS: DeltaPaperFund fee deduction, getPortfolio & negative equity guard');

// 4. Test DeltaSMCStrategy (asset-aware FVG/OB scaling)
const smcCtx = loadBrowserModule('js/smc-strategy.js', { DeltaMacroSentinel: { getLatestCatalyst: () => null } });
const ethCandles = [
  { time: 1, open: 3000, high: 3005, low: 2995, close: 3002, volume: 100 },
  { time: 2, open: 3002, high: 3020, low: 3001, close: 3018, volume: 200 },
  { time: 3, open: 3018, high: 3030, low: 3016, close: 3028, volume: 150 }
];
assert.strictEqual(smcCtx.DeltaSMCStrategy.extractFVGZones(ethCandles, 8).length, 1, 'ETH $11 FVG detected with minGap=8');
assert.strictEqual(smcCtx.DeltaSMCStrategy.extractFVGZones(ethCandles, 70).length, 0, 'BTC minGap=70 skips ETH FVG');
const emptyBt = smcCtx.DeltaSMCStrategy.runBacktest([], { asset: 'ETH' });
assert.strictEqual(emptyBt.stats.totalTrades, 0);
const structureCandles = Array.from({ length: 120 }, (_, i) => {
  const wave = Math.sin(i * 0.4) * 120;
  const base = 46000 + i * 8 + wave;
  return { time: 1700000000 + i * 900, open: base - 15, high: base + 45, low: base - 45, close: base + 15, volume: 100 };
});
const structRes = smcCtx.DeltaSMCStrategy.computeChartStructure(structureCandles);
assert(Array.isArray(structRes.srLevels) && structRes.srLevels.length > 0, 'computeChartStructure must detect major S/R levels');
assert(structRes.channel && structRes.channel.upper2 > structRes.channel.lower2, 'computeChartStructure must compute regression channel');
// Closed-candle stability guard: mutating the live unclosed forming bar must not repaint structure
const mutatedCandles = structureCandles.map((c, idx) => idx === structureCandles.length - 1 ? { ...c, high: c.high + 500, low: c.low - 500, close: c.close + 250 } : c);
const structMutated = smcCtx.DeltaSMCStrategy.computeChartStructure(mutatedCandles);
assert.strictEqual(JSON.stringify(structRes), JSON.stringify(structMutated), 'computeChartStructure must not repaint on unclosed candle ticks');
console.log('PASS: DeltaSMCStrategy asset-aware FVG, empty guard & non-shifting S/R + Channel structure');

// 5. Verify server.js path traversal protection via static check
const serverSrc = fs.readFileSync(path.join(root, 'scripts/server.js'), 'utf8');
assert(serverSrc.includes("path.relative(root, filePath)"), 'server.js must validate path containment');
console.log('PASS: server.js path containment check');

// 6. Test DeltaMacroSentinel sessions & safe URL handling
const macroCtx = loadBrowserModule('js/macro-sentinel.js', {
  document: { getElementById: () => null },
  setTimeout: () => 0,
  setInterval: () => 0,
  clearInterval: () => {}
});
const sessions = macroCtx.DeltaMacroSentinel.getMarketSessionsStatus(new Date('2026-12-04T09:00:00Z')); // Fri 14:30 IST
assert.strictEqual(sessions.length, 4);
assert.strictEqual(sessions[0].name, 'India');
assert.strictEqual(sessions[0].isOpen, true);
assert.strictEqual(sessions[1].name, 'Tokyo');
assert.strictEqual(sessions[1].isOpen, false);
assert.strictEqual(sessions[2].name, 'London');
assert.strictEqual(sessions[2].isOpen, true);
assert.strictEqual(sessions[3].name, 'New York');
assert.strictEqual(sessions[3].isOpen, false);

const sundaySessions = macroCtx.DeltaMacroSentinel.getMarketSessionsStatus(new Date('2026-12-06T16:19:03Z')); // Sun 21:49 IST
assert(sundaySessions.every(s => s.isOpen === false), 'All traditional market sessions must be closed on Sunday');
console.log('PASS: DeltaMacroSentinel IST & weekend-aware session status');
