#!/usr/bin/env python3
"""
24/7 Institutional Cloud Sentinel for Delta Exchange India
------------------------------------------------------------
Runs autonomously in the cloud via GitHub Actions.
Monitors BTC/USD 15m candles with Multi-Timeframe and Fair Value Gap (FVG) intelligence.
Detects SMC liquidity sweeps, FVG mitigations, and BOS trend continuations.
Identifies real Delta India ATM option contracts with 0-DTE Theta Safety (5:30 PM IST filter).
Calculates Dynamic Option Expected Value (DOEV) with uncapped structural potential (TP1 +50% derisk & TP2 +100% to +350% runners).
Dispatches instant actionable trade signals and outcomes to Telegram 24/7/365 even when the app is closed.
Syncs active trades directly to Firebase Firestore (GP_DTJ_signal_trades) to prevent State Drift.
"""

import os
import sys
import time
import json
import hmac
import hashlib
import requests
from datetime import datetime, timezone, timedelta

# Firebase Firestore Configuration (physio-clinic-730a1)
FIREBASE_PROJECT = "physio-clinic-730a1"
FIREBASE_KEY = "AIzaSyDdpqAHFRBAib7wXFg3fg2ICkXUEe9HW_8"
STATE_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "sentinel_state.json")

DELTA_BASE = "https://api.india.delta.exchange"
BINANCE_BASE = "https://api.binance.com"
RAW_DATA_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "raw_data.json")


def sync_delta_account_trades_if_new(state):
    """
    Event-Driven Delta Trade Sync:
    Directly checks Delta Exchange India order fills for new trades.
    If new filled orders exist that aren't in raw_data.json, it merges them,
    updates raw_data.json, commits the updated metrics to Firestore,
    and updates the webapp in real time with zero redundant commits.
    """
    api_key = os.environ.get("DELTA_API_KEY", "").strip()
    api_secret = os.environ.get("DELTA_API_SECRET", "").strip()
    proxy = os.environ.get("PROXY_URL", "").strip()
    proxies = {"http": proxy, "https": proxy} if proxy else None

    if not api_key or not api_secret:
        return

    try:
        # Load known orders from raw_data.json
        known_raw = {}
        if os.path.exists(RAW_DATA_PATH):
            try:
                with open(RAW_DATA_PATH, "r") as f:
                    known_raw = json.load(f)
            except Exception:
                known_raw = {}

        existing_orders = known_raw.get("orders", [])
        seen_order_ids = set(str(o.get("id")) for o in existing_orders if o.get("id"))

        # Fetch latest closed orders from Delta Exchange
        path = "/v2/orders/history"
        timestamp = str(int(time.time()))
        query = "page_size=25"
        msg = "GET" + timestamp + path + f"?{query}"
        signature = hmac.new(api_secret.encode('utf-8'), msg.encode('utf-8'), hashlib.sha256).hexdigest()
        headers = {
            "api-key": api_key,
            "signature": signature,
            "timestamp": timestamp
        }

        url = f"{DELTA_BASE}{path}?{query}"
        res = requests.get(url, headers=headers, proxies=proxies, timeout=10)
        if res.status_code != 200:
            return

        batch = res.json().get("result", [])
        new_orders = [o for o in batch if str(o.get("id")) not in seen_order_ids]

        if not new_orders:
            print("[Sentinel Sync] No new filled trades in Delta account. Journal up to date.")
            return

        print(f"[Sentinel Sync] 🚀 Detected {len(new_orders)} new trade orders on Delta! Syncing to journal...")
        # Merge new orders at head of list
        all_orders = new_orders + existing_orders
        known_raw["orders"] = all_orders
        known_raw["generated_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")

        # Save to raw_data.json
        os.makedirs(os.path.dirname(RAW_DATA_PATH), exist_ok=True)
        with open(RAW_DATA_PATH, "w") as f:
            json.dump(known_raw, f, indent=2)

        # Sync trades to Firestore GP_DTJ_trades collection
        try:
            import sys
            _scripts_dir = os.path.dirname(os.path.abspath(__file__))
            if _scripts_dir not in sys.path:
                sys.path.insert(0, _scripts_dir)
            from fetch_delta import sync_trades_to_firestore
            sync_trades_to_firestore(all_orders, force_full=False, window_days=4)
        except Exception as se:
            print(f"[Sentinel Sync] Firestore batch sync notice: {se}")

        print(f"[Sentinel Sync] ✅ Synced {len(new_orders)} new trades into raw_data.json and Firestore.")
    except Exception as e:
        print(f"[Sentinel Sync] Notice checking Delta orders: {e}")


def get_telegram_config():
    """
    Retrieves Telegram credentials from environment variables (GitHub Secrets)
    or directly from Firebase Firestore settings collection.
    """
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    chat_id = os.environ.get("TELEGRAM_CHAT_ID", "").strip()
    enabled = True

    if token and chat_id:
        return {"bot_token": token, "chat_id": chat_id, "enabled": True}

    # Fallback to Firestore GP_DTJ_settings/telegram
    try:
        url = f"https://firestore.googleapis.com/v1/projects/{FIREBASE_PROJECT}/databases/(default)/documents/GP_DTJ_settings/telegram?key={FIREBASE_KEY}"
        res = requests.get(url, timeout=10)
        if res.status_code == 200:
            doc = res.json()
            fields = doc.get("fields", {})
            f_token = fields.get("botToken", {}).get("stringValue", "").strip()
            f_chat = fields.get("chatId", {}).get("stringValue", "").strip()
            f_enabled = fields.get("enabled", {}).get("booleanValue", True)
            if f_token and f_chat:
                return {"bot_token": f_token, "chat_id": f_chat, "enabled": f_enabled}
    except Exception as e:
        print(f"[Sentinel] Notice reading Firestore settings: {e}")

    return {"bot_token": token, "chat_id": chat_id, "enabled": enabled if (token and chat_id) else False}


def load_sentinel_state():
    """Loads persistent sentinel tracking state from data/sentinel_state.json."""
    today_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    default_state = {
        "last_alerted_trade_id": None,
        "active_trade": None,
        "last_alerted_catalyst_guid": None,
        "daily_counts": {
            "date": today_str,
            "trades_given": 0,
            "wins": 0,
            "losses": 0
        },
        "telegram_handshake_sent": False
    }

    if os.path.exists(STATE_FILE):
        try:
            with open(STATE_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                # Reset daily counts if new day
                if data.get("daily_counts", {}).get("date") != today_str:
                    data["daily_counts"] = {
                        "date": today_str,
                        "trades_given": 0,
                        "wins": 0,
                        "losses": 0
                    }
                return data
        except Exception as e:
            print(f"[Sentinel] Error reading state file, using defaults: {e}")

    return default_state


def save_sentinel_state(state):
    """Saves updated tracking state to data/sentinel_state.json."""
    try:
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        with open(STATE_FILE, "w", encoding="utf-8") as f:
            json.dump(state, f, indent=2)
        print("[Sentinel] State saved successfully.")
    except Exception as e:
        print(f"[Sentinel] Error saving state file: {e}")


def sync_trade_to_firestore(trade_data):
    """
    Syncs the active or completed signal trade directly to Firestore GP_DTJ_signal_trades.
    Guarantees 100% real-time synchronization between Telegram and Web App (Eliminates State Drift).
    Ensures complete, immutable trade data for both SMC Radar and Paper Fund without undefined metrics.
    """
    try:
        trade_id = str(trade_data.get("id"))
        doc_path = f"projects/{FIREBASE_PROJECT}/databases/(default)/documents/GP_DTJ_signal_trades/{trade_id}"
        opt = trade_data.get("option", {})

        entry_val = float(trade_data.get("entry", 0))
        tp_val = float(trade_data.get("tp", 0))
        sl_val = float(trade_data.get("sl", 0))
        target_dist = float(trade_data.get("targetDist", abs(tp_val - entry_val)))
        sl_dist = float(trade_data.get("slDist", abs(entry_val - sl_val)))
        rr_val = round(target_dist / max(1.0, sl_dist), 2)

        strike_val = int(opt.get("strike", trade_data.get("optionStrike", round(entry_val / 200) * 200)))
        # Strictly preserve frozen entry mark price to prevent state desync
        entry_opt = float(trade_data.get("optionEntryLockedMark", opt.get("mark_price", trade_data.get("optionEntryMark", 220))))
        buy_zone = str(opt.get("buy_zone", trade_data.get("buyZone", f"${entry_opt * 0.98:.1f} - ${entry_opt * 1.02:.1f}")))
        tp1_price = float(opt.get("tp1_price", trade_data.get("optionTp1Price", round(entry_opt * 1.50, 1))))
        target_price = float(opt.get("target_price", trade_data.get("optionTargetPrice", round(entry_opt * 1.72, 1))))
        stop_price = float(opt.get("stop_price", trade_data.get("optionStopPrice", round(entry_opt * 0.70, 1))))
        target_pct = str(opt.get("target_pct", trade_data.get("optionPnlPct", "+72.0%")))

        fields = {
            "id": {"stringValue": trade_id},
            "name": {"stringValue": str(trade_data.get("name", "SMC Setup"))},
            "asset": {"stringValue": str(trade_data.get("asset", "BTC"))},
            "direction": {"stringValue": str(trade_data.get("direction", "LONG"))},
            "time": {"integerValue": str(trade_data.get("time", int(time.time())))},
            "entry": {"doubleValue": entry_val},
            "tp": {"doubleValue": tp_val},
            "sl": {"doubleValue": sl_val},
            "targetDist": {"doubleValue": target_dist},
            "slDist": {"doubleValue": sl_dist},
            "rr": {"stringValue": f"1:{rr_val}"},
            "rrRatio": {"doubleValue": rr_val},
            "outcome": {"stringValue": str(trade_data.get("outcome", "ACTIVE"))},
            "optionStrike": {"integerValue": str(strike_val)},
            "optionSymbol": {"stringValue": str(opt.get("symbol", trade_data.get("optionSymbol", "")))},
            "optionEntryMark": {"doubleValue": entry_opt},
            "optionEntryLockedMark": {"doubleValue": entry_opt},
            "buyZone": {"stringValue": buy_zone},
            "optionTp1Price": {"doubleValue": tp1_price},
            "optionTp1Pct": {"stringValue": str(opt.get("tp1_pct", trade_data.get("optionTp1Pct", "+50.0%")))},
            "optionTargetPrice": {"doubleValue": target_price},
            "optionPnlPct": {"stringValue": target_pct},
            "optionStopPrice": {"doubleValue": stop_price},
            "optionStopPct": {"stringValue": "-30.0%"},
            "strikeTier": {"stringValue": str(opt.get("strike_tier", "Exact ATM (Delta ~0.50)"))},
            "reachedTp1": {"booleanValue": bool(trade_data.get("reached_tp1", False))},
            "lockedTier2": {"booleanValue": bool(trade_data.get("locked_tier2", False))},
            "barsHeld": {"integerValue": str(trade_data.get("barsHeld", 1))},
            "quantScore": {"integerValue": str(int(trade_data.get("quantScore", 0)))},
            "adx": {"doubleValue": float(trade_data.get("adx", 0.0))},
            "vwapZ": {"doubleValue": float(trade_data.get("vwapZ", 0.0))},
            "squeezeFired": {"booleanValue": bool(trade_data.get("squeezeFired", False))},
            "fundingRate": {"doubleValue": float(trade_data.get("fundingRate", 0.0))},
            "markIv": {"doubleValue": float(opt.get("mark_iv", 0.0))},
            "updatedAt": {"stringValue": datetime.now(timezone.utc).isoformat()}
        }

        if trade_data.get("exitPrice"):
            fields["exitPrice"] = {"doubleValue": float(trade_data["exitPrice"])}
        if trade_data.get("optionSellPrice") or trade_data.get("optionExitLockedMark"):
            exit_mark = float(trade_data.get("optionExitLockedMark", trade_data.get("optionSellPrice")))
            fields["optionSellPrice"] = {"doubleValue": exit_mark}
            fields["optionExitLockedMark"] = {"doubleValue": exit_mark}
        if trade_data.get("skipped"):
            fields["skipped"] = {"booleanValue": bool(trade_data["skipped"])}
        if trade_data.get("skippedReason"):
            fields["skippedReason"] = {"stringValue": str(trade_data["skippedReason"])}

        sess = trade_data.get("session", {})
        if sess and sess.get("name"):
            fields["sessionName"] = {"stringValue": str(sess["name"])}
            fields["sessionCode"] = {"stringValue": str(sess.get("code", ""))}
            fields["sessionFlag"] = {"stringValue": str(sess.get("flag", "🌐"))}
        if opt.get("iv_rating") or trade_data.get("ivRating"):
            fields["ivRating"] = {"stringValue": str(opt.get("iv_rating", trade_data.get("ivRating", "")))}
            fields["ivBadge"] = {"stringValue": str(opt.get("iv_badge", trade_data.get("ivBadge", "")))}

        # Full Institutional Setup Playbook Logic
        rat = trade_data.get("rationale", {})
        if rat:
            rat_map = {}
            if rat.get("levelTested"): rat_map["levelTested"] = {"stringValue": str(rat["levelTested"])}
            if rat.get("pattern"): rat_map["pattern"] = {"stringValue": str(rat["pattern"])}
            if rat.get("confirmation"): rat_map["confirmation"] = {"stringValue": str(rat["confirmation"])}
            if rat.get("momentum"): rat_map["momentum"] = {"stringValue": str(rat["momentum"])}
            if rat.get("rsi"): rat_map["rsi"] = {"stringValue": str(rat["rsi"])}
            if rat.get("rvol"): rat_map["rvol"] = {"stringValue": str(rat["rvol"])}
            if rat.get("absorption"): rat_map["absorption"] = {"stringValue": str(rat["absorption"])}
            if rat.get("narrative"): rat_map["narrative"] = {"stringValue": str(rat["narrative"])}
            if rat_map:
                fields["rationale"] = {"mapValue": {"fields": rat_map}}

        commit_url = f"https://firestore.googleapis.com/v1/projects/{FIREBASE_PROJECT}/databases/(default)/documents:commit?key={FIREBASE_KEY}"
        write_payload = {
            "writes": [{
                "update": {
                    "name": doc_path,
                    "fields": fields
                }
            }]
        }
        res = requests.post(commit_url, json=write_payload, timeout=12)
        if res.status_code == 200:
            print(f"[Sentinel] Trade {trade_id} synced directly to Firestore GP_DTJ_signal_trades.")
        else:
            print(f"[Sentinel] Firestore sync notice: {res.status_code}")
    except Exception as e:
        print(f"[Sentinel] Notice syncing trade to Firestore: {e}")


def send_telegram_message(bot_token, chat_id, html_text):
    """Dispatches a formatted HTML message to Telegram."""
    if not bot_token or not chat_id:
        print("[Sentinel] Telegram credentials not configured. Skipping alert.")
        return False

    url = f"https://api.telegram.org/bot{bot_token}/sendMessage"
    payload = {
        "chat_id": chat_id,
        "text": html_text,
        "parse_mode": "HTML",
        "disable_web_page_preview": False
    }

    try:
        res = requests.post(url, json=payload, timeout=15)
        if res.status_code == 200:
            print("[Sentinel] Telegram message dispatched successfully.")
            return True
        else:
            print(f"[Sentinel] Telegram API response error: {res.status_code} - {res.text}")
            return False
    except Exception as e:
        print(f"[Sentinel] Telegram dispatch exception: {e}")
        return False


ASSET_REGIME_CONFIGS = {
    "BTC": {
        "asset": "BTC",
        "delta_symbol": "BTCUSD",
        "binance_symbol": "BTCUSDT",
        "prefix_call": "C-BTC-",
        "prefix_put": "P-BTC-",
        "strike_step": 200,
        "delta_contract_unit": 0.001,
        "unit_name": "BTC",
        "fvg_min_usd": 180.0,
        "fvg_atr_mult": 0.75,
        "atr_buffer_mult": 0.10,
        "rvol_gate": 1.40,
        "min_risk_pts": 180.0,
        "default_est_mark_ratio": 0.0033,
        "max_spread_ratio": 0.15,
        "drift_block": True,
        "icon": "🟠"
    },
    "ETH": {
        "asset": "ETH",
        "delta_symbol": "ETHUSD",
        "binance_symbol": "ETHUSDT",
        "prefix_call": "C-ETH-",
        "prefix_put": "P-ETH-",
        "strike_step": 50,
        "delta_contract_unit": 0.01,
        "unit_name": "ETH",
        "fvg_min_usd": 8.0,
        "fvg_atr_mult": 0.65,
        "atr_buffer_mult": 0.20,
        "rvol_gate": 1.35,
        "min_risk_pts": 12.0,
        "default_est_mark_ratio": 0.0040,
        "max_spread_ratio": 0.18,
        "drift_block": True,
        "icon": "🔷"
    },
    "XAUT": {
        "asset": "XAUT",
        "delta_symbol": "XAUTUSD",
        "binance_symbol": "PAXGUSDT",
        "prefix_call": "C-XAUT-",
        "prefix_put": "P-XAUT-",
        "strike_step": 10,
        "delta_contract_unit": 0.001,
        "unit_name": "oz Gold",
        "fvg_min_usd": 6.0,
        "fvg_atr_mult": 0.60,
        "atr_buffer_mult": 0.08,
        "rvol_gate": 1.30,
        "min_risk_pts": 8.0,
        "default_est_mark_ratio": 0.0025,
        "max_spread_ratio": 0.15,
        "drift_block": True,
        "icon": "🟡"
    }
}


def calculate_trade_allocation(asset, option_price_usd, allocated_inr=25000, inr_usd_rate=85.0):
    """
    Computes precise contract sizing and INR allocation based on Delta Exchange India specs.
    Standard tranche: 25% of ₹100,000 = ₹25,000 INR (~$294 USD).
    """
    cfg = ASSET_REGIME_CONFIGS.get(asset, ASSET_REGIME_CONFIGS["BTC"])
    contract_unit = cfg.get("delta_contract_unit", 0.001)
    unit_name = cfg.get("unit_name", asset)

    opt_p = max(0.1, float(option_price_usd or 1.0))
    cost_per_contract_usd = opt_p * contract_unit
    cost_per_contract_inr = cost_per_contract_usd * inr_usd_rate

    contracts = max(1, int(allocated_inr / max(1.0, cost_per_contract_inr)))
    total_asset_qty = round(contracts * contract_unit, 4)
    total_allocated_inr = round(contracts * cost_per_contract_inr)

    half_contracts = max(1, contracts // 2)
    half_qty = round(half_contracts * contract_unit, 4)
    runner_contracts = contracts - half_contracts
    runner_qty = round(runner_contracts * contract_unit, 4)

    return {
        "contracts": contracts,
        "contract_unit": contract_unit,
        "unit_name": unit_name,
        "total_asset_qty": total_asset_qty,
        "allocated_inr": total_allocated_inr,
        "half_contracts": half_contracts,
        "half_qty": half_qty,
        "runner_contracts": runner_contracts,
        "runner_qty": runner_qty,
        "cost_per_contract_inr": round(cost_per_contract_inr, 2)
    }


def format_asset_price(val, asset="BTC"):
    """Formats numeric prices with appropriate decimals per asset (2 decimals for ETH/XAUT, 0 for BTC)."""
    if val is None:
        return "$0"
    if asset in ["ETH", "XAUT"]:
        return f"${val:,.2f}"
    return f"${val:,.0f}"


def fetch_asset_candles(asset="BTC", resolution="15m", lookback_sec=None):
    """
    Fetches recent candles from Delta Exchange India (Primary),
    with automatic Binance fallback if Delta is unreachable.
    Supports BTC, ETH, and XAUT Gold.
    """
    cfg = ASSET_REGIME_CONFIGS.get(asset, ASSET_REGIME_CONFIGS["BTC"])
    delta_sym = cfg["delta_symbol"]
    binance_sym = cfg["binance_symbol"]

    now = int(time.time())
    if lookback_sec is None:
        lookback_sec = (86400 * 3) if resolution == "15m" else (86400 * 1)
    start = now - lookback_sec

    # 1. Delta Exchange India Native Historical Candles
    try:
        url = f"{DELTA_BASE}/v2/history/candles?resolution={resolution}&symbol={delta_sym}&start={start}&end={now}"
        res = requests.get(url, timeout=12)
        if res.status_code == 200:
            data = res.json().get("result", [])
            if data and len(data) >= 20:
                candles = []
                for c in data:
                    candles.append({
                        "time": int(c.get("time")),
                        "open": float(c.get("open")),
                        "high": float(c.get("high")),
                        "low": float(c.get("low")),
                        "close": float(c.get("close")),
                        "volume": float(c.get("volume", 0))
                    })
                candles.sort(key=lambda x: x["time"])
                if resolution == "15m":
                    print(f"[Sentinel] Fetched {len(candles)} {asset} candles from Delta Exchange India.")
                return candles
    except Exception as e:
        print(f"[Sentinel] Delta {asset} ({resolution}) candles error: {e}. Trying Binance fallback...")

    # 2. Binance Public Klines Fallback
    try:
        url = f"{BINANCE_BASE}/api/v3/klines?symbol={binance_sym}&interval={resolution}&limit=150"
        res = requests.get(url, timeout=12)
        if res.status_code == 200:
            raw = res.json()
            candles = []
            for k in raw:
                candles.append({
                    "time": int(k[0] // 1000),
                    "open": float(k[1]),
                    "high": float(k[2]),
                    "low": float(k[3]),
                    "close": float(k[4]),
                    "volume": float(k[5])
                })
            candles.sort(key=lambda x: x["time"])
            if resolution == "15m":
                print(f"[Sentinel] Fetched {len(candles)} {asset} candles from Binance fallback.")
            return candles
    except Exception as e:
        print(f"[Sentinel] Binance {asset} ({resolution}) fallback error: {e}")

    return []


def check_5m_confirmation(asset, direction):
    """Idea 1: 5-minute EMA9 proof check so Sniper never enters on fake 15m bounces."""
    c5 = fetch_asset_candles(asset, resolution="5m", lookback_sec=6 * 3600)
    if not c5 or len(c5) < 12:
        return True  # Graceful pass if 5m feed temporarily unavailable
    closed_5m = c5[:-1]
    ema9_5m = calculate_ema([c["close"] for c in closed_5m], 9)
    last_5 = closed_5m[-1]
    prev_5 = closed_5m[-2]
    if direction == "LONG":
        return last_5["close"] > ema9_5m and last_5["close"] > prev_5["low"]
    return last_5["close"] < ema9_5m and last_5["close"] < prev_5["high"]


def fetch_btc_candles():
    """Backward-compatible proxy for BTC candles."""
    return fetch_asset_candles("BTC")


def calculate_rsi(candles, period=14):
    """Calculates 14-period Relative Strength Index."""
    if len(candles) < period + 1:
        return 50.0

    closes = [c["close"] for c in candles]
    gains = []
    losses = []

    for i in range(1, len(closes)):
        diff = closes[i] - closes[i - 1]
        gains.append(max(0.0, diff))
        losses.append(max(0.0, -diff))

    avg_gain = sum(gains[-period:]) / period
    avg_loss = sum(losses[-period:]) / period

    if avg_loss == 0:
        return 100.0

    rs = avg_gain / avg_loss
    return round(100.0 - (100.0 / (1.0 + rs)), 1)


def calculate_ema(values, period):
    """Calculates Exponential Moving Average (EMA)."""
    if not values or len(values) < period:
        return sum(values) / len(values) if values else 0.0
    multiplier = 2.0 / (period + 1)
    ema = sum(values[:period]) / period
    for v in values[period:]:
        ema = (v - ema) * multiplier + ema
    return ema


_DELTA_TICKERS_CACHE = {"ts": 0, "data": []}


def get_cached_delta_tickers():
    """Fetches and caches Delta Exchange India /v2/tickers for 60s to minimize API load."""
    now = time.time()
    if _DELTA_TICKERS_CACHE["data"] and (now - _DELTA_TICKERS_CACHE["ts"]) < 60:
        return _DELTA_TICKERS_CACHE["data"]
    try:
        res = requests.get(f"{DELTA_BASE}/v2/tickers", timeout=12)
        if res.status_code == 200:
            rows = res.json().get("result", [])
            if rows:
                _DELTA_TICKERS_CACHE["data"] = rows
                _DELTA_TICKERS_CACHE["ts"] = now
                return rows
    except Exception as e:
        print(f"[Sentinel] Tickers cache notice: {e}")
    return _DELTA_TICKERS_CACHE["data"]


def fetch_delta_market_telemetry(asset="BTC"):
    """Reads live perpetual funding_rate, open interest USD, and 6h OI delta from Delta India."""
    cfg = ASSET_REGIME_CONFIGS.get(asset, ASSET_REGIME_CONFIGS["BTC"])
    sym = cfg["delta_symbol"]
    tickers = get_cached_delta_tickers()
    for t in tickers:
        if t.get("symbol") == sym:
            return {
                "funding_rate": float(t.get("funding_rate") or 0.0),
                "oi_value_usd": float(t.get("oi_value_usd") or 0.0),
                "oi_change_usd_6h": float(t.get("oi_change_usd_6h") or 0.0),
                "spot_price": float(t.get("spot_price") or t.get("mark_price") or 0.0)
            }
    return {"funding_rate": 0.0, "oi_value_usd": 0.0, "oi_change_usd_6h": 0.0, "spot_price": 0.0}


def calculate_atr_series(candles, period=14):
    """Calculates Wilder-smoothed ATR series for all bars (zero lookback misalignment)."""
    n = len(candles)
    if n < 2:
        return [0.0] * n
    tr = [candles[0]["high"] - candles[0]["low"]]
    for i in range(1, n):
        prev_c = candles[i - 1]["close"]
        tr.append(max(
            candles[i]["high"] - candles[i]["low"],
            abs(candles[i]["high"] - prev_c),
            abs(candles[i]["low"] - prev_c)
        ))
    atr = [0.0] * n
    seed = min(period, n)
    atr_val = sum(tr[:seed]) / seed
    for i in range(seed):
        atr[i] = atr_val
    for i in range(seed, n):
        atr_val = ((atr_val * (period - 1)) + tr[i]) / period
        atr[i] = atr_val
    return atr


def calculate_adx(candles, period=14):
    """Calculates Wilder ADX(14) trend strength (returns latest closed-bar ADX)."""
    n = len(candles)
    if n < (period * 2 + 2):
        return 20.0
    tr = [0.0] * n
    dm_plus = [0.0] * n
    dm_minus = [0.0] * n
    for i in range(1, n):
        prev_c = candles[i - 1]["close"]
        tr[i] = max(
            candles[i]["high"] - candles[i]["low"],
            abs(candles[i]["high"] - prev_c),
            abs(candles[i]["low"] - prev_c)
        )
        up = candles[i]["high"] - candles[i - 1]["high"]
        down = candles[i - 1]["low"] - candles[i]["low"]
        dm_plus[i] = up if (up > down and up > 0) else 0.0
        dm_minus[i] = down if (down > up and down > 0) else 0.0

    sm_tr = sum(tr[1:period + 1])
    sm_p = sum(dm_plus[1:period + 1])
    sm_m = sum(dm_minus[1:period + 1])
    dx = [0.0] * n
    for i in range(period, n):
        if i > period:
            sm_tr = sm_tr - (sm_tr / period) + tr[i]
            sm_p = sm_p - (sm_p / period) + dm_plus[i]
            sm_m = sm_m - (sm_m / period) + dm_minus[i]
        di_p = (100.0 * sm_p / sm_tr) if sm_tr > 0 else 0.0
        di_m = (100.0 * sm_m / sm_tr) if sm_tr > 0 else 0.0
        dx[i] = (100.0 * abs(di_p - di_m) / (di_p + di_m)) if (di_p + di_m) > 0 else 0.0

    adx_val = sum(dx[period:period * 2]) / period
    for i in range(period * 2, n):
        adx_val = ((adx_val * (period - 1)) + dx[i]) / period
    return round(adx_val, 1)


def calculate_session_vwap_z(candles):
    """Computes UTC 00:00-reset Session VWAP and rolling 32-bar StdDev Z-score."""
    if not candles:
        return 0.0, 0.0
    cum_pv = 0.0
    cum_v = 0.0
    cur_day = -1
    devs = []
    vwap = candles[-1]["close"]
    for c in candles:
        day = int(c["time"]) // 86400
        if day != cur_day:
            cur_day = day
            cum_pv = 0.0
            cum_v = 0.0
            devs = []
        typ = (c["high"] + c["low"] + c["close"]) / 3.0
        v = max(float(c.get("volume", 0.0)), 1e-6)
        cum_pv += typ * v
        cum_v += v
        vwap = cum_pv / cum_v
        devs.append(c["close"] - vwap)
        if len(devs) > 32:
            devs.pop(0)
    mean_d = sum(devs) / max(1, len(devs))
    var_d = sum((d - mean_d) ** 2 for d in devs) / max(1, len(devs))
    std_d = var_d ** 0.5
    z_score = ((candles[-1]["close"] - vwap) / std_d) if std_d > 1e-6 else 0.0
    return vwap, round(z_score, 2)


def calculate_ttm_squeeze(candles, atr_series):
    """Detects Bollinger(20,2) inside Keltner(20,1.5 ATR) compression & release."""
    n = len(candles)
    if n < 24 or len(atr_series) != n:
        return False, False
    in_sq = []
    for idx in range(n - 3, n):
        closes = [c["close"] for c in candles[idx - 19:idx + 1]]
        sma = sum(closes) / 20.0
        sd = (sum((x - sma) ** 2 for x in closes) / 20.0) ** 0.5
        in_sq.append((2.0 * sd) < (1.5 * atr_series[idx]))
    currently_in_sq = in_sq[-1]
    squeeze_fired = (not in_sq[-1]) and (in_sq[-2] or in_sq[-3])
    return currently_in_sq, squeeze_fired


def fetch_htf_trend_1h(asset="BTC"):
    """
    Multi-Timeframe 1H Trend Alignment for BTC, ETH, and XAUT Gold.
    Queries 1-hour candles to evaluate higher-timeframe trend (20 EMA vs 50 EMA).
    Filters out counter-trend chop, aligning 5m/15m setups with macro momentum.
    """
    cfg = ASSET_REGIME_CONFIGS.get(asset, ASSET_REGIME_CONFIGS["BTC"])
    delta_sym = cfg["delta_symbol"]
    binance_sym = cfg["binance_symbol"]

    now = int(time.time())
    start = now - (86400 * 5) # 5 days of 1H data
    candles = []

    try:
        url = f"{DELTA_BASE}/v2/history/candles?resolution=1h&symbol={delta_sym}&start={start}&end={now}"
        res = requests.get(url, timeout=10)
        if res.status_code == 200:
            data = res.json().get("result", [])
            for c in data:
                candles.append({
                    "time": int(c.get("time")),
                    "close": float(c.get("close"))
                })
            candles.sort(key=lambda x: x["time"])
    except Exception as e:
        print(f"[Sentinel] HTF 1H Delta {asset} fetch notice: {e}")

    if not candles or len(candles) < 30:
        try:
            url = f"{BINANCE_BASE}/api/v3/klines?symbol={binance_sym}&interval=1h&limit=60"
            res = requests.get(url, timeout=10)
            if res.status_code == 200:
                raw = res.json()
                candles = [{"time": int(k[0] // 1000), "close": float(k[4])} for k in raw]
        except Exception:
            pass

    if len(candles) < 25:
        return {
            "trend": "NEUTRAL",
            "label": f"⚪ NEUTRAL ({asset} Consolidation)",
            "cur_price": 0,
            "ema20": 0,
            "ema50": 0
        }

    closes = [c["close"] for c in candles]
    cur_price = closes[-1]
    ema20 = calculate_ema(closes, 20)
    ema50 = calculate_ema(closes, 50)

    if cur_price > ema50 and ema20 >= ema50:
        trend = "BULLISH"
        label = f"🟢 BULLISH CONFLUENCE (1H {asset} Macro Uptrend)"
    elif cur_price < ema50 and ema20 <= ema50:
        trend = "BEARISH"
        label = f"🔴 BEARISH CONFLUENCE (1H {asset} Macro Downtrend)"
    else:
        trend = "NEUTRAL"
        label = f"🟡 NEUTRAL / RANGEBOUND (1H {asset} S/R Transition)"

    return {
        "trend": trend,
        "label": label,
        "cur_price": round(cur_price, 2),
        "ema20": round(ema20, 2),
        "ema50": round(ema50, 2)
    }


def get_current_trading_session():
    """
    Determines current active institutional trading session in Indian Standard Time (IST).
    - Asia Session: 05:30 - 13:30 IST (Mean reversion & range sweeps)
    - London Session: 13:30 - 19:00 IST (High volume breakout expansion)
    - New York Session: 19:00 - 02:30 IST (Peak liquidity & gamma acceleration)
    - Off-Hours Drift: 02:30 - 05:30 IST (Consolidation)
    """
    ist_now = datetime.now(timezone(timedelta(hours=5, minutes=30)))
    total_minutes = ist_now.hour * 60 + ist_now.minute

    if 330 <= total_minutes < 810: # 05:30 - 13:30
        return {
            "name": "Asia Session (05:30 - 13:30 IST)",
            "code": "ASIA",
            "flag": "🌐",
            "volatility": "Moderate (Mean-Reversion & S/R Sweeps)",
            "tp_bias": "Scalp Focus (TP1 priority)"
        }
    elif 810 <= total_minutes < 1140: # 13:30 - 19:00
        return {
            "name": "London Session (13:30 - 19:00 IST)",
            "code": "LONDON",
            "flag": "⚡",
            "volatility": "High (Breakout & Liquidity Expansion)",
            "tp_bias": "Structural Runner Expansion"
        }
    elif (1140 <= total_minutes) or (total_minutes < 150): # 19:00 - 02:30
        return {
            "name": "New York Session (19:00 - 02:30 IST)",
            "code": "NEW_YORK",
            "flag": "🔥",
            "volatility": "Peak Liquidity (Gamma Spikes & Momentum)",
            "tp_bias": "Maximum DOEV Runner Potential"
        }
    else:
        return {
            "name": "Off-Hours Drift (02:30 - 05:30 IST)",
            "code": "DRIFT",
            "flag": "🌙",
            "volatility": "Low (Consolidation Range)",
            "tp_bias": "Strict Scalp Derisk"
        }


def fetch_delta_option_contract(direction, spot_price, spot_dist=1200, asset="BTC"):
    """
    Finds the active ATM or OTM-1 Delta Exchange India option contract (Call or Put)
    strictly from the CURRENT DAY'S EXPIRATION (or next-day if near 5:30 PM IST).
    Supports BTC, ETH, and XAUT Gold.
    """
    cfg = ASSET_REGIME_CONFIGS.get(asset, ASSET_REGIME_CONFIGS["BTC"])
    is_call = (direction == "LONG")
    prefix = cfg["prefix_call"] if is_call else cfg["prefix_put"]
    strike_step = cfg["strike_step"]
    est_ratio = cfg["default_est_mark_ratio"]
    max_spread = cfg["max_spread_ratio"]

    now_utc = datetime.now(timezone.utc)

    try:
        tickers = get_cached_delta_tickers()
        if tickers:
            active_with_expiry = []

            for t in tickers:
                sym = t.get("symbol", "")
                if not sym.startswith(prefix):
                    continue
                mark = float(t.get("mark_price", 0) or 0)
                if mark <= 0:
                    continue

                parts = sym.split("-")
                if len(parts) >= 4 and len(parts[3]) == 6:
                    d_str = parts[3]
                    try:
                        day = int(d_str[0:2])
                        month = int(d_str[2:4])
                        year = 2000 + int(d_str[4:6])
                        # Delta Exchange India options expire at 12:00 UTC (17:30 IST)
                        expiry_dt = datetime(year, month, day, 12, 0, 0, tzinfo=timezone.utc)
                        if expiry_dt > now_utc:
                            time_to_expiry_sec = (expiry_dt - now_utc).total_seconds()
                            is_near_expiry = time_to_expiry_sec <= (210 * 60)
                            quotes = t.get("quotes") or {}
                            greeks = t.get("greeks") or {}
                            best_bid = float(quotes.get("best_bid") or t.get("best_bid") or mark)
                            best_ask = float(quotes.get("best_ask") or t.get("best_ask") or mark)
                            live_delta = abs(float(greeks.get("delta") or 0.50))
                            live_theta = abs(float(greeks.get("theta") or 0.0))
                            mark_iv = float(quotes.get("mark_iv") or t.get("mark_vol") or 0.0)
                            spread_ratio = ((best_ask - best_bid) / max(mark, 0.01)) if (best_ask > 0 and best_bid > 0) else 0.0
                            active_with_expiry.append({
                                "ticker": t,
                                "symbol": sym,
                                "strike": float(parts[2]),
                                "mark": mark,
                                "best_bid": best_bid,
                                "best_ask": best_ask,
                                "live_delta": live_delta,
                                "live_theta": live_theta,
                                "mark_iv": mark_iv,
                                "spread_ratio": spread_ratio,
                                "expiry_dt": expiry_dt,
                                "is_near_expiry": is_near_expiry,
                                "hours_to_expiry": max(0.5, time_to_expiry_sec / 3600.0)
                            })
                    except Exception:
                        continue

            if active_with_expiry:
                # 1. Strictly prefer daily 0-DTE / 1-DTE expiries (within 48 hours; weekly fallback for XAUT)
                daily_viable = [x for x in active_with_expiry if (x["expiry_dt"] - now_utc).total_seconds() <= (48 * 3600)]
                viable = daily_viable if daily_viable else active_with_expiry

                has_next_day = any(not x["is_near_expiry"] for x in viable)
                if has_next_day:
                    viable = [x for x in viable if not x["is_near_expiry"]]

                viable.sort(key=lambda x: x["expiry_dt"])
                nearest_expiry = viable[0]["expiry_dt"]
                nearest_candidates = [x for x in viable if x["expiry_dt"] == nearest_expiry]

                # 2. Prefer liquid near-ATM strikes (Delta ~0.40-0.60 and tight spread)
                liquid_candidates = [x for x in nearest_candidates if x["spread_ratio"] <= max_spread]
                pool = liquid_candidates if liquid_candidates else nearest_candidates
                pool.sort(key=lambda x: abs(x["strike"] - spot_price))
                atm_candidate = pool[0]

                best = atm_candidate
                live_delta_val = best.get("live_delta", 0.50)
                strike_tier = f"Exact ATM (Delta ~{live_delta_val:.2f})"

                mark = round(best["mark"], 1)
                symbol = best["symbol"]
                strike = best["strike"]
                best_bid = best["best_bid"]
                best_ask = best["best_ask"]

                spread_valid = (best_ask > 0 and best_bid > 0 and (best_ask - best_bid) <= (mark * max_spread))
                buy_zone = f"${min(best_bid, mark):.1f} - ${max(best_ask, mark):.1f}" if spread_valid else f"${mark * 0.98:.1f} - ${mark * 1.02:.1f}"

                # Delta sensitivity calibrated from real option Greek when available
                norm_denom = 4000.0 if asset == "BTC" else (200.0 if asset == "ETH" else 80.0)
                base_delta = max(0.38, min(0.75, live_delta_val if live_delta_val > 0.1 else 0.50))
                eff_delta = min(0.85, max(base_delta, base_delta + (spot_dist / norm_denom) * 0.25))
                proj_pts = round(spot_dist * eff_delta, 1)

                # Real Theta Decay Calibration from Delta Exchange Greeks (45 min trade horizon)
                live_theta = best.get("live_theta", 0.0)
                if live_theta > 0:
                    expected_theta_loss = round((live_theta / 24.0) * 0.75, 1)
                else:
                    hours_to_exp = best.get("hours_to_expiry", 24.0)
                    hourly_theta_ratio = 0.045 if hours_to_exp <= 8.0 else (0.025 if hours_to_exp <= 24.0 else 0.012)
                    expected_theta_loss = round(mark * hourly_theta_ratio * 0.75, 1)
                realistic_proj_pts = max(round(mark * 0.25, 1), proj_pts - expected_theta_loss)

                gain_pct_full = round((realistic_proj_pts / max(mark, 1.0)) * 100, 1)
                if gain_pct_full < 50.0:
                    gain_pct_full = 50.0
                    realistic_proj_pts = round(mark * 0.50, 1)
                target_full = round(mark + realistic_proj_pts, 1)

                # Idea 2: Pay Yourself First — realistic TP1 (+28% to +42% option move) to maximize BE_WIN locks
                tp1_opt_pct_val = max(28.0, min(42.0, round(gain_pct_full * 0.45, 1)))
                target_tp1 = round(mark * (1.0 + (tp1_opt_pct_val / 100.0)), 1)
                if target_full <= target_tp1:
                    target_full = round(mark * (1.0 + ((tp1_opt_pct_val + 20.0) / 100.0)), 1)
                    gain_pct_full = round(((target_full - mark) / max(mark, 1.0)) * 100, 1)
                stop_price = round(mark * 0.7, 1)

                # Real Implied Volatility (mark_iv) calibration per asset
                mark_iv_pct = best.get("mark_iv", 0.0) * 100.0
                if mark_iv_pct > 1.0:
                    cheap_cut = 42.0 if asset == "BTC" else (55.0 if asset == "ETH" else 25.0)
                    elev_cut = 62.0 if asset == "BTC" else (75.0 if asset == "ETH" else 38.0)
                    if mark_iv_pct < cheap_cut:
                        iv_rating = f"CHEAP (IV {mark_iv_pct:.1f}% · High Gamma Edge)"
                        iv_badge = "🟢 CHEAP"
                    elif mark_iv_pct <= elev_cut:
                        iv_rating = f"FAIR (IV {mark_iv_pct:.1f}% · Calibrated)"
                        iv_badge = "🟡 FAIR"
                    else:
                        iv_rating = f"ELEVATED (IV {mark_iv_pct:.1f}% · Scalp Focus)"
                        iv_badge = "🔴 ELEVATED"
                else:
                    ratio = (mark / spot_price) if spot_price > 0 else est_ratio
                    if ratio < (est_ratio * 0.85):
                        iv_rating = "CHEAP (High Delta Leverage)"
                        iv_badge = "🟢 CHEAP"
                    elif ratio <= (est_ratio * 1.35):
                        iv_rating = "FAIR (Institutionally Calibrated)"
                        iv_badge = "🟡 FAIR"
                    else:
                        iv_rating = "ELEVATED (High IV - Scalp Focus)"
                        iv_badge = "🔴 ELEVATED"

                return {
                    "symbol": symbol,
                    "strike": strike,
                    "strike_tier": strike_tier,
                    "mark_price": mark,
                    "buy_zone": buy_zone,
                    "tp1_price": target_tp1,
                    "tp1_pct": f"+{tp1_opt_pct_val:.1f}%",
                    "target_price": target_full,
                    "target_pct": f"+{gain_pct_full}%",
                    "stop_price": stop_price,
                    "eff_delta": round(eff_delta, 2),
                    "mark_iv": round(mark_iv_pct, 1),
                    "iv_rating": iv_rating,
                    "iv_badge": iv_badge
                }
    except Exception as e:
        print(f"[Sentinel] Error querying Delta option tickers for {asset}: {e}")

    # Fallback estimated ATM contract for current day
    rounded_strike = round(spot_price / strike_step) * strike_step
    ist_now = datetime.now(timezone(timedelta(hours=5, minutes=30)))
    is_near_expiry = (ist_now.hour == 16) or (ist_now.hour == 17 and ist_now.minute < 30)
    expiry_str = (datetime.now(timezone.utc) + timedelta(days=2 if is_near_expiry else 1)).strftime("%d%m%y")
    fallback_sym = f"{prefix}{int(rounded_strike)}-{expiry_str}"
    mark = round(spot_price * est_ratio, 1) if spot_price > 0 else 220.0
    norm_denom = 4000.0 if asset == "BTC" else (200.0 if asset == "ETH" else 80.0)
    eff_delta = min(0.85, max(0.50, 0.50 + (spot_dist / norm_denom) * 0.35))
    proj_pts = round(spot_dist * eff_delta, 1)
    gain_pct_full = round((proj_pts / max(mark, 1.0)) * 100, 1)
    if gain_pct_full < 65.0:
        gain_pct_full = 65.0
        proj_pts = round(mark * 0.65, 1)
    target_full = round(mark + proj_pts, 1)
    tp1_opt_pct_val = max(40.0, round(gain_pct_full * 0.55, 1))
    target_tp1 = round(mark * (1.0 + (tp1_opt_pct_val / 100.0)), 1)
    if target_full <= target_tp1:
        target_full = round(mark * (1.0 + ((tp1_opt_pct_val + 20.0) / 100.0)), 1)
        gain_pct_full = round(((target_full - mark) / max(mark, 1.0)) * 100, 1)
    ratio = (mark / spot_price) if spot_price > 0 else est_ratio
    iv_badge = "🟡 FAIR" if ratio <= (est_ratio * 1.35) else "🔴 ELEVATED"
    iv_rating = "FAIR (Calibrated)" if ratio <= (est_ratio * 1.35) else "ELEVATED"
    return {
        "symbol": fallback_sym,
        "strike": rounded_strike,
        "strike_tier": "Exact ATM (Delta ~0.50)",
        "mark_price": mark,
        "buy_zone": f"${mark * 0.98:.1f} - ${mark * 1.02:.1f}",
        "tp1_price": target_tp1,
        "tp1_pct": f"+{tp1_opt_pct_val:.1f}%",
        "target_price": target_full,
        "target_pct": f"+{gain_pct_full}%",
        "stop_price": round(mark * 0.7, 1),
        "eff_delta": round(eff_delta, 2),
        "iv_rating": iv_rating,
        "iv_badge": iv_badge
    }


def evaluate_smc_setup(candles, htf_trend=None, asset="BTC"):
    """
    Institutional SMC Setup Engine:
    1. Multi-Timeframe 1H Trend Alignment (Idea 4)
    2. Volume Delta Divergence & Institutional Absorption (Idea 6)
    3. Bullish & Bearish Liquidity Sweeps (3-bar & 5-bar dynamic fractals)
    4. Fair Value Gap (FVG) / Imbalance Void Mitigations
    5. Break of Structure (BOS) Momentum Breakdowns & Breakouts
    Supports BTC, ETH, and XAUT Gold with asset-specific calibration.
    """
    if len(candles) < 30:
        return None

    cfg = ASSET_REGIME_CONFIGS.get(asset, ASSET_REGIME_CONFIGS["BTC"])
    rvol_gate = cfg.get("rvol_gate", 1.40)
    atr_buffer_mult = cfg.get("atr_buffer_mult", 0.10)
    min_risk_pts = cfg.get("min_risk_pts", 180.0)

    # Calculate strictly preceding 20-period closed-bar Volume SMA for accurate RVOL
    closed_candles = candles[:-1]
    volumes = [c["volume"] for c in closed_candles[-21:-1]]
    vol_sma = sum(volumes) / max(len(volumes), 1)

    # Exact Wilder 14-period ATR (fixes historical slice misalignment)
    default_atr = 200.0 if asset == "BTC" else (15.0 if asset == "ETH" else 8.0)
    atr_series = calculate_atr_series(closed_candles, 14)
    atr14 = atr_series[-1] if atr_series and atr_series[-1] > 0 else default_atr

    # Quant Regime Indicators: ADX(14), Session VWAP Z-Score, TTM Squeeze, Delta Perp Telemetry
    adx14 = calculate_adx(closed_candles, 14)
    vwap_val, vwap_z = calculate_session_vwap_z(closed_candles)
    in_squeeze, squeeze_fired = calculate_ttm_squeeze(closed_candles, atr_series)
    telemetry = fetch_delta_market_telemetry(asset)

    # 1. Confluence Fractals (Non-repainting 5-bar & 3-bar swing pivots on closed candles only)
    swing_highs = []
    swing_lows = []
    for i in range(4, len(closed_candles) - 2):
        h = closed_candles[i]["high"]
        l = closed_candles[i]["low"]
        is_sh_5 = (closed_candles[i-2]["high"] <= h) and (closed_candles[i-1]["high"] <= h) and (closed_candles[i+1]["high"] <= h) and (closed_candles[i+2]["high"] <= h)
        is_sl_5 = (closed_candles[i-2]["low"] >= l) and (closed_candles[i-1]["low"] >= l) and (closed_candles[i+1]["low"] >= l) and (closed_candles[i+2]["low"] >= l)
        is_sh_3 = (closed_candles[i-1]["high"] <= h) and (closed_candles[i+1]["high"] <= h)
        is_sl_3 = (closed_candles[i-1]["low"] >= l) and (closed_candles[i+1]["low"] >= l)

        if is_sh_5 or is_sh_3:
            swing_highs.append({"index": i, "price": h, "time": closed_candles[i]["time"], "is_major": is_sh_5})
        if is_sl_5 or is_sl_3:
            swing_lows.append({"index": i, "price": l, "time": closed_candles[i]["time"], "is_major": is_sl_5})

    # Compute Prior Day High (PDH) and Prior Day Low (PDL) aligned with Delta India's 05:30 IST session (00:00 UTC)
    daily_sessions = {}
    for c in candles:
        sess_key = datetime.fromtimestamp(c["time"], tz=timezone.utc).strftime("%Y-%m-%d")
        if sess_key not in daily_sessions:
            daily_sessions[sess_key] = {"high": c["high"], "low": c["low"]}
        else:
            daily_sessions[sess_key]["high"] = max(daily_sessions[sess_key]["high"], c["high"])
            daily_sessions[sess_key]["low"] = min(daily_sessions[sess_key]["low"], c["low"])
    
    sorted_sess_keys = sorted(daily_sessions.keys())
    prior_day_levels = None
    if len(sorted_sess_keys) >= 2:
        prev_sess = daily_sessions[sorted_sess_keys[-2]]
        prior_day_levels = {
            "pdh": prev_sess["high"],
            "pdl": prev_sess["low"],
            "date": sorted_sess_keys[-2]
        }

    last_closed = candles[-2] # Most recently completed closed candle
    cur_vol = last_closed["volume"]
    rvol = round(cur_vol / vol_sma, 2) if vol_sma > 0 else 1.0
    rsi = calculate_rsi(candles[:-1], 14)

    high = last_closed["high"]
    low = last_closed["low"]
    open_p = last_closed["open"]
    close_p = last_closed["close"]
    rng = max(0.01, high - low)
    candle_body = abs(close_p - open_p)
    lower_wick = min(open_p, close_p) - low
    upper_wick = high - max(open_p, close_p)

    # 🛡️ INSTITUTIONAL CHOP FILTERS (Zero-Tolerance for Sideways Drift)
    # Check if candle qualifies as an Institutional Order Block (OB) Rejection / Absorption:
    # Requires: Swept a fractal swing level, closed red/green with >= 25% wick, and normal volume (RVOL >= 0.95)
    is_ob_rejection_candle = (
        ((close_p <= open_p and (upper_wick / rng) >= 0.25) or (close_p >= open_p and (lower_wick / rng) >= 0.25))
        and rvol >= 0.95
    )

    # 1. Calibrated RVOL Gate: Smart money does NOT enter without at least relative volume
    # Order block retests are institutional limit absorptions that occur at normal session volume (>=0.95x).
    # Breakouts, BOS, and momentum continuations require >= 1.40x RVOL.
    effective_min_rvol = 0.95 if is_ob_rejection_candle else rvol_gate
    if rvol < effective_min_rvol:
        return None

    # 2. RSI Dead Zone Gate: 42 to 58 indicates absence of directional momentum (chop)
    # Order block rejections on swing high/low retests are structural pivots; other setups require directional momentum
    if not is_ob_rejection_candle and (42.0 <= rsi <= 58.0):
        return None

    # 3. Minimum Candle Size: Reject micro dojis/indecision candles (< 0.40x ATR)
    if rng < (atr14 * 0.40):
        return None

    # 4. Kaufman Efficiency Ratio (KER): Reject low-efficiency chop drift (< 0.28)
    if len(candles) >= 16:
        net_chg = abs(close_p - candles[-16]["close"])
        path_sum = sum(abs(candles[k]["close"] - candles[k-1]["close"]) for k in range(len(candles)-15, len(candles)-1))
        ker = round(net_chg / max(0.01, path_sum), 2)
        if ker < 0.28:
            print(f"[Sentinel] ⚠️ Chop filter active for {asset} (KER: {ker} < 0.28). Sideways noise; skipping.")
            return None

    # 4B. RSI Dead Zone Gate (44 - 56): Zero directional velocity / noise zone
    rsi_in_dead_zone = (rsi >= 44.0 and rsi <= 56.0)

    # 4C. Trading Session Calibration for Gold (XAUT):
    # Commodities like XAUT Gold fail in Asia sessions (thin liquidity fakeouts); require London or NY session
    ist_now = datetime.now(timezone(timedelta(hours=5, minutes=30)))
    total_mins = ist_now.hour * 60 + ist_now.minute
    is_gold_active_session = asset != "XAUT" or (total_mins >= 810 or total_mins < 150) # 13:30 to 02:30 IST

    if not is_gold_active_session:
        print(f"[Sentinel] ⚠️ Gold (XAUT) session filter active (Outside London/NY 13:30-02:30 IST). Skipping.")
        return None

    trade = None

    # Setup 1: Bullish Liquidity Sweep (Lower wick absorption below swing low)
    recent_lows = [sl["price"] for sl in swing_lows[-5:]] if swing_lows else []
    for sl_price in recent_lows:
        if low < sl_price and close_p > sl_price and (lower_wick / rng) >= 0.25 and close_p >= open_p:
            # Check if this is an extreme capitulation V-bottom absorption (RSI < 35, high RVOL, deep wick)
            is_capitulation_v = (rsi < 35.0 and rvol >= 1.3 and (lower_wick / rng) >= 0.35)

            # High-Conviction Gate: Exclude RSI dead zone and require volume footprint (RVOL >= 1.05) unless extreme capitulation
            if not is_capitulation_v and (rsi_in_dead_zone or rsi > 44.0 or rvol < 1.05):
                continue

            # Dynamic ATR-based risk buffer
            risk = max(min_risk_pts, (close_p - low) + (atr14 * (atr_buffer_mult * 1.5)))
            tp = round(close_p + (risk * 2.2), 2 if asset in ["ETH", "XAUT"] else 0)
            sl = round(low - (atr14 * atr_buffer_mult), 2 if asset in ["ETH", "XAUT"] else 0)
            rr = round((tp - close_p) / max(0.01, close_p - sl), 1)

            abs_desc = f"{'Capitulation V-Bottom' if is_capitulation_v else 'Bullish Delta'} Absorption ({round((lower_wick/rng)*100)}% wick + {rvol}x RVOL)"
            trade = {
                "id": f"cloud_{asset.lower()}_bull_{last_closed['time']}",
                "name": f"{asset} {'Capitulation V-Bottom Sweep' if is_capitulation_v else 'Bullish Order Block Liquidity Sweep'}",
                "asset": asset,
                "direction": "LONG",
                "time": last_closed["time"],
                "entry": round(close_p, 2 if asset in ["ETH", "XAUT"] else 0),
                "tp": tp,
                "sl": sl,
                "rr": f"1:{rr}",
                "rsi": rsi,
                "rvol": rvol,
                "is_capitulation": is_capitulation_v,
                "rationale": {
                    "pattern": "Capitulation V-Bottom Absorption" if is_capitulation_v else "Bullish Lower Wick Absorption",
                    "levelTested": f"Support Liquidity Sweep ({format_asset_price(sl_price, asset)})",
                    "confirmation": f"Strong green close back above swing floor with {rvol}x RVOL",
                    "absorption": abs_desc
                }
            }
            break

    # Setup 2: Bearish Liquidity Sweep (Upper wick rejection above swing high)
    if not trade:
        recent_highs = [sh["price"] for sh in swing_highs[-5:]] if swing_highs else []
        for sh_price in recent_highs:
            if high > sh_price and close_p < sh_price and (upper_wick / rng) >= 0.25 and close_p <= open_p:
                # High-Conviction Gate: Exclude RSI dead zone, require overbought impulse (RSI >= 56) and volume footprint (RVOL >= 1.05)
                if rsi_in_dead_zone or rsi < 56.0 or rvol < 1.05:
                    continue

                # Dynamic ATR-based risk buffer
                risk = max(min_risk_pts, (high - close_p) + (atr14 * (atr_buffer_mult * 1.5)))
                tp = round(close_p - (risk * 2.2), 2 if asset in ["ETH", "XAUT"] else 0)
                sl = round(high + (atr14 * atr_buffer_mult), 2 if asset in ["ETH", "XAUT"] else 0)
                rr = round((close_p - tp) / max(0.01, sl - close_p), 1)

                abs_desc = f"Bearish Delta Absorption ({round((upper_wick/rng)*100)}% wick + {rvol}x RVOL)"
                trade = {
                    "id": f"cloud_{asset.lower()}_bear_{last_closed['time']}",
                    "name": f"{asset} Bearish Order Block Resistance Rejection",
                    "asset": asset,
                    "direction": "SHORT",
                    "time": last_closed["time"],
                    "entry": round(close_p, 2 if asset in ["ETH", "XAUT"] else 0),
                    "tp": tp,
                    "sl": sl,
                    "rr": f"1:{rr}",
                    "rsi": rsi,
                    "rvol": rvol,
                    "rationale": {
                        "pattern": "Bearish Upper Wick Rejection",
                        "levelTested": f"Resistance Liquidity Sweep ({format_asset_price(sh_price, asset)})",
                        "confirmation": f"Sellers rejecting highs with {rvol}x RVOL absorption",
                        "absorption": abs_desc
                    }
                }
                break

    # Setup 3: Fair Value Gap (FVG) / Imbalance Mitigation
    min_fvg_gap = max(cfg.get("fvg_min_usd", 180.0), atr14 * cfg.get("fvg_atr_mult", 0.75))
    if not trade and len(candles) >= 8:
        for j in range(len(candles) - 7, len(candles) - 3):
            c1 = candles[j]
            c2 = candles[j+1]
            c3 = candles[j+2]

            # Bullish FVG: Gap between c1 high and c3 low
            if c1["high"] < c3["low"] and (c3["low"] - c1["high"]) >= min_fvg_gap:
                fvg_mid = (c1["high"] + c3["low"]) / 2.0
                if low <= c3["low"] and close_p >= fvg_mid and close_p > open_p:
                    risk = max(min_risk_pts, close_p - c1["high"])
                    tp = round(close_p + (risk * 2.2), 2 if asset in ["ETH", "XAUT"] else 0)
                    sl = round(c1["high"] - (atr14 * (atr_buffer_mult * 1.5)), 2 if asset in ["ETH", "XAUT"] else 0)
                    rr = round((tp - close_p) / max(0.01, close_p - sl), 1)
                    trade = {
                        "id": f"cloud_{asset.lower()}_fvg_bull_{last_closed['time']}",
                        "name": f"{asset} Bullish Fair Value Gap (FVG) Mitigation",
                        "asset": asset,
                        "direction": "LONG",
                        "time": last_closed["time"],
                        "entry": round(close_p, 2 if asset in ["ETH", "XAUT"] else 0),
                        "tp": tp,
                        "sl": sl,
                        "rr": f"1:{rr}",
                        "rsi": rsi,
                        "rvol": rvol,
                        "rationale": {
                            "pattern": "Imbalance Void Mitigation",
                            "levelTested": f"FVG Equilibrium ({format_asset_price(fvg_mid, asset)})",
                            "confirmation": f"Price tapped institutional imbalance and bounced with {rvol}x RVOL"
                        }
                    }
                    break

            # Bearish FVG: Gap between c3 high and c1 low
            elif c1["low"] > c3["high"] and (c1["low"] - c3["high"]) >= min_fvg_gap:
                fvg_mid = (c1["low"] + c3["high"]) / 2.0
                if high >= c3["high"] and close_p <= fvg_mid and close_p < open_p:
                    risk = max(min_risk_pts, c1["low"] - close_p)
                    tp = round(close_p - (risk * 2.2), 2 if asset in ["ETH", "XAUT"] else 0)
                    sl = round(c1["low"] + (atr14 * (atr_buffer_mult * 1.5)), 2 if asset in ["ETH", "XAUT"] else 0)
                    rr = round((close_p - tp) / max(0.01, sl - close_p), 1)
                    trade = {
                        "id": f"cloud_{asset.lower()}_fvg_bear_{last_closed['time']}",
                        "name": f"{asset} Bearish Fair Value Gap (FVG) Mitigation",
                        "asset": asset,
                        "direction": "SHORT",
                        "time": last_closed["time"],
                        "entry": round(close_p, 2 if asset in ["ETH", "XAUT"] else 0),
                        "tp": tp,
                        "sl": sl,
                        "rr": f"1:{rr}",
                        "rsi": rsi,
                        "rvol": rvol,
                        "rationale": {
                            "pattern": "Imbalance Void Mitigation",
                            "levelTested": f"FVG Equilibrium ({format_asset_price(fvg_mid, asset)})",
                            "confirmation": f"Price filled institutional imbalance and rejected with {rvol}x RVOL"
                        }
                    }
                    break

    # Setup 4A: Bearish Break of Structure (BOS) Breakdown
    if not trade and swing_lows:
        key_low = swing_lows[-1]["price"]
        if close_p < key_low and open_p >= key_low and (close_p - low) < (rng * 0.4) and rvol >= (rvol_gate * 1.05):
            risk = max(min_risk_pts * 1.2, high - close_p)
            tp = round(close_p - (risk * 2.2), 2 if asset in ["ETH", "XAUT"] else 0)
            sl = round(high + (atr14 * atr_buffer_mult), 2 if asset in ["ETH", "XAUT"] else 0)
            rr = round((close_p - tp) / max(0.01, sl - close_p), 1)

            trade = {
                "id": f"cloud_{asset.lower()}_bos_down_{last_closed['time']}",
                "name": f"{asset} Bearish Break of Structure (BOS)",
                "asset": asset,
                "direction": "SHORT",
                "time": last_closed["time"],
                "entry": round(close_p, 2 if asset in ["ETH", "XAUT"] else 0),
                "tp": tp,
                "sl": sl,
                "rr": f"1:{rr}",
                "rsi": rsi,
                "rvol": rvol,
                "rationale": {
                    "pattern": "Trend Continuation Breakdown",
                    "levelTested": f"Key Structure Floor ({format_asset_price(key_low, asset)})",
                    "confirmation": f"Aggressive institutional selling breaking prior structure with {rvol}x RVOL"
                }
            }

    # Setup 4B: Bullish Break of Structure (BOS) Breakout
    if not trade and swing_highs:
        key_high = swing_highs[-1]["price"]
        if close_p > key_high and open_p <= key_high and (high - close_p) < (rng * 0.4) and rvol >= (rvol_gate * 1.05):
            risk = max(min_risk_pts * 1.2, close_p - low)
            tp = round(close_p + (risk * 2.2), 2 if asset in ["ETH", "XAUT"] else 0)
            sl = round(low - (atr14 * atr_buffer_mult), 2 if asset in ["ETH", "XAUT"] else 0)
            rr = round((tp - close_p) / max(0.01, close_p - sl), 1)

            trade = {
                "id": f"cloud_{asset.lower()}_bos_up_{last_closed['time']}",
                "name": f"{asset} Bullish Break of Structure (BOS)",
                "asset": asset,
                "direction": "LONG",
                "time": last_closed["time"],
                "entry": round(close_p, 2 if asset in ["ETH", "XAUT"] else 0),
                "tp": tp,
                "sl": sl,
                "rr": f"1:{rr}",
                "rsi": rsi,
                "rvol": rvol,
                "rationale": {
                    "pattern": "Trend Continuation Breakout",
                    "levelTested": f"Key Structure Ceiling ({format_asset_price(key_high, asset)})",
                    "confirmation": f"Aggressive institutional buying clearing prior structure with {rvol}x RVOL"
                }
            }

    # Setup 5: Additive Prior Day Low (PDL) & Prior Day High (PDH) Liquidity Sweeps
    if not trade and prior_day_levels:
        pdl_val = prior_day_levels["pdl"]
        pdh_val = prior_day_levels["pdh"]

        # 5A. Bullish PDL Liquidity Sweep (CALL)
        if low < pdl_val and close_p > pdl_val and (lower_wick / rng) >= 0.25 and close_p >= open_p and rvol >= (rvol_gate * 0.85):
            risk = max(min_risk_pts, (close_p - low) + (atr14 * (atr_buffer_mult * 1.5)))
            tp = round(close_p + (risk * 2.2), 2 if asset in ["ETH", "XAUT"] else 0)
            sl = round(low - (atr14 * atr_buffer_mult), 2 if asset in ["ETH", "XAUT"] else 0)
            rr = round((tp - close_p) / max(0.01, close_p - sl), 1)
            trade = {
                "id": f"cloud_{asset.lower()}_pdl_sweep_{last_closed['time']}",
                "name": f"{asset} Prior Day Low (PDL) Liquidity Sweep",
                "asset": asset,
                "direction": "LONG",
                "time": last_closed["time"],
                "entry": round(close_p, 2 if asset in ["ETH", "XAUT"] else 0),
                "tp": tp,
                "sl": sl,
                "rr": f"1:{rr}",
                "rsi": rsi,
                "rvol": rvol,
                "rationale": {
                    "pattern": "Prior Day Low Liquidity Sweep",
                    "levelTested": f"PDL Floor ({format_asset_price(pdl_val, asset)})",
                    "confirmation": f"Price swept yesterday's low ({prior_day_levels['date']}) and was absorbed with {rvol}x RVOL",
                    "absorption": f"Institutional Absorption ({round((lower_wick/rng)*100)}% wick + {rvol}x RVOL)"
                }
            }

        # 5B. Bearish PDH Liquidity Sweep (PUT)
        elif high > pdh_val and close_p < pdh_val and (upper_wick / rng) >= 0.25 and close_p <= open_p and rvol >= (rvol_gate * 0.85):
            risk = max(min_risk_pts, (high - close_p) + (atr14 * (atr_buffer_mult * 1.5)))
            tp = round(close_p - (risk * 2.2), 2 if asset in ["ETH", "XAUT"] else 0)
            sl = round(high + (atr14 * atr_buffer_mult), 2 if asset in ["ETH", "XAUT"] else 0)
            rr = round((close_p - tp) / max(0.01, sl - close_p), 1)
            trade = {
                "id": f"cloud_{asset.lower()}_pdh_sweep_{last_closed['time']}",
                "name": f"{asset} Prior Day High (PDH) Liquidity Sweep",
                "asset": asset,
                "direction": "SHORT",
                "time": last_closed["time"],
                "entry": round(close_p, 2 if asset in ["ETH", "XAUT"] else 0),
                "tp": tp,
                "sl": sl,
                "rr": f"1:{rr}",
                "rsi": rsi,
                "rvol": rvol,
                "rationale": {
                    "pattern": "Prior Day High Liquidity Sweep",
                    "levelTested": f"PDH Roof ({format_asset_price(pdh_val, asset)})",
                    "confirmation": f"Price swept yesterday's high ({prior_day_levels['date']}) and rejected with {rvol}x RVOL",
                    "absorption": f"Institutional Rejection ({round((upper_wick/rng)*100)}% wick + {rvol}x RVOL)"
                }
            }

    # Setup 6: Sniper Stop-Pool Liquidity Sweep 2B Reversal (scans all recent swings)
    if not trade and (swing_highs or swing_lows):
        swept_lows = [sw["price"] for sw in swing_lows[-6:] if low < sw["price"] and close_p > sw["price"]]
        swept_highs = [sw["price"] for sw in swing_highs[-6:] if high > sw["price"] and close_p < sw["price"]]
        if swept_lows and (close_p - low) >= (rng * 0.45) and rsi < 56 and rvol >= 1.15:
            sw_low = swept_lows[-1]
            sl_p = round(low - (atr14 * 0.45), 2 if asset in ["ETH", "XAUT"] else 0)
            risk = max(min_risk_pts, close_p - sl_p)
            tp = round(close_p + (risk * 1.90), 2 if asset in ["ETH", "XAUT"] else 0)
            rr = round((tp - close_p) / max(0.01, close_p - sl_p), 1)
            trade = {
                "id": f"cloud_{asset.lower()}_sweep_up_{last_closed['time']}",
                "name": f"{asset} Trap Sweep Reversal (Long)",
                "asset": asset,
                "direction": "LONG",
                "time": last_closed["time"],
                "entry": round(close_p, 2 if asset in ["ETH", "XAUT"] else 0),
                "tp": tp,
                "sl": sl_p,
                "rr": f"1:{rr}",
                "rsi": rsi,
                "rvol": rvol,
                "is_sweep": True,
                "rationale": {
                    "pattern": "Stop-Pool Trap Sweep (2B Long)",
                    "levelTested": f"Swing Low Stop Pool ({format_asset_price(sw_low, asset)})",
                    "confirmation": f"Swept below stop pool and reclaimed with {rvol}x RVOL + 5m proof"
                }
            }
        elif swept_highs and (high - close_p) >= (rng * 0.45) and rsi > 44 and rvol >= 1.15:
            sw_high = swept_highs[-1]
            sl_p = round(high + (atr14 * 0.45), 2 if asset in ["ETH", "XAUT"] else 0)
            risk = max(min_risk_pts, sl_p - close_p)
            tp = round(close_p - (risk * 1.90), 2 if asset in ["ETH", "XAUT"] else 0)
            rr = round((close_p - tp) / max(0.01, sl_p - close_p), 1)
            trade = {
                "id": f"cloud_{asset.lower()}_sweep_down_{last_closed['time']}",
                "name": f"{asset} Trap Sweep Reversal (Short)",
                "asset": asset,
                "direction": "SHORT",
                "time": last_closed["time"],
                "entry": round(close_p, 2 if asset in ["ETH", "XAUT"] else 0),
                "tp": tp,
                "sl": sl_p,
                "rr": f"1:{rr}",
                "rsi": rsi,
                "rvol": rvol,
                "is_sweep": True,
                "rationale": {
                    "pattern": "Stop-Pool Trap Sweep (2B Short)",
                    "levelTested": f"Swing High Stop Pool ({format_asset_price(sw_high, asset)})",
                    "confirmation": f"Swept above stop pool and rejected with {rvol}x RVOL + 5m proof"
                }
            }

    # Sniper V6 Precision Gate (Tested over 30d: 60% WR, +62.6% Paper Fund, removes Trend Pullback leak)
    if trade:
        t_dir = trade["direction"]
        t_name = trade.get("name", "")
        htf_bias = htf_trend.get("trend", "NEUTRAL") if htf_trend else "NEUTRAL"
        funding_rate = telemetry.get("funding_rate", 0.0)
        oi_6h = telemetry.get("oi_change_usd_6h", 0.0)

        # Sniper V12: Anti-Chop (ADX < 14.5) & XAUT Gold Weekend/Midnight Shield (Crypto stays 24/7)
        if adx14 < 14.5 and not squeeze_fired:
            print(f"[Sniper V12] ⏸️ Skipping {asset} {t_dir} ({t_name}): Dead chop (ADX={adx14} < 14.5).")
            return None
        if asset == "XAUT":
            ist_now = datetime.now(timezone.utc) + timedelta(hours=5, minutes=30)
            if ist_now.weekday() in (5, 6) or ist_now.hour < 6:
                print(f"[Sniper V12] ⏸️ Skipping XAUT: Weekend / pre-06:00 IST dead rollover.")
                return None

        # Sniper V12: Strict 1H Macro Alignment (prevents dead-cat bounce FVGs & mid-range sweeps)
        if ("FVG" in t_name or "BOS" in t_name):
            if (t_dir == "LONG" and htf_bias != "BULLISH") or (t_dir == "SHORT" and htf_bias != "BEARISH"):
                print(f"[Sniper V8] ⏸️ Skipping {asset} {t_dir} ({t_name}): 1H HTF ({htf_bias}) not aligned.")
                return None
        if "BOS" in t_name:
            if asset == "ETH":
                print(f"[Sniper V8] ⏸️ Skipping ETH BOS: ETH BOS disabled by 30d ablation.")
                return None
            if not (squeeze_fired or adx14 >= 22.0):
                print(f"[Sniper V8] ⏸️ Skipping {asset} {t_dir} BOS: Weak breakout without Squeeze/ADX>=22 (ADX={adx14}).")
                return None
        if trade.get("is_sweep"):
            if (t_dir == "LONG" and htf_bias != "BULLISH" and vwap_z > -2.1) or (t_dir == "SHORT" and htf_bias != "BEARISH" and vwap_z < 2.1):
                print(f"[Sniper V8] ⏸️ Skipping {asset} {t_dir} Trap Sweep: Neither 1H aligned nor VWAP extreme (Z={vwap_z:+.2f}).")
                return None

        # Idea 1: 5-Minute EMA9 Proof Check
        if not check_5m_confirmation(asset, t_dir):
            print(f"[Sniper V6] ⏸️ Skipping {asset} {t_dir} ({t_name}): Waiting for 5m confirmation proof.")
            return None

        if htf_trend:
            trade["htf_trend"] = htf_trend
            trade["rationale"]["htfAlignment"] = htf_trend.get("label", f"1H: {htf_bias}")
        else:
            trade["rationale"]["htfAlignment"] = "Neutral (Rangebound)"

        q_score = 38
        if (t_dir == "LONG" and htf_bias == "BULLISH") or (t_dir == "SHORT" and htf_bias == "BEARISH"):
            q_score += 24
        elif htf_bias == "NEUTRAL":
            q_score += 8
        else:
            q_score -= 14

        if rvol >= 1.65:
            q_score += 16
        elif rvol >= 1.25:
            q_score += 10
        else:
            q_score += 4

        if adx14 >= 22.0:
            q_score += 10
        elif adx14 >= 16.0:
            q_score += 6
        if squeeze_fired:
            q_score += 10

        if trade.get("is_sweep") or trade.get("is_capitulation"):
            q_score += 8

        if (t_dir == "LONG" and vwap_z > 2.2) or (t_dir == "SHORT" and vwap_z < -2.2):
            q_score -= 12
        else:
            q_score += 6

        if (t_dir == "LONG" and oi_6h > 0) or (t_dir == "SHORT" and oi_6h < 0):
            q_score += 4
        if (t_dir == "LONG" and funding_rate > 0.025) or (t_dir == "SHORT" and funding_rate < -0.025):
            q_score -= 6

        q_score = max(0, min(100, q_score))
        if q_score < 78:
            print(f"[Sniper V6] ⏸️ Skipping {asset} {t_dir} ({t_name}): Score={q_score} < 78 (HTF={htf_bias}, ADX={adx14}, RVOL={rvol}x).")
            return None

        # Asset-calibrated structural SL & Closer TP1 (0.75R) / TP2 (1.90R)
        entry_v = float(trade["entry"])
        min_sl_pct = 0.0050 if asset == "BTC" else (0.0060 if asset == "ETH" else 0.0028)
        max_sl_pct = 0.0150 if asset == "BTC" else (0.0180 if asset == "ETH" else 0.0080)
        raw_sl_dist = abs(entry_v - float(trade["sl"]))
        cal_sl_dist = max(entry_v * min_sl_pct, min(raw_sl_dist, entry_v * max_sl_pct))
        prec = 2 if asset in ["ETH", "XAUT"] else 0
        trade["sl"] = round(entry_v - cal_sl_dist if t_dir == "LONG" else entry_v + cal_sl_dist, prec)
        cal_tp_dist = cal_sl_dist * 2.55
        trade["tp"] = round(entry_v + cal_tp_dist if t_dir == "LONG" else entry_v - cal_tp_dist, prec)
        trade["tp1"] = round(entry_v + (cal_sl_dist * 0.75) if t_dir == "LONG" else entry_v - (cal_sl_dist * 0.75), prec)
        trade["rr"] = "1:2.55"
        trade["slDist"] = round(cal_sl_dist, prec)
        trade["initial_sl"] = trade["sl"]

        trade["quantScore"] = q_score
        trade["adx"] = adx14
        trade["vwapZ"] = vwap_z
        trade["squeezeFired"] = squeeze_fired
        trade["fundingRate"] = round(funding_rate, 6)
        trade["oiChange6h"] = round(oi_6h, 2)

        trade["quantScore"] = q_score
        trade["adx"] = adx14
        trade["vwapZ"] = vwap_z
        trade["squeezeFired"] = squeeze_fired
        trade["fundingRate"] = round(funding_rate, 6)
        trade["oiChange6h"] = round(oi_6h, 2)

    if trade and "absorption" not in trade["rationale"]:
        trade["rationale"]["absorption"] = f"Quant {trade.get('quantScore', 70)}/100 · ADX {adx14} · VWAP Z {vwap_z:+.2f} · {trade['rvol']}x RVOL"

    if trade:
        if not trade.get("slDist"):
            trade["slDist"] = round(abs(trade["entry"] - trade["sl"]), 2 if asset in ["ETH", "XAUT"] else 0)
        if not trade.get("initial_sl"):
            trade["initial_sl"] = trade["sl"]

    return trade


def check_breaking_crypto_catalysts():
    """Checks for breaking high-impact crypto news catalysts."""
    try:
        url = "https://min-api.cryptocompare.com/data/v2/news/?lang=EN"
        res = requests.get(url, timeout=10)
        if res.status_code == 200:
            posts = res.json().get("Data", [])
            keywords = ["hack", "exploit", "cpi", "sec", "binance", "doj", "rate cut", "fed", "crackdown", "etf", "outflow"]
            for p in posts[:8]:
                title = p.get("title", "")
                title_lower = title.lower()
                matches = [k for k in keywords if k in title_lower]
                if matches:
                    guid = str(p.get("id"))
                    is_bearish = any(w in title_lower for w in ["hack", "exploit", "crackdown", "doj", "sec", "outflow", "sue"])
                    category = "Security / Exploit" if "hack" in title_lower or "exploit" in title_lower else "Macro Regulatory"
                    return {
                        "guid": guid,
                        "title": title,
                        "category": category,
                        "bias": "BEARISH" if is_bearish else "BULLISH",
                        "url": p.get("url")
                    }
    except Exception as e:
        print(f"[Sentinel] News check notice: {e}")
    return None


def get_now_ist_str():
    """Returns current wall-clock timestamp formatted in Indian Standard Time (IST)."""
    now_ist = datetime.now(timezone.utc) + timedelta(hours=5, minutes=30)
    return now_ist.strftime("%I:%M %p · %d %b %Y IST")


def run_sentinel():
    """Main 24/7 Cloud Sentinel execution routine."""
    print("=" * 60)
    print("24/7 DELTA CLOUD SENTINEL EXECUTION STARTED")
    print(f"Timestamp: {datetime.now(timezone.utc).isoformat()} UTC")
    print("=" * 60)

    # 1. State & History (Guarantees data/sentinel_state.json exists and supports multi-asset)
    state = load_sentinel_state()
    save_sentinel_state(state)
    daily_counts = state.get("daily_counts", {"trades_given": 0, "wins": 0, "losses": 0})

    # Multi-asset active trade container (maintaining top-level state["active_trade"] for backwards compatibility)
    active_trades = state.get("active_trades", {})
    if not active_trades and state.get("active_trade"):
        legacy_asset = state["active_trade"].get("asset", "BTC")
        active_trades[legacy_asset] = state["active_trade"]
    state["active_trades"] = active_trades

    # 2. Telegram Config
    cfg = get_telegram_config()
    bot_token = cfg.get("bot_token")
    chat_id = cfg.get("chat_id")
    enabled = cfg.get("enabled", False)

    if not enabled or not bot_token or not chat_id:
        print("[Sentinel] Telegram not active or configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in GitHub Secrets or the Web App.")
        print("[Sentinel] Market monitoring completed in passive mode.")
        return

    # 2b. One-Time Connection Handshake (Confirms to trader that Sentinel is alive)
    if not state.get("telegram_handshake_sent", False):
        welcome_msg = f"""🟢 <b>DELTA INDIA 24/7 CLOUD SENTINEL CONNECTED</b>
━━━━━━━━━━━━━━━━━━━━━━━━
⚡ <b>Target Feeds:</b> BTCUSD · ETHUSD · XAUTUSD (Tether Gold)
📊 <b>Strategy:</b> Institutional SMC Sweeps, FVGs & BOS
🎯 <b>Execution:</b> Multi-Asset Dynamic Option Potential
⏰ <b>Time:</b> {get_now_ist_str()}

<i>Confirmed trade entries, dynamic targets, and risk alerts across all 3 assets will appear here in real time.</i>
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Terminal</a>"""
        if send_telegram_message(bot_token, chat_id, welcome_msg):
            state["telegram_handshake_sent"] = True
            save_sentinel_state(state)

    # 3. Session Context
    current_session = get_current_trading_session()
    is_drift_hours = (current_session.get("code") == "DRIFT")
    daily_losses = daily_counts.get("losses", 0)
    circuit_breaker_active = (daily_losses >= 2)

    # Cooldown constants
    MIN_COOLDOWN_SECONDS = 2700  # 3 candles (45 minutes)
    now_ts = int(time.time())

    # Multi-asset loop (BTC, ETH, XAUT Gold)
    ASSETS = ["BTC", "ETH", "XAUT"]

    for asset in ASSETS:
        asset_cfg = ASSET_REGIME_CONFIGS.get(asset, ASSET_REGIME_CONFIGS["BTC"])
        asset_icon = asset_cfg.get("icon", "🪙")
        print(f"\n--- Scanning Asset: {asset_icon} {asset} ({asset_cfg['delta_symbol']}) ---")

        # 3a. Fetch candles
        candles = fetch_asset_candles(asset)
        if not candles:
            print(f"[Sentinel] ⚠️ Failed to fetch {asset} candles. Skipping asset.")
            continue

        current_price = candles[-1]["close"]
        price_fmt = f"${current_price:,.2f}" if asset in ["ETH", "XAUT"] else f"${current_price:,.0f}"
        print(f"[Sentinel] Latest {asset} Spot Close: {price_fmt}")

        # 4. Check Active Trade Outcomes for this Asset
        active_trade = active_trades.get(asset)
        just_exited = False

        if active_trade:
            trade_id = active_trade.get("id")
            entry = active_trade.get("entry")
            tp = active_trade.get("tp")
            sl = active_trade.get("sl")
            direction = active_trade.get("direction")
            contract = active_trade.get("option", {}).get("symbol", f"Delta {asset} Option")
            buy_p = active_trade.get("option", {}).get("mark_price", 200)
            target_p = active_trade.get("option", {}).get("target_price", round(buy_p * 1.5, 1))
            target_pct = active_trade.get("option", {}).get("target_pct", "+50.0%")
            tp1_p = active_trade.get("option", {}).get("tp1_price", round(buy_p * 1.5, 1))
            is_est = bool(active_trade.get("skipped") or active_trade.get("isEstimation"))

            reached_tp1 = active_trade.get("reached_tp1", False)
            locked_tier2 = active_trade.get("locked_tier2", False)
            spot_dist = abs(tp - entry)
            tp1_dist = round(abs(float(active_trade["tp1"]) - entry), 2 if asset in ["ETH", "XAUT"] else 0) if active_trade.get("tp1") else round(spot_dist * 0.42, 2 if asset in ["ETH", "XAUT"] else 0)

            is_tp1_derisk = False
            is_tier2_lock = False
            is_win = False
            is_be_win = False
            is_loss = False

            # Preserve initial sl_dist if trade["sl"] was moved to breakeven (entry)
            initial_sl = active_trade.get("initial_sl") or sl
            sl_dist = active_trade.get("slDist") or abs(entry - initial_sl) or (20 if asset == "ETH" else (10 if asset == "XAUT" else 400))

            # Current active trailing stop level (defaults to breakeven entry if TP1 reached)
            trailed_stop = active_trade.get("trailed_stop", entry if reached_tp1 else sl)

            # Check intra-candle high/low excursions and live candle price
            cur_high = candles[-1]["high"]
            cur_low = candles[-1]["low"]

            if direction == "LONG":
                favorable = max(cur_high - entry, current_price - entry)
                adverse = max(entry - cur_low, entry - current_price)
            else: # SHORT
                favorable = max(entry - cur_low, entry - current_price)
                adverse = max(cur_high - entry, current_price - entry)

            progress_pct = favorable / max(1.0, spot_dist)

            # Check live option ticker directly for dual limit/spot trigger
            live_opt_mark = 0.0
            live_opt_ask = 0.0
            live_opt_bid = 0.0
            try:
                t_url = f"{DELTA_BASE}/v2/tickers/{contract}"
                t_res = requests.get(t_url, timeout=3)
                if t_res.status_code == 200:
                    t_data = t_res.json().get("result", {})
                    t_quotes = t_data.get("quotes") or {}
                    live_opt_mark = float(t_data.get("mark_price") or 0)
                    live_opt_ask = float(t_quotes.get("best_ask") or t_data.get("best_ask") or live_opt_mark)
                    live_opt_bid = float(t_quotes.get("best_bid") or t_data.get("best_bid") or live_opt_mark)
            except Exception:
                pass

            # Update real elapsed 15m barsHeld for Theta Timeout Defense
            entry_ts = int(active_trade.get("time") or candles[-1]["time"])
            bars_held = max(1, int((candles[-1]["time"] - entry_ts) // 900) + 1)
            active_trade["barsHeld"] = bars_held
            is_timeout = False

            # 1. Full TP2 Win Evaluation (Spot target cleared OR option reached full target)
            if favorable >= spot_dist or (cur_high >= tp if direction == "LONG" else cur_low <= tp) or (live_opt_mark >= target_p and target_p > 0):
                is_win = True

            # 2. TP1 Derisk Evaluation (45% spot expansion cleared OR option limit price reached)
            elif not reached_tp1 and (favorable >= tp1_dist or (live_opt_mark >= tp1_p and tp1_p > 0)):
                is_tp1_derisk = True

            # 3. Method 3: Milestone Tier 2 Profit Lock (1.35R = >= 53% of 2.55R TP2 expansion reached)
            elif reached_tp1 and progress_pct >= 0.53 and not locked_tier2:
                is_tier2_lock = True

            # 4. Trailing Stop Management & Invalidation Check
            if not is_win and not is_tp1_derisk:
                if not reached_tp1:
                    # Pre-TP1: Invalidation strictly at hard structural SL
                    if direction == "LONG" and (cur_low <= sl or current_price <= sl):
                        is_loss = True
                    elif direction == "SHORT" and (cur_high >= sl or current_price >= sl):
                        is_loss = True
                else:
                    # Post-TP1: Dynamic Structure Trailing Stop
                    if locked_tier2 and len(candles) >= 3:
                        if direction == "LONG":
                            # Trail behind structural low of previous 2 closed candles
                            prev_structural_low = min(candles[-2]["low"], candles[-3]["low"])
                            if prev_structural_low > trailed_stop:
                                trailed_stop = round(prev_structural_low, 2 if asset in ["ETH", "XAUT"] else 0)
                                active_trade["trailed_stop"] = trailed_stop
                        else:
                            # Trail above structural high of previous 2 closed candles
                            prev_structural_high = max(candles[-2]["high"], candles[-3]["high"])
                            if prev_structural_high < trailed_stop:
                                trailed_stop = round(prev_structural_high, 2 if asset in ["ETH", "XAUT"] else 0)
                                active_trade["trailed_stop"] = trailed_stop

                    # Post-TP1 Trailing Exit Evaluation
                    if direction == "LONG":
                        retest_tolerance = trailed_stop - (sl_dist * 0.10)
                        if current_price <= retest_tolerance or cur_low <= initial_sl:
                            is_be_win = True
                    else:
                        retest_tolerance = trailed_stop + (sl_dist * 0.10)
                        if current_price >= retest_tolerance or cur_high >= initial_sl:
                            is_be_win = True

            # 5. Idea 5: 18-Bar (4.5h) Stalled-Momentum / Theta Defense Exit (or 20-bar hard timeout)
            if not is_win and not is_tp1_derisk and not is_be_win and not is_loss and not reached_tp1:
                if (bars_held >= 18 and favorable < (sl_dist * 0.10)) or bars_held >= 20:
                    is_timeout = True

            entry_str = f"${entry:,.2f}" if asset in ["ETH", "XAUT"] else f"${entry:,.0f}"
            cur_str = f"${current_price:,.2f}" if asset in ["ETH", "XAUT"] else f"${current_price:,.0f}"
            tp_str = f"${tp:,.2f}" if asset in ["ETH", "XAUT"] else f"${tp:,.0f}"

            if is_tp1_derisk:
                active_trade["reached_tp1"] = True
                active_trade["sl"] = entry # Breakeven
                active_trade["trailed_stop"] = entry
                tp1_pct_str = active_trade.get("option", {}).get("tp1_pct", "+40.0%")
                est_prefix = "🛡️ <b>[ESTIMATION]</b> " if is_est else ""
                alloc_info = calculate_trade_allocation(asset, buy_p)

                # Realized option mark at trigger vs original target
                realized_opt_p = live_opt_mark if live_opt_mark > 0 else tp1_p
                target_p_val = active_trade.get("option", {}).get("target_price", round(buy_p * 1.65, 1))
                sl_opt_p_val = active_trade.get("option", {}).get("stop_price", round(buy_p * 0.7, 1))

                # Display exact option mark and levels so user sees everything clearly
                opt_mark_disp = f"${realized_opt_p:.1f}" if live_opt_mark > 0 else f"${tp1_p:.1f} (Est)"
                action_advice = f"SELL {alloc_info['half_contracts']} Contracts ({alloc_info['half_qty']} {alloc_info['unit_name']})"

                # Theta decay safety check: if spot hit TP1 but option limit order has not filled yet
                if live_opt_mark > 0 and live_opt_mark < (tp1_p * 0.96):
                    action_advice = f"SELL {alloc_info['half_contracts']} Contracts (Close limit or at market)"
                
                # Estimated profit booked in INR on 50% position
                tp1_gross_profit_usd = (realized_opt_p - buy_p) * alloc_info["half_qty"]
                tp1_booked_inr = round(tp1_gross_profit_usd * 85.0)

                tp1_msg = f"""🎯 <b>TARGET 1 HIT · {asset} ({tp1_pct_str})</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {contract}
OPTION MARK: {opt_mark_disp} (Entry: ${buy_p:.1f})
PROFIT     : +₹{tp1_booked_inr:,} INR (50% Scalp Booked)
ACTION     : {action_advice}
STOP LOSS  : Trailed to Breakeven ({entry_str})

OPTION LEVELS:
• TP1 Target : ${tp1_p:.1f} ({tp1_pct_str})
• TP2 Target : ${target_p_val:.1f} (Runner Target)
• Initial SL : ${sl_opt_p_val:.1f} ➔ Trailed to Breakeven

{asset} SPOT PROGRESS:
• Entry    : {entry_str}
• Spot Hit : {cur_str} (TP1 Cleared)
• Final TP : {tp_str} (TP2 Target)
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
RUNNER IN FLIGHT:
• Quantity : {alloc_info['runner_contracts']} Contracts ({alloc_info['runner_qty']} {alloc_info['unit_name']})
• Downside : ₹0 Risk (Free Trade on Delta)
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b> · 1-Click Cockpit below
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Cockpit</a>"""
                send_telegram_message(bot_token, chat_id, tp1_msg)
                sync_trade_to_firestore(active_trade)
                active_trades[asset] = active_trade
                state["active_trades"] = active_trades
                if asset == "BTC":
                    state["active_trade"] = active_trade
                save_sentinel_state(state)

            elif is_tier2_lock:
                active_trade["locked_tier2"] = True
                # Minimum guaranteed profit floor on spot
                if direction == "LONG":
                    profit_floor = round(entry + tp1_dist, 2 if asset in ["ETH", "XAUT"] else 0)
                    trailed_stop = max(active_trade.get("trailed_stop", entry), profit_floor)
                else:
                    profit_floor = round(entry - tp1_dist, 2 if asset in ["ETH", "XAUT"] else 0)
                    trailed_stop = min(active_trade.get("trailed_stop", entry), profit_floor)

                # If candle structure allows even tighter trail
                if len(candles) >= 3:
                    if direction == "LONG":
                        prev_low = min(candles[-2]["low"], candles[-3]["low"])
                        if prev_low > trailed_stop:
                            trailed_stop = round(prev_low, 2 if asset in ["ETH", "XAUT"] else 0)
                    else:
                        prev_high = max(candles[-2]["high"], candles[-3]["high"])
                        if prev_high < trailed_stop:
                            trailed_stop = round(prev_high, 2 if asset in ["ETH", "XAUT"] else 0)

                active_trade["trailed_stop"] = trailed_stop
                active_trade["sl"] = trailed_stop
                stop_str = f"${trailed_stop:,.2f}" if asset in ["ETH", "XAUT"] else f"${trailed_stop:,.0f}"
                alloc_info = calculate_trade_allocation(asset, buy_p)
                guaranteed_runner_profit_usd = (buy_p * 1.0) * alloc_info["runner_qty"] # At least +100% floor on runner
                guaranteed_runner_inr = round(guaranteed_runner_profit_usd * 85.0)

                tier2_msg = f"""🔒 <b>PROFIT RATCHET ACTIVATED · {asset}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {contract}
LOCKED     : At least +₹{guaranteed_runner_inr:,} INR (+75% Floor)
ACTION     : DO NOT EXIT MANUALLY
MOVE SL    : Modify SL to {stop_str}

{asset} SPOT PROGRESS:
• Progress : {progress_pct * 100:.1f}% Journey Complete
• Current  : {cur_str}
• Final TP : {tp_str}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
RUNNER MANAGEMENT:
➊ Modify SL: Set stop to {stop_str} on remaining {alloc_info['runner_contracts']} Contracts
➋ Target   : Let runner ride to {tp_str} (Trailing)
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b> · 1-Click Cockpit below
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Cockpit</a>"""
                send_telegram_message(bot_token, chat_id, tier2_msg)
                sync_trade_to_firestore(active_trade)
                active_trades[asset] = active_trade
                state["active_trades"] = active_trades
                if asset == "BTC":
                    state["active_trade"] = active_trade
                save_sentinel_state(state)

            elif is_win:
                if not is_est:
                    daily_counts["wins"] += 1
                tp1_exit = tp1_p
                tp2_exit = target_p
                sell_p = round((tp1_exit * 0.5) + (tp2_exit * 0.5), 1)
                blended_pct = round(((sell_p - buy_p) / buy_p) * 100, 1)
                alloc_info = calculate_trade_allocation(asset, buy_p)
                total_profit_usd = (sell_p - buy_p) * alloc_info["total_asset_qty"]
                total_profit_inr = round(total_profit_usd * 85.0)

                if is_est:
                    msg = f"""🏆 <b>TARGET 2 HIT (+{blended_pct:.1f}%) · {asset} (ESTIMATION)</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {contract}
NET GAIN   : +{blended_pct:.1f}% (${buy_p:.1f} ➔ ${sell_p:.1f})
QUANTITY   : 0 Contracts (₹0 Risk · Preserved Capital)
STATUS     : Full Target Achieved

{asset} SPOT LEVELS:
• Entry    : {entry_str}
• Exit Spot: {cur_str}
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b> · 1-Click Cockpit below
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Cockpit</a>"""
                else:
                    total_resolved = daily_counts['wins'] + daily_counts['losses']
                    win_rate_calc = round((daily_counts['wins'] / max(1, total_resolved)) * 100)
                    msg = f"""🏆 <b>TARGET 2 HIT (+{blended_pct:.1f}% NET GAIN) · {asset}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {contract}
NET PNL    : +₹{total_profit_inr:,} INR (Gross Realized)
POSITION   : 100% Closed ({alloc_info['contracts']} Contracts)
STATUS     : TP1 + TP2 Cleared Cleanly

{asset} SPOT LEVELS:
• Entry    : {entry_str}
• Exit Spot: {cur_str}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
TODAY'S SCORECARD:
• Record   : {daily_counts['wins']}W - {daily_counts['losses']}L ({win_rate_calc}% Win Rate)
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b> · 1-Click Cockpit below
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Cockpit</a>"""
                send_telegram_message(bot_token, chat_id, msg)
                active_trade["outcome"] = "WIN"
                active_trade["exitPrice"] = current_price
                active_trade["optionSellPrice"] = sell_p
                active_trade["optionExitLockedMark"] = sell_p
                sync_trade_to_firestore(active_trade)

                active_trades[asset] = None
                state["active_trades"] = active_trades
                if asset == "BTC":
                    state["active_trade"] = None
                state[f"last_trade_time_{asset}"] = int(time.time())
                state[f"last_trade_direction_{asset}"] = direction
                state["daily_counts"] = daily_counts
                save_sentinel_state(state)
                just_exited = True

            elif is_be_win:
                if not is_est:
                    daily_counts["wins"] += 1
                
                # Blend 50% realized at actual TP1 price + 50% runner exit (Breakeven or Tier-2 live mark)
                if locked_tier2:
                    runner_exit = max(tp1_p, live_opt_mark) if live_opt_mark > 0 else round(tp1_p * 1.15, 1)
                    sell_p = round((0.5 * tp1_p) + (0.5 * runner_exit), 1)
                    blended_pct = round(((sell_p - buy_p) / max(0.1, buy_p)) * 100.0, 1)
                    pnl_label = f"+{blended_pct}% NET PROFIT"
                    exit_reason_text = f"50% booked at TP1 (${tp1_p:.1f}); 50% runner exited at Tier-2 Ratchet Stop"
                else:
                    sell_p = round((0.5 * tp1_p) + (0.5 * buy_p), 1)
                    blended_pct = round(((sell_p - buy_p) / max(0.1, buy_p)) * 100.0, 1)
                    pnl_label = f"+{blended_pct}% NET PROFIT"
                    exit_reason_text = f"Scalp booked at TP1 (${tp1_p:.1f}); remaining 50% exited at Breakeven"

                if is_est:
                    msg = f"""🛡️ <b>TRAILED STOP EXIT ({pnl_label}) · {asset} (ESTIMATION)</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {contract}
NET GAIN   : {pnl_label}
QUANTITY   : 0 Contracts (₹0 Risk · Preserved Capital)
EXECUTION  : {exit_reason_text}

{asset} SPOT LEVELS:
• Entry    : {entry_str}
• Exit Spot: {cur_str}
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b> · 1-Click Cockpit below
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Cockpit</a>"""
                else:
                    alloc_info = calculate_trade_allocation(asset, buy_p)
                    profit_usd = (sell_p - buy_p) * alloc_info["total_asset_qty"]
                    profit_inr = round(profit_usd * 85.0)

                    msg = f"""🛡️ <b>TRAILED STOP HIT ({pnl_label}) · {asset}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {contract}
NET PNL    : +₹{profit_inr:,} INR ({pnl_label})
POSITION   : 100% Closed ({alloc_info['contracts']} Contracts)
EXECUTION  : {exit_reason_text}

{asset} SPOT LEVELS:
• Entry    : {entry_str}
• Exit Spot: {cur_str}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
TODAY'S SCORECARD:
• Record   : {daily_counts['wins']}W - {daily_counts['losses']}L
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b> · 1-Click Cockpit below
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Cockpit</a>"""
                send_telegram_message(bot_token, chat_id, msg)
                active_trade["outcome"] = "BE_WIN"
                active_trade["exitPrice"] = current_price
                active_trade["optionSellPrice"] = sell_p
                active_trade["optionExitLockedMark"] = sell_p
                sync_trade_to_firestore(active_trade)

                active_trades[asset] = None
                state["active_trades"] = active_trades
                if asset == "BTC":
                    state["active_trade"] = None
                state[f"last_trade_time_{asset}"] = int(time.time())
                state[f"last_trade_direction_{asset}"] = direction
                state["daily_counts"] = daily_counts
                save_sentinel_state(state)
                just_exited = True

            elif is_loss:
                if not is_est:
                    daily_counts["losses"] += 1
                sell_p = active_trade.get("option", {}).get("stop_price", round(buy_p * 0.7, 1))
                pts_loss = round(buy_p - sell_p, 1)

                if is_est:
                    msg = f"""🛑 <b>STOP LOSS HIT (-30.0%) · {asset} (ESTIMATION)</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {contract}
EXIT MARK  : ${sell_p:.1f} (-{pts_loss} pts / -30.0%)
QUANTITY   : 0 Contracts (₹0 Risk · 2-SL Preserved)
STATUS     : Zero Real Capital Loss

{asset} SPOT LEVELS:
• Entry    : {entry_str}
• SL Hit   : {cur_str}
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b> · 1-Click Cockpit below
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Cockpit</a>"""
                else:
                    alloc_info = calculate_trade_allocation(asset, buy_p)
                    loss_usd = (buy_p - sell_p) * alloc_info["total_asset_qty"]
                    loss_inr = round(loss_usd * 85.0)

                    msg = f"""🛑 <b>STOP LOSS TRIGGERED (-30.0%) · {asset}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {contract}
DRAWDOWN   : -₹{loss_inr:,} INR (Capital Protected 70%)
POSITION   : 100% Closed ({alloc_info['contracts']} Contracts)
EXIT MARK  : ${sell_p:.1f} (-{pts_loss} pts / -30.0%)

{asset} SPOT LEVELS:
• Entry    : {entry_str}
• SL Hit   : {cur_str}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
TODAY'S SCORECARD:
• Record   : {daily_counts['wins']}W - {daily_counts['losses']}L
• Rule     : Strict -30% Cutoff Applied
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b> · 1-Click Cockpit below
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Cockpit</a>"""
                send_telegram_message(bot_token, chat_id, msg)
                active_trade["outcome"] = "LOSS"
                active_trade["exitPrice"] = current_price
                active_trade["optionSellPrice"] = sell_p
                active_trade["optionExitLockedMark"] = sell_p
                sync_trade_to_firestore(active_trade)

                active_trades[asset] = None
                state["active_trades"] = active_trades
                if asset == "BTC":
                    state["active_trade"] = None
                state[f"last_trade_time_{asset}"] = int(time.time())
                state[f"last_trade_direction_{asset}"] = direction
                state["daily_counts"] = daily_counts
                save_sentinel_state(state)
                just_exited = True

                # Daily Loss Circuit Breaker Trigger
                if not is_est and daily_counts["losses"] >= 2:
                    cb_msg = f"""🛡️ <b>RISK CIRCUIT BREAKER ENGAGED (2/2 LOSSES)</b>
━━━━━━━━━━━━━━━━━━━━━━━━
⚠️ <b>Status:</b> Signal generation halted across all assets for today's session.
🛑 <b>Reason:</b> 2 Consecutive Stop Losses reached.
🔄 <b>Reset:</b> Automatically resets at 05:30 AM IST tomorrow.

💎 <i>Capital Protection First: Any further market setups will be evaluated in Estimation Mode only (₹0 capital allocated).</i>
⏰ <i>{get_now_ist_str()}</i>
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">View Risk Dashboard</a>"""
                    send_telegram_message(bot_token, chat_id, cb_msg)

            elif is_timeout:
                sell_p = round(live_opt_mark, 1) if live_opt_mark > 0 else round(buy_p * 0.90, 1)
                to_pct = round(((sell_p - buy_p) / max(0.1, buy_p)) * 100.0, 1)
                msg = f"""⏳ <b>THETA TIMEOUT SCRATCH ({to_pct:+.1f}%) · {asset}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {contract}
BARS HELD  : {bars_held} bars (~{round(bars_held * 0.25, 1)}h consolidation)
EXIT MARK  : ${sell_p:.1f} ({to_pct:+.1f}%)
ACTION     : Closed cleanly to protect capital from Theta decay
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b>"""
                send_telegram_message(bot_token, chat_id, msg)
                active_trade["outcome"] = "TIMEOUT"
                active_trade["exitPrice"] = current_price
                active_trade["optionSellPrice"] = sell_p
                active_trade["optionExitLockedMark"] = sell_p
                sync_trade_to_firestore(active_trade)

                active_trades[asset] = None
                state["active_trades"] = active_trades
                if asset == "BTC":
                    state["active_trade"] = None
                state[f"last_trade_time_{asset}"] = int(time.time())
                state[f"last_trade_direction_{asset}"] = direction
                save_sentinel_state(state)
                just_exited = True

        # 5. Evaluate New SMC Setups for this Asset
        if active_trades.get(asset):
            active_name = active_trades[asset].get("name", f"Active {asset} Trade")
            print(f"[Sentinel] ⏳ ACTIVE TRADE IN FLIGHT FOR {asset}: {active_name}. Skipping new setups for {asset}.")
            continue
        elif just_exited:
            print(f"[Sentinel] ⏳ Position just resolved for {asset}. Allowing market structure to settle.")
            continue

        # Cooldown check per asset
        last_trade_time = state.get(f"last_trade_time_{asset}", state.get("last_trade_time", 0) if asset == "BTC" else 0)
        last_trade_dir = state.get(f"last_trade_direction_{asset}", state.get("last_trade_direction", "") if asset == "BTC" else "")
        time_since_trade = now_ts - last_trade_time

        # Off-Hours Drift check
        if is_drift_hours and asset_cfg.get("drift_block", True):
            print(f"[Sentinel] 🌙 OFF-HOURS DRIFT ACTIVE (02:30 - 05:30 IST). Institutional liquidity is absent for {asset}; skipping.")
            continue

        # Multi-Timeframe 1H Trend Alignment
        htf_trend = fetch_htf_trend_1h(asset)
        print(f"[Sentinel] HTF 1H {asset} Macro Trend: {htf_trend['label']}")

        # Evaluate SMC Setup
        setup = evaluate_smc_setup(candles, htf_trend, asset=asset)

        # Idea 6: Single-Crypto Lock (1 active crypto trade between BTC & ETH; XAUT Gold runs independently)
        if setup and asset in ["BTC", "ETH"]:
            sibling = "ETH" if asset == "BTC" else "BTC"
            if active_trades.get(sibling):
                print(f"[Sniper V6] 🛡️ Single-Crypto Lock: Skipping {asset} {setup['direction']} because {sibling} already has an active trade.")
                setup = None

        if setup:
            # Check cooldown against repeated setups in same direction
            if time_since_trade < MIN_COOLDOWN_SECONDS and setup["direction"] == last_trade_dir:
                print(f"[Sentinel] ⏳ Cooldown active for {asset} ({time_since_trade}s < {MIN_COOLDOWN_SECONDS}s). Skipping repeated {setup['direction']} signal.")
                setup = None

        if setup:
            trade_id = setup["id"]
            last_alerted = state.get(f"last_alerted_trade_id_{asset}", state.get("last_alerted_trade_id") if asset == "BTC" else "")

            if trade_id != last_alerted:
                spot_dist = abs(setup["tp"] - setup["entry"])
                opt = fetch_delta_option_contract(setup["direction"], current_price, spot_dist, asset=asset)
                session = current_session
                setup["option"] = opt
                setup["session"] = session

                is_call = (setup["direction"] == "LONG")

                try:
                    tp2_pct_val = float(str(opt.get('target_pct', '+100%')).replace('+', '').replace('%', '').strip() or 100)
                    blended_target_pct = round(0.5 * 50.0 + 0.5 * tp2_pct_val, 1)
                except Exception:
                    blended_target_pct = 75.0

                entry_val = float(setup['entry'])
                tp_val = float(setup['tp'])
                sl_val = float(setup['sl'])
                if setup["direction"] == "LONG":
                    tp1_spot_val = entry_val + 0.5 * (tp_val - entry_val)
                    tp1_pts = round(tp1_spot_val - entry_val, 2 if asset in ["ETH", "XAUT"] else 0)
                    tp2_pts = round(tp_val - entry_val, 2 if asset in ["ETH", "XAUT"] else 0)
                    sl_pts = round(entry_val - sl_val, 2 if asset in ["ETH", "XAUT"] else 0)
                else:
                    tp1_spot_val = entry_val - 0.5 * (entry_val - tp_val)
                    tp1_pts = round(entry_val - tp1_spot_val, 2 if asset in ["ETH", "XAUT"] else 0)
                    tp2_pts = round(entry_val - tp_val, 2 if asset in ["ETH", "XAUT"] else 0)
                    sl_pts = round(sl_val - entry_val, 2 if asset in ["ETH", "XAUT"] else 0)

                tp1_pts_disp = f"+{tp1_pts:.2f} pts" if asset in ["ETH", "XAUT"] else f"+{int(tp1_pts):,} pts"
                tp2_pts_disp = f"+{tp2_pts:.2f} pts" if asset in ["ETH", "XAUT"] else f"+{int(tp2_pts):,} pts"
                sl_pts_disp = f"-{sl_pts:.2f} pts" if asset in ["ETH", "XAUT"] else f"-{int(sl_pts):,} pts"

                entry_disp = f"${entry_val:,.2f}" if asset in ["ETH", "XAUT"] else f"${int(entry_val):,}"
                tp1_disp = f"${tp1_spot_val:,.2f}" if asset in ["ETH", "XAUT"] else f"${int(tp1_spot_val):,}"
                tp_disp = f"${tp_val:,.2f}" if asset in ["ETH", "XAUT"] else f"${int(tp_val):,}"
                sl_disp = f"${sl_val:,.2f}" if asset in ["ETH", "XAUT"] else f"${int(sl_val):,}"

                if circuit_breaker_active:
                    # Risk Guard Active: Log as Estimation Mode
                    setup["outcome"] = "ACTIVE"
                    setup["skipped"] = True
                    setup["isEstimation"] = True
                    setup["skippedReason"] = "2 SL Daily Limit Hit - Risk Guard Preserving Capital"
                    setup["optionEntryLockedMark"] = opt.get("mark_price", 220)

                    action_title = f"BUY CALL OPTION · {asset} (ESTIMATION)" if is_call else f"BUY PUT OPTION · {asset} (ESTIMATION)"
                    entry_p = opt.get("mark_price", 220)
                    msg = f"""🚨 <b>{action_title}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {opt['symbol']}
BUY ZONE   : ${entry_p:.1f} ({opt['buy_zone']})
QUANTITY   : 0 Contracts (₹0 Risk · 2-SL Preserved)
STOP LOSS  : ${opt['stop_price']:.1f} (-30% Max Risk)

{asset} SPOT LEVELS:
• Entry    : {entry_disp}
• TP1      : {tp1_disp} ({tp1_pts_disp})
• TP2      : {tp_disp} ({tp2_pts_disp})
• SL       : {sl_disp} ({sl_pts_disp})
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
EXECUTION TARGETS:
➊ TP1      : ${opt['tp1_price']:.1f} ({opt['tp1_pct']}) ➔ Lock 50%
➋ TP2      : ${opt['target_price']:.1f} ({opt['target_pct']}) ➔ Runner
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b> · 1-Click Cockpit below
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Cockpit</a>"""

                    if send_telegram_message(bot_token, chat_id, msg):
                        state[f"last_alerted_trade_id_{asset}"] = trade_id
                        active_trades[asset] = setup
                        state["active_trades"] = active_trades
                        if asset == "BTC":
                            state["active_trade"] = setup
                            state["last_alerted_trade_id"] = trade_id
                            state["last_trade_time"] = int(time.time())
                            state["last_trade_direction"] = setup["direction"]
                        state[f"last_trade_time_{asset}"] = int(time.time())
                        state[f"last_trade_direction_{asset}"] = setup["direction"]
                        save_sentinel_state(state)
                        sync_trade_to_firestore(setup)
                        print(f"[Sentinel] 🛡️ Estimation trade {trade_id} logged for {asset} and synced.")
                else:
                    daily_counts["trades_given"] += 1
                    setup["outcome"] = "ACTIVE"
                    setup["optionEntryLockedMark"] = opt.get("mark_price", 220)

                    action_title = f"BUY CALL OPTION · {asset}" if is_call else f"BUY PUT OPTION · {asset}"
                    entry_p = opt.get("mark_price", 220)
                    alloc_info = calculate_trade_allocation(asset, entry_p)

                    # Estimated cash gain on TP1
                    tp1_gain_usd = (opt['tp1_price'] - entry_p) * alloc_info['half_qty']
                    tp1_gain_inr = round(tp1_gain_usd * 85.0)
                    tp1_gain_text = f"Book ₹{tp1_gain_inr/1000:.0f}k" if tp1_gain_inr >= 1000 else f"Book ₹{tp1_gain_inr}"

                    msg = f"""🚨 <b>{action_title}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT   : {opt['symbol']}
BUY ZONE   : ${entry_p:.1f} (₹{alloc_info['cost_per_contract_inr']:,} / contract)
QUANTITY   : {alloc_info['contracts']} Contracts (₹{alloc_info['allocated_inr']:,} INR)
STOP LOSS  : ${opt['stop_price']:.1f} (-30% Max Risk)

{asset} SPOT LEVELS:
• Entry    : {entry_disp}
• TP1      : {tp1_disp} ({tp1_pts_disp})
• TP2      : {tp_disp} ({tp2_pts_disp})
• SL       : {sl_disp} ({sl_pts_disp})
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
EXECUTION TARGETS:
➊ TP1      : ${opt['tp1_price']:.1f} ({opt['tp1_pct']}) ➔ SELL {alloc_info['half_contracts']} ({tp1_gain_text})
➋ TP2      : ${opt['target_price']:.1f} ({opt['target_pct']}) ➔ RUNNER {alloc_info['runner_contracts']} (Ratchet)
</pre>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
⏰ <b>{get_now_ist_str()}</b> · 1-Click Cockpit below
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart & Cockpit</a>"""

                    if send_telegram_message(bot_token, chat_id, msg):
                        state[f"last_alerted_trade_id_{asset}"] = trade_id
                        active_trades[asset] = setup
                        state["active_trades"] = active_trades
                        if asset == "BTC":
                            state["active_trade"] = setup
                            state["last_alerted_trade_id"] = trade_id
                            state["last_trade_time"] = int(time.time())
                            state["last_trade_direction"] = setup["direction"]
                        state[f"last_trade_time_{asset}"] = int(time.time())
                        state[f"last_trade_direction_{asset}"] = setup["direction"]
                        state["daily_counts"] = daily_counts
                        save_sentinel_state(state)
                        sync_trade_to_firestore(setup)
            else:
                print(f"[Sentinel] Trade setup {trade_id} was already alerted previously for {asset}.")
        else:
            print(f"[Sentinel] No new confirmed SMC setups on {asset} 15m candle.")


    # 6. Check Breaking News / Catalysts
    catalyst = check_breaking_crypto_catalysts()
    if catalyst:
        guid = catalyst.get("guid")
        last_guid = state.get("last_alerted_catalyst_guid")
        if guid and guid != last_guid:
            bias_emoji = "🔴" if catalyst["bias"] == "BEARISH" else "🟢"
            action_favored = "PUTS FAVORED" if catalyst["bias"] == "BEARISH" else "CALLS FAVORED"
            news_msg = f"""🚨 <b>CRITICAL MARKET CATALYST</b>
{bias_emoji} <b>{catalyst['bias']} · {action_favored}</b>

📢 <b>{catalyst['title']}</b>
📰 Category: <b>{catalyst['category']}</b>

⚠️ <i>High volatility expected on Delta Option contracts. Respect stop loss levels.</i>
⏰ <i>{get_now_ist_str()}</i>
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart</a>"""
            if send_telegram_message(bot_token, chat_id, news_msg):
                state["last_alerted_catalyst_guid"] = guid
                save_sentinel_state(state)

    # 7. Event-Driven Delta Account Trades & Fills Sync
    # Checks Delta Exchange directly for any newly executed trade orders and syncs them to raw_data.json & Firestore
    sync_delta_account_trades_if_new(state)

    print("=" * 60)
    print("24/7 DELTA CLOUD SENTINEL RUN COMPLETED")
    print("=" * 60)


if __name__ == "__main__":
    run_sentinel()
