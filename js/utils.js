/**
 * Delta Trading Journal - Shared Utilities & Diagnostics (Local-First)
 * Centralizes HTML escaping, structured ring-buffer logging, and visibility-aware polling.
 */
(function () {
  const MAX_LOG_ENTRIES = 200;
  const LOG_STORAGE_KEY = 'dtj_diag_log_v1';

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeJsonParse(raw, fallback = null) {
    if (raw === null || raw === undefined || raw === '') return fallback;
    try {
      return JSON.parse(raw);
    } catch (err) {
      record('warn', 'safeJsonParse', err && err.message ? err.message : String(err));
      return fallback;
    }
  }

  function safeLocalStorageGet(key, fallback = null) {
    try {
      const val = localStorage.getItem(key);
      return val === null ? fallback : val;
    } catch (err) {
      record('warn', 'storage.get', `${key}: ${err && err.message ? err.message : err}`);
      return fallback;
    }
  }

  function safeLocalStorageSet(key, value) {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (err) {
      record('error', 'storage.set', `${key}: ${err && err.message ? err.message : err}`);
      return false;
    }
  }

  const ringBuffer = [];

  function record(level, source, message, meta) {
    const entry = {
      ts: new Date().toISOString(),
      level: String(level || 'info'),
      source: String(source || 'app'),
      message: String(message || '').slice(0, 400)
    };
    if (meta !== undefined) {
      try {
        entry.meta = String(meta).slice(0, 200);
      } catch (_) {}
    }
    ringBuffer.push(entry);
    if (ringBuffer.length > MAX_LOG_ENTRIES) {
      ringBuffer.splice(0, ringBuffer.length - MAX_LOG_ENTRIES);
    }
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(LOG_STORAGE_KEY, JSON.stringify(ringBuffer.slice(-50)));
      }
    } catch (_) {
      // Avoid recursive logging if storage is full or disabled
    }
    return entry;
  }

  function getLogs(limit = 50) {
    return ringBuffer.slice(-Math.max(1, Number(limit) || 50));
  }

  function clearLogs() {
    ringBuffer.length = 0;
    try {
      if (typeof localStorage !== 'undefined') localStorage.removeItem(LOG_STORAGE_KEY);
    } catch (_) {}
  }

  function exportLogsJson() {
    return JSON.stringify(
      {
        exported_at: new Date().toISOString(),
        version: (window.DeltaConfig && window.DeltaConfig.APP_VERSION) || 'unknown',
        entries: ringBuffer
      },
      null,
      2
    );
  }

  /**
   * Visibility-aware interval runner: pauses callback while the tab is hidden
   * (saving mobile battery, CPU, and API rate limits) and runs on resume if desired.
   */
  function createSmartInterval(fn, intervalMs, options = {}) {
    const runOnVisible = options.runOnVisible === true;
    let timer = null;
    let disposed = false;
    let inFlight = false;

    const tick = () => {
      if (disposed || inFlight) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      inFlight = true;
      try {
        const res = fn();
        if (res && typeof res.then === 'function') {
          res.catch((err) => {
            record('error', options.name || 'smartInterval', err && err.message ? err.message : String(err));
          }).finally(() => {
            inFlight = false;
          });
        } else {
          inFlight = false;
        }
      } catch (err) {
        inFlight = false;
        record('error', options.name || 'smartInterval', err && err.message ? err.message : String(err));
      }
    };

    const start = () => {
      if (timer || disposed) return;
      timer = setInterval(tick, intervalMs);
    };

    const onVisibility = () => {
      if (disposed || typeof document === 'undefined') return;
      if (!document.hidden && runOnVisible) tick();
    };

    start();
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', onVisibility);
    }

    return {
      stop() {
        disposed = true;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
        if (typeof document !== 'undefined' && document.removeEventListener) {
          document.removeEventListener('visibilitychange', onVisibility);
        }
      },
      trigger() {
        tick();
      }
    };
  }

  const DeltaLog = {
    record,
    info: (source, msg, meta) => record('info', source, msg, meta),
    warn: (source, msg, meta) => record('warn', source, msg, meta),
    error: (source, msg, meta) => record('error', source, msg, meta),
    getLogs,
    clearLogs,
    exportLogsJson
  };

  window.DeltaUtils = {
    escapeHtml,
    safeJsonParse,
    safeLocalStorageGet,
    safeLocalStorageSet,
    createSmartInterval
  };
  window.DeltaLog = DeltaLog;
})();
