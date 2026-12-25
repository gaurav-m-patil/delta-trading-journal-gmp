#!/usr/bin/env python3
"""
Kronos AI K-Line Foundation Model Integration (MIT License - shiyu-coder/Kronos)
---------------------------------------------------------------------------------
Provides optional, graceful AI candlestick forecasting, forecast-vs-actual
accountability tracking, and SMC confluence scoring for BTC, ETH, and XAUT 15m setups.
"""

import os
import sys
import json
import time
import tempfile
from datetime import datetime, timezone

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FORECAST_PATH = os.path.join(ROOT_DIR, "data", "kronos_forecast.json")

_PREDICTOR_CACHE = {}

MODEL_PRESETS = {
    "mini": {
        "model_id": "NeoQuasar/Kronos-mini",
        "tokenizer_id": "NeoQuasar/Kronos-Tokenizer-2k",
        "max_context": 2048,
        "params": "4.1M"
    },
    "small": {
        "model_id": "NeoQuasar/Kronos-small",
        "tokenizer_id": "NeoQuasar/Kronos-Tokenizer-base",
        "max_context": 512,
        "params": "24.7M"
    },
    "base": {
        "model_id": "NeoQuasar/Kronos-base",
        "tokenizer_id": "NeoQuasar/Kronos-Tokenizer-base",
        "max_context": 512,
        "params": "102.3M"
    }
}


def is_kronos_available():
    """Returns (True, None) if torch, einops, and safetensors are installed; else (False, reason)."""
    missing = []
    for pkg in ("torch", "einops", "safetensors", "huggingface_hub", "pandas", "numpy"):
        try:
            __import__(pkg)
        except ImportError:
            missing.append(pkg)
    if missing:
        return False, f"Missing packages: {', '.join(missing)}"
    return True, None


def get_kronos_predictor(preset="mini", device=None):
    """Loads and caches KronosTokenizer + Kronos model from Hugging Face."""
    ok, reason = is_kronos_available()
    if not ok:
        raise RuntimeError(reason)

    cfg = MODEL_PRESETS.get(preset, MODEL_PRESETS["mini"])
    cache_key = (cfg["model_id"], device or "auto")
    if cache_key in _PREDICTOR_CACHE:
        return _PREDICTOR_CACHE[cache_key]

    scripts_dir = os.path.dirname(os.path.abspath(__file__))
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)

    from kronos_model import Kronos, KronosTokenizer, KronosPredictor

    tokenizer = KronosTokenizer.from_pretrained(cfg["tokenizer_id"])
    model = Kronos.from_pretrained(cfg["model_id"])
    predictor = KronosPredictor(model, tokenizer, device=device, max_context=cfg["max_context"])
    _PREDICTOR_CACHE[cache_key] = predictor
    return predictor


def _classify_bias(move_pct, threshold=0.25):
    if move_pct >= threshold:
        return "BULLISH"
    if move_pct <= -threshold:
        return "BEARISH"
    return "NEUTRAL"


def forecast_candles(candles, asset="BTC", pred_len=16, lookback=240, preset="base", sample_count=1, T=0.45, top_p=0.85):
    """
    Runs deterministic Kronos autoregressive K-line forecast on the last `lookback` closed 15m candles.
    Returns a dict with bias, projected_move_pct, projected_high/low/close, and forecast_candles list.
    """
    import pandas as pd
    import torch

    if not candles or len(candles) < 40:
        return {"ok": False, "error": "Insufficient candles (<40)"}

    window = candles[-min(lookback, len(candles)):]
    rows = []
    ts_list = []
    for c in window:
        t_sec = int(c.get("time", 0))
        o = float(c["open"])
        h = float(c["high"])
        l = float(c["low"])
        cl = float(c["close"])
        v = float(c.get("volume", 0.0) or 0.0)
        rows.append({
            "open": o,
            "high": h,
            "low": l,
            "close": cl,
            "volume": v,
            "amount": v * ((o + h + l + cl) / 4.0)
        })
        ts_list.append(pd.to_datetime(t_sec, unit="s", utc=True).tz_convert(None))

    x_df = pd.DataFrame(rows)
    x_ts = pd.Series(ts_list)
    last_ts = ts_list[-1]
    y_ts = pd.Series([last_ts + pd.Timedelta(minutes=15 * (i + 1)) for i in range(pred_len)])

    predictor = get_kronos_predictor(preset=preset)
    # Deterministic seed anchored to latest closed bar time so 3-min runs never flicker randomly
    seed_val = 42 + (int(window[-1]["time"]) % 10000)
    torch.manual_seed(seed_val)
    with torch.inference_mode():
        pred_df = predictor.predict(
            df=x_df,
            x_timestamp=x_ts,
            y_timestamp=y_ts,
            pred_len=pred_len,
            T=T,
            top_p=top_p,
            sample_count=sample_count,
            verbose=False
        )

    last_close = float(window[-1]["close"])
    last_time = int(window[-1]["time"])
    prec = 2 if asset in ("ETH", "XAUT") else 1
    out_candles = []
    for ts, row in pred_df.iterrows():
        out_candles.append({
            "time": int(pd.Timestamp(ts, tz="UTC").timestamp()),
            "open": round(float(row["open"]), prec),
            "high": round(float(row["high"]), prec),
            "low": round(float(row["low"]), prec),
            "close": round(float(row["close"]), prec),
            "volume": round(max(0.0, float(row.get("volume", 0.0))), 2)
        })

    proj_close = out_candles[-1]["close"]
    proj_high = max(c["high"] for c in out_candles)
    proj_low = min(c["low"] for c in out_candles)
    move_pct = round(((proj_close - last_close) / max(last_close, 1e-6)) * 100.0, 2)
    bias = _classify_bias(move_pct)

    return {
        "ok": True,
        "asset": asset,
        "preset": preset,
        "model_id": MODEL_PRESETS.get(preset, MODEL_PRESETS["mini"])["model_id"],
        "origin_time": last_time,
        "target_time": out_candles[-1]["time"],
        "last_close": round(last_close, prec),
        "projected_close": proj_close,
        "projected_high": proj_high,
        "projected_low": proj_low,
        "projected_move_pct": move_pct,
        "bias": bias,
        "pred_len": pred_len,
        "horizon_hours": round(pred_len * 0.25, 1),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "candles": out_candles
    }


def evaluate_pending_forecasts(history_list, actual_candles, asset="BTC"):
    """
    Grades any PENDING forecast entries whose `target_time` has been reached in `actual_candles`.
    Returns (updated_history, accuracy_summary).
    """
    if not isinstance(history_list, list):
        history_list = []

    candle_by_time = {int(c["time"]): c for c in (actual_candles or []) if "time" in c}
    latest_time = max(candle_by_time.keys()) if candle_by_time else 0
    prec = 2 if asset in ("ETH", "XAUT") else 1

    for rec in history_list:
        if rec.get("status") != "PENDING":
            continue
        t_orig = int(rec.get("origin_time") or 0)
        t_targ = int(rec.get("target_time") or 0)
        if t_targ <= 0 or latest_time < t_targ:
            continue

        # Find closest actual candle at or right after target_time
        target_candle = candle_by_time.get(t_targ)
        if target_candle is None:
            after = [c for t, c in candle_by_time.items() if t >= t_targ]
            if not after:
                continue
            target_candle = min(after, key=lambda c: int(c["time"]))

        window_actual = [c for t, c in candle_by_time.items() if t_orig < t <= int(target_candle["time"])]
        if not window_actual:
            window_actual = [target_candle]

        actual_close = round(float(target_candle["close"]), prec)
        actual_high = round(max(float(c["high"]) for c in window_actual), prec)
        actual_low = round(min(float(c["low"]) for c in window_actual), prec)
        entry_close = float(rec.get("last_close") or actual_close)
        actual_move_pct = round(((actual_close - entry_close) / max(entry_close, 1e-6)) * 100.0, 2)
        actual_bias = _classify_bias(actual_move_pct, threshold=0.10)

        pred_bias = rec.get("bias", "NEUTRAL")
        pred_move = float(rec.get("projected_move_pct") or 0.0)
        if pred_bias == "NEUTRAL":
            # Never inflate directional accuracy by grading NEUTRAL abstentions as HITs
            dir_hit = None
            verdict = "NEUTRAL"
        else:
            dir_hit = (pred_move > 0 and actual_move_pct > 0) or (pred_move < 0 and actual_move_pct < 0)
            verdict = "HIT" if dir_hit else "MISS"

        proj_low = float(rec.get("projected_low") or 0.0)
        proj_high = float(rec.get("projected_high") or 0.0)
        range_hit = bool(proj_low <= actual_close <= proj_high) if proj_high > proj_low else False

        proj_close = float(rec.get("projected_close") or actual_close)
        err_pct = round(abs(actual_close - proj_close) / max(actual_close, 1e-6) * 100.0, 2)

        rec["status"] = "EVALUATED"
        rec["actual_close"] = actual_close
        rec["actual_high"] = actual_high
        rec["actual_low"] = actual_low
        rec["actual_move_pct"] = actual_move_pct
        rec["actual_bias"] = actual_bias
        rec["direction_hit"] = dir_hit
        rec["range_hit"] = range_hit
        rec["error_pct"] = err_pct
        rec["verdict"] = verdict
        rec["evaluated_at"] = datetime.now(timezone.utc).isoformat()

    evaluated = [r for r in history_list if r.get("status") == "EVALUATED"]
    total = len(evaluated)
    directional_eval = [r for r in evaluated if r.get("bias", "NEUTRAL") != "NEUTRAL"]
    dir_total = len(directional_eval)
    dir_hits = sum(1 for r in directional_eval if r.get("direction_hit") is True)
    neutral_cnt = total - dir_total
    rng_hits = sum(1 for r in evaluated if r.get("range_hit"))
    avg_err = round(sum(float(r.get("error_pct") or 0.0) for r in evaluated) / total, 2) if total > 0 else 0.0

    summary = {
        "total_evaluated": total,
        "directional_total": dir_total,
        "neutral_count": neutral_cnt,
        "neutral_rate_pct": round((neutral_cnt / total) * 100.0, 1) if total > 0 else 0.0,
        "pending_count": sum(1 for r in history_list if r.get("status") == "PENDING"),
        "direction_hits": dir_hits,
        "direction_accuracy_pct": round((dir_hits / dir_total) * 100.0, 1) if dir_total > 0 else 0.0,
        "range_hits": rng_hits,
        "range_accuracy_pct": round((rng_hits / total) * 100.0, 1) if total > 0 else 0.0,
        "avg_error_pct": avg_err,
        "last_verdict": evaluated[0] if evaluated else None
    }
    return history_list[:50], summary


def record_forecast_snapshot(history_list, forecast):
    """Appends a new PENDING forecast snapshot if its origin_time isn't already logged."""
    if not forecast or not forecast.get("ok"):
        return history_list
    origin_t = int(forecast.get("origin_time") or 0)
    # Deduplicate snapshots within 60 minutes so 15m-30m runs don't spam identical overlapping entries
    for existing in history_list:
        if abs(int(existing.get("origin_time") or 0) - origin_t) < 3500:
            return history_list

    snap = {
        "origin_time": origin_t,
        "target_time": int(forecast.get("target_time") or 0),
        "horizon_hours": forecast.get("horizon_hours", 4.0),
        "last_close": forecast.get("last_close"),
        "projected_close": forecast.get("projected_close"),
        "projected_high": forecast.get("projected_high"),
        "projected_low": forecast.get("projected_low"),
        "projected_move_pct": forecast.get("projected_move_pct"),
        "bias": forecast.get("bias"),
        "status": "PENDING",
        "generated_at": forecast.get("generated_at")
    }
    return ([snap] + history_list)[:50]


def score_smc_confluence(direction, forecast, accuracy_summary=None):
    """
    Scores how well a Kronos forecast aligns with an SMC trade direction ('LONG' or 'SHORT').
    Returns dict: {aligned: bool|None, label: str, move_pct: float, dir_acc_pct: float|None}
    """
    if not forecast or not forecast.get("ok"):
        return {"aligned": None, "label": "Unavailable", "move_pct": 0.0, "dir_acc_pct": None}
    bias = forecast.get("bias", "NEUTRAL")
    move_pct = float(forecast.get("projected_move_pct", 0.0))
    acc_str = ""
    dir_acc = None
    if accuracy_summary:
        dir_n = int(accuracy_summary["directional_total"]) if "directional_total" in accuracy_summary else int(accuracy_summary.get("total_evaluated", 0))
        if dir_n >= 3:
            dir_acc = float(accuracy_summary.get("direction_accuracy_pct", 0.0))
            acc_str = f" · {dir_acc:.0f}% acc"

    if direction == "LONG":
        if bias == "BULLISH":
            return {"aligned": True, "label": f"ALIGNED (+{move_pct:.2f}%{acc_str})", "move_pct": move_pct, "dir_acc_pct": dir_acc}
        if bias == "BEARISH":
            return {"aligned": False, "label": f"CONFLICT ({move_pct:.2f}%{acc_str})", "move_pct": move_pct, "dir_acc_pct": dir_acc}
        return {"aligned": None, "label": f"NEUTRAL ({move_pct:+.2f}%{acc_str})", "move_pct": move_pct, "dir_acc_pct": dir_acc}
    else:
        if bias == "BEARISH":
            return {"aligned": True, "label": f"ALIGNED ({move_pct:.2f}%{acc_str})", "move_pct": move_pct, "dir_acc_pct": dir_acc}
        if bias == "BULLISH":
            return {"aligned": False, "label": f"CONFLICT (+{move_pct:.2f}%{acc_str})", "move_pct": move_pct, "dir_acc_pct": dir_acc}
        return {"aligned": None, "label": f"NEUTRAL ({move_pct:+.2f}%{acc_str})", "move_pct": move_pct, "dir_acc_pct": dir_acc}


def load_forecast_json(in_path=FORECAST_PATH):
    if not os.path.exists(in_path):
        return {"updated_at": None, "assets": {}, "history": {}, "accuracy": {}}
    try:
        with open(in_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return {"updated_at": None, "assets": {}, "history": {}, "accuracy": {}}
        return data
    except Exception:
        return {"updated_at": None, "assets": {}, "history": {}, "accuracy": {}}


def save_forecast_json(results_by_asset, history_by_asset=None, accuracy_by_asset=None, out_path=FORECAST_PATH):
    """Atomically writes multi-asset Kronos forecasts + accountability history to data/kronos_forecast.json."""
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    payload = {
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "assets": results_by_asset,
        "history": history_by_asset or {},
        "accuracy": accuracy_by_asset or {}
    }
    fd, tmp_path = tempfile.mkstemp(dir=os.path.dirname(out_path), prefix=".kronos_", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
        os.replace(tmp_path, out_path)
    finally:
        if os.path.exists(tmp_path):
            os.remove(tmp_path)


def _get_closed_candles(candles):
    """Drops the currently forming 15m candle so forecasts stay anchored to closed bars."""
    if not candles or len(candles) < 2:
        return candles or []
    now_sec = int(time.time())
    if (now_sec - int(candles[-1].get("time") or 0)) < 900:
        return candles[:-1]
    return candles


def seed_recent_track_record(closed_candles, asset="BTC", preset="base", windows=4, pred_len=16):
    """On cold start (0 evaluated samples), backfills the last `windows` completed 4h horizons."""
    hist = []
    n = len(closed_candles)
    if n < 80:
        return hist
    for k in range(windows, 0, -1):
        cut = n - (k * pred_len) - 1
        if cut < 60:
            continue
        fc = forecast_candles(closed_candles[:cut + 1], asset=asset, pred_len=pred_len, lookback=240, preset=preset)
        hist = record_forecast_snapshot(hist, fc)
    hist, _ = evaluate_pending_forecasts(hist, closed_candles, asset=asset)
    return hist


if __name__ == "__main__":
    ok, reason = is_kronos_available()
    if not ok:
        print(f"[Kronos] Not ready: {reason}")
        print("[Kronos] Install locally or run via GitHub Actions sentinel_bot.yml")
        sys.exit(0)

    existing = load_forecast_json()

    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import cloud_sentinel as cs

    existing_assets = existing.get("assets", {})
    history_map = existing.get("history", {})
    accuracy_map = existing.get("accuracy", {})
    results = {}
    any_changed = False

    preset = os.environ.get("KRONOS_PRESET", "base").strip().lower() or "base"
    for asset in ("BTC", "ETH", "XAUT"):
        t0 = time.time()
        candles = cs.fetch_asset_candles(asset, resolution="15m", lookback_sec=320 * 900)
        closed_candles = _get_closed_candles(candles)
        latest_closed_t = int(closed_candles[-1]["time"]) if closed_candles else 0
        asset_hist = history_map.get(asset, [])
        prev_eval_count = sum(1 for r in asset_hist if r.get("status") == "EVALUATED")
        hist, acc = evaluate_pending_forecasts(asset_hist, closed_candles, asset=asset)
        if int(acc.get("total_evaluated", 0)) == 0:
            seeded = seed_recent_track_record(closed_candles, asset=asset, preset=preset, windows=4, pred_len=16)
            hist, acc = evaluate_pending_forecasts(seeded + hist, closed_candles, asset=asset)
        new_eval_count = sum(1 for r in hist if r.get("status") == "EVALUATED")

        prev_res = existing_assets.get(asset)
        if prev_res and prev_res.get("ok") and int(prev_res.get("origin_time") or 0) == latest_closed_t and new_eval_count == prev_eval_count:
            results[asset] = prev_res
            history_map[asset] = hist
            accuracy_map[asset] = acc
            print(f"[Kronos] {asset}: Same closed 15m bar ({latest_closed_t}); keeping cached forecast.")
            continue

        any_changed = True
        res = forecast_candles(closed_candles, asset=asset, pred_len=16, lookback=240, preset=preset)
        hist = record_forecast_snapshot(hist, res)
        dt = round(time.time() - t0, 2)
        results[asset] = res
        history_map[asset] = hist
        accuracy_map[asset] = acc
        if res.get("ok"):
            print(f"[Kronos {dt}s] {asset}: {res['bias']} ({res['projected_move_pct']:+.2f}%) | Close {res['last_close']} -> {res['projected_close']} | Track Record: {acc['direction_hits']}/{acc['total_evaluated']} ({acc['direction_accuracy_pct']}%)")
        else:
            print(f"[Kronos] {asset} failed: {res.get('error')}")
    if any_changed or not os.path.exists(FORECAST_PATH):
        save_forecast_json(results, history_map, accuracy_map)
        print(f"[Kronos] Saved forecasts & accountability ledger to {FORECAST_PATH}")
    else:
        print("[Kronos] All 3 assets unchanged on current 15m bar; skipped rewriting kronos_forecast.json.")
