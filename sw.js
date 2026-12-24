const CACHE_NAME = 'delta-journal-v4.3.0';
const APP_SHELL = [
  './',
  './index.html',
  './chart.html',
  './manifest.json',
  './css/app.css',
  './js/utils.js',
  './js/config.js',
  './js/db.js',
  './js/app.js',
  './js/chart-engine.js',
  './js/smc-strategy.js',
  './js/macro-sentinel.js',
  './js/paper-fund.js',
  './js/quant.js',
  './js/coach.js',
  './js/pro-features.js'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname.includes('raw_data.json') ||
    url.pathname.includes('sentinel_state.json') ||
    url.pathname.includes('macro_feed.json') ||
    url.pathname.includes('adaptive_engine.json') ||
    url.pathname.includes('kronos_forecast.json') ||
    url.pathname.includes('paper_fund_state.json') ||
    url.pathname.includes('manifest_data.json') ||
    url.pathname.includes('tournament_results.json')
  ) return;

  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
