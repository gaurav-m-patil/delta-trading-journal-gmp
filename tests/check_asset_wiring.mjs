import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const configJs = read('js/config.js');
const verMatch = configJs.match(/APP_VERSION:\s*["']([^"']+)["']/);
assert.ok(verMatch, 'APP_VERSION missing in js/config.js');
const version = verMatch[1];

const swJs = read('sw.js');
assert.ok(swJs.includes(`delta-journal-v${version}`), `sw.js CACHE_NAME should include v${version}`);

const requiredBypass = [
  'raw_data.json',
  'sentinel_state.json',
  'macro_feed.json',
  'adaptive_engine.json',
  'kronos_forecast.json',
  'paper_fund_state.json',
  'manifest_data.json',
];
for (const file of requiredBypass) {
  assert.ok(swJs.includes(file), `sw.js fetch bypass missing ${file}`);
}

for (const htmlFile of ['index.html', 'chart.html']) {
  const html = read(htmlFile);
  assert.ok(html.includes(`js/utils.js?v=${version}`), `${htmlFile} must load js/utils.js?v=${version}`);
  const scriptMatches = [...html.matchAll(/<script[^>]+src="((?:js|vendor)\/[^"?]+)(?:\?v=([^"]+))?"/g)];
  assert.ok(scriptMatches.length > 0, `${htmlFile} has no local scripts`);
  for (const [, src, v] of scriptMatches) {
    assert.ok(fs.existsSync(path.join(root, src)), `${htmlFile} references missing file ${src}`);
    if (src.startsWith('js/')) {
      assert.equal(v, version, `${htmlFile} ${src} has ?v=${v}, expected ?v=${version}`);
      assert.ok(swJs.includes(`./${src}`), `sw.js APP_SHELL missing ./${src}`);
    } else if (v !== undefined) {
      assert.equal(v, version, `${htmlFile} ${src} has ?v=${v}, expected ?v=${version}`);
    }
  }
}

console.log(`PASS: Asset wiring & version consistency verified for v${version}`);
