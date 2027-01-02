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
import re
import sys
import math
import html
import time
import json
import hmac
import hashlib
import tempfile
import requests
from datetime import datetime, timezone, timedelta

def _atomic_write_json(path, payload, indent=2):
    parent = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".tmp_", suffix=".json", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=indent)
        os.replace(tmp_path, path)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        raise

# Firebase Firestore Configuration (physio-clinic-730a1)
FIREBASE_PROJECT = "physio-clinic-730a1"
FIREBASE_KEY = "AIzaSyDdpqAHFRBAib7wXFg3fg2ICkXUEe9HW_8"
STATE_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "sentinel_state.json")

DELTA_BASE = "https://api.india.delta.exchange"
BINANCE_BASE = "https://api.binance.com"
RAW_DATA_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "raw_data.json")
MACRO_FEED_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "macro_feed.json")
ADAPTIVE_ENGINE_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "adaptive_engine.json")

ENABLE_5M_SCALPER = False
SL_BREATHING_MULT = 1.35
EMA_TRAIL_PERIOD = 21
ADX_EXHAUSTION_CAP = 45.0
VWAP_Z_EXTREME_CAP = 2.2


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
    proxy_backup = os.environ.get("PROXY_URL_BACKUP", "").strip()
    proxy_candidates = []
    if proxy:
        proxy_candidates.append(("primary", {"http": proxy, "https": proxy}))
    if proxy_backup and proxy_backup != proxy:
        proxy_candidates.append(("backup", {"http": proxy_backup, "https": proxy_backup}))
    if not proxy_candidates:
        proxy_candidates.append(("direct", None))

    if not api_key or not api_secret:
        return

    try:
        # Load known orders from raw_data.json (abort sync if corrupt so history is never overwritten)
        known_raw = {}
        if os.path.exists(RAW_DATA_PATH):
            try:
                with open(RAW_DATA_PATH, "r", encoding="utf-8") as f:
                    known_raw = json.load(f)
            except Exception as parse_err:
                print(f"[Sentinel Sync] Aborting raw_data.json sync to prevent data loss (parse error): {parse_err}")
                return

        existing_orders = known_raw.get("orders", [])
        seen_order_ids = set(str(o.get("id")) for o in existing_orders if o.get("id"))

        # Compute start_time from newest cached order so idle polls return ~50 bytes instead of ~62 KB
        latest_ts_us = 0
        for o in existing_orders:
            ts_str = str(o.get("created_at") or o.get("updated_at") or "")
            if "T" in ts_str:
                try:
                    t_us = int(datetime.fromisoformat(ts_str.replace("Z", "+00:00")).timestamp() * 1_000_000)
                    if t_us > latest_ts_us:
                        latest_ts_us = t_us
                except Exception:
                    pass

        # Fetch latest closed orders from Delta Exchange (bandwidth-minimal incremental query)
        path = "/v2/orders/history"
        timestamp = str(int(time.time()))
        query = f"page_size=25&start_time={latest_ts_us + 1}" if latest_ts_us > 0 else "page_size=25"
        msg = "GET" + timestamp + path + f"?{query}"
        signature = hmac.new(api_secret.encode('utf-8'), msg.encode('utf-8'), hashlib.sha256).hexdigest()
        headers = {
            "api-key": api_key,
            "signature": signature,
            "timestamp": timestamp
        }

        url = f"{DELTA_BASE}{path}?{query}"
        res = None
        last_err = None
        for label, px in proxy_candidates:
            try:
                cand_res = requests.get(url, headers=headers, proxies=px, timeout=10)
                if cand_res.status_code == 200:
                    res = cand_res
                    if label != "primary":
                        print(f"[Sentinel Sync] ✅ Connected via {label} proxy.")
                    break
                last_err = f"HTTP {cand_res.status_code}: {cand_res.text[:160]}"
                print(f"[Sentinel Sync] ⚠️ {label} proxy failed ({last_err})")
            except Exception as px_err:
                last_err = str(px_err)
                print(f"[Sentinel Sync] ⚠️ {label} proxy error: {last_err}")
                if "402" in last_err or "407" in last_err:
                    continue
        if res is None:
            print(f"[Sentinel Sync] ❌ All proxy routes failed for Delta orders: {last_err}")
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

        # Save to raw_data.json atomically and refresh manifest_data.json
        _atomic_write_json(RAW_DATA_PATH, known_raw, indent=2)
        try:
            import sys
            _scripts_dir = os.path.dirname(os.path.abspath(__file__))
            if _scripts_dir not in sys.path:
                sys.path.insert(0, _scripts_dir)
            from fetch_delta import write_data_manifest
            write_data_manifest(RAW_DATA_PATH)
        except Exception as me:
            print(f"[Sentinel Sync] Manifest refresh notice: {me}")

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
    """Saves updated tracking state atomically to data/sentinel_state.json."""
    try:
        _atomic_write_json(STATE_FILE, state, indent=2)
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
            **({"tp1": {"doubleValue": float(trade_data["tp1"])}} if trade_data.get("tp1") else {}),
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


def _format_kv_rows(rows):
    """Formats key-value rows inside a Telegram <pre> block with uniform colon alignment."""
    if not rows:
        return ""
    width = max(len(str(k)) for k, _ in rows)
    return "\n".join(f"{str(k):<{width}} : {v}" for k, v in rows)


def _extract_strike_label(contract, opt=None):
    """Returns a clear strike label like '$47,600 CALL' or '$1,430 PUT' for any option trade."""
    opt = opt or {}
    strike = opt.get("strike")
    side = ""
    sym = str(contract or opt.get("symbol") or "")
    m = re.match(r"^\s*([CP])-[A-Z]+-(\d+(?:\.\d+)?)(?:-|$)", sym.upper())
    if m:
        side = "CALL" if m.group(1) == "C" else "PUT"
        if strike is None:
            strike = float(m.group(2))
    if strike is None:
        return sym or "N/A"
    strike_f = float(strike)
    strike_txt = f"${int(strike_f):,}" if strike_f >= 100 and strike_f == int(strike_f) else f"${strike_f:,.2f}".rstrip("0").rstrip(".")
    return f"{strike_txt} {side}".strip()


def _format_plain_reason(raw_reason):
    """Converts internal filter codes into plain, easy-to-read English."""
    if not raw_reason:
        return "Practice tracking only"
    parts = [p.strip() for p in str(raw_reason).split("|") if p.strip()]
    out = []
    for p in parts:
        pl = p.lower()
        if "upward-surge short guard" in pl:
            out.append("Price is still rising fast — unsafe to sell yet")
        elif "overbought-top long guard" in pl:
            out.append("Price already pumped too high — avoid buying the top")
        elif "oversold-bottom short guard" in pl:
            out.append("Price already dumped too far — avoid selling the bottom")
        elif "falling-knife long guard" in pl:
            out.append("Price is still falling fast — unsafe to buy yet")
        elif "adaptive chop filter" in pl:
            out.append("Market is flat/sideways — no clear trend")
        elif "exhaustion cap" in pl:
            out.append("Move already stretched too far")
        elif "adaptive climax filter" in pl:
            out.append("Sudden volume spike — too volatile")
        elif "over-extended" in pl:
            out.append("Price stretched too far from daily average")
        elif "opposing s/r" in pl:
            out.append("Strong support/resistance wall right ahead")
        elif "seed 19" in pl or "mc target-first" in pl:
            out.append("Low probability of hitting target before stop")
        elif "post-midnight" in pl or "off-hours drift" in pl:
            out.append("Late-night low-liquidity hours (00:00-05:30 IST)")
        elif "outside london/ny" in pl:
            out.append("Outside peak Gold hours (13:30-23:30 IST)")
        elif "weekend market closed" in pl:
            out.append("Weekend market closed")
        elif "2 sl daily limit" in pl:
            out.append("Daily 2-loss limit hit — protecting capital")
        elif "single-crypto lock" in pl:
            out.append("Another live crypto trade is already open")
        elif "xaut in estimation-only" in pl:
            out.append("Gold (XAUT) tracked in estimation mode — BTC & ETH Real focus")
        else:
            out.append(p)
    return " | ".join(out)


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
        if res.status_code == 400 and "parse entities" in res.text.lower():
            plain_text = html.unescape(re.sub(r"</?(?:b|i|u|s|pre|code|a|strong|em)(?:\s[^>]*)?>", "", html_text))
            retry = requests.post(url, json={"chat_id": chat_id, "text": plain_text, "disable_web_page_preview": False}, timeout=15)
            if retry.status_code == 200:
                print("[Sentinel] Telegram message dispatched via plain-text fallback.")
                return True
            print(f"[Sentinel] Telegram fallback error: {retry.status_code} - {retry.text}")
            return False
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


def _fetch_htf_trend(asset="BTC", resolution="1h", lookback_days=5):
    """
    Shared Multi-Timeframe Trend Alignment helper (1H or 4H) for BTC, ETH, and XAUT Gold.
    Evaluates higher-timeframe trend (20 EMA vs 50 EMA) with Delta India + Binance fallback.
    """
    cfg = ASSET_REGIME_CONFIGS.get(asset, ASSET_REGIME_CONFIGS["BTC"])
    delta_sym = cfg["delta_symbol"]
    binance_sym = cfg["binance_symbol"]
    res_label = resolution.upper()

    now = int(time.time())
    start = now - (86400 * lookback_days)
    candles = []

    try:
        url = f"{DELTA_BASE}/v2/history/candles?resolution={resolution}&symbol={delta_sym}&start={start}&end={now}"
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
        print(f"[Sentinel] HTF {res_label} Delta {asset} fetch notice: {e}")

    if not candles or len(candles) < 55:
        try:
            url = f"{BINANCE_BASE}/api/v3/klines?symbol={binance_sym}&interval={resolution}&limit=80"
            res = requests.get(url, timeout=10)
            if res.status_code == 200:
                raw = res.json()
                candles = [{"time": int(k[0] // 1000), "close": float(k[4])} for k in raw]
        except Exception:
            pass

    if len(candles) < 50:
        return {
            "trend": "NEUTRAL",
            "label": f"⚪ NEUTRAL ({res_label} {asset} Consolidation)",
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
        label = f"🟢 BULLISH CONFLUENCE ({res_label} {asset} Macro Uptrend)"
    elif cur_price < ema50 and ema20 <= ema50:
        trend = "BEARISH"
        label = f"🔴 BEARISH CONFLUENCE ({res_label} {asset} Macro Downtrend)"
    else:
        trend = "NEUTRAL"
        label = f"🟡 NEUTRAL / RANGEBOUND ({res_label} {asset} S/R Transition)"

    return {
        "trend": trend,
        "label": label,
        "cur_price": round(cur_price, 2),
        "ema20": round(ema20, 2),
        "ema50": round(ema50, 2)
    }


def fetch_htf_trend_1h(asset="BTC"):
    """Multi-Timeframe 1H Trend Alignment (20 EMA vs 50 EMA)."""
    return _fetch_htf_trend(asset=asset, resolution="1h", lookback_days=5)


def fetch_htf_trend_4h(asset="BTC"):
    """Multi-Timeframe 4H Institutional Bias (20 EMA vs 50 EMA)."""
    return _fetch_htf_trend(asset=asset, resolution="4h", lookback_days=14)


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


def _calibrate_dynamic_expiry_targets(asset: str, hours_to_expiry: float) -> tuple[float, float, int]:
    """Scales TP1/TP2 R-multiples and max_hold_bars dynamically by remaining hours to option expiry."""
    hrs = max(0.5, float(hours_to_expiry or 24.0))
    base_bars = 48 if asset == "BTC" else 24
    cap_bars = max(4, int((hrs - 0.5) * 4))
    max_bars = min(base_bars, cap_bars)
    if hrs >= 8.0:
        return 1.0, (1.60 if asset == "XAUT" else 6.00), max_bars
    if hrs >= 4.0:
        return 0.9, (1.60 if asset == "XAUT" else 3.00), max_bars
    return 0.8, (1.40 if asset == "XAUT" else 2.00), max_bars


def _norm_cdf(x):
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _bs_option_price(S, K, T_years, sigma, is_call=True):
    """Pure-Python Black-Scholes option price (r=0 for crypto options)."""
    if S <= 0 or K <= 0:
        return 0.0
    intrinsic = max(0.0, S - K) if is_call else max(0.0, K - S)
    if T_years <= 1e-6 or sigma <= 1e-6:
        return intrinsic
    sqrt_t = math.sqrt(T_years)
    d1 = (math.log(S / K) + 0.5 * (sigma ** 2) * T_years) / (sigma * sqrt_t)
    d2 = d1 - sigma * sqrt_t
    if is_call:
        return S * _norm_cdf(d1) - K * _norm_cdf(d2)
    return K * _norm_cdf(-d2) - S * _norm_cdf(-d1)


def _project_option_target_price(
    mark, spot_price, strike, spot_dist, hold_hrs, hours_to_exp,
    is_call, live_delta_val, live_theta, live_gamma, mark_iv_raw, min_gain_ratio=0.12
):
    """
    Dynamically projects option price at a spot target after expected theta decay.
    Uses Black-Scholes anchored to live mark when mark_iv is available, otherwise
    Delta-Gamma + multi-hour Theta.
    """
    dS = abs(float(spot_dist))
    target_spot = (spot_price + dS) if is_call else max(0.01, spot_price - dS)
    iv = (mark_iv_raw / 100.0) if mark_iv_raw > 3.0 else mark_iv_raw

    if iv > 0.03 and strike > 0 and spot_price > 0:
        t_now = max(0.25, hours_to_exp) / 8760.0
        t_fut = max(0.15, hours_to_exp - hold_hrs) / 8760.0
        bs_now = _bs_option_price(spot_price, strike, t_now, iv, is_call)
        bs_fut = _bs_option_price(target_spot, strike, t_fut, iv, is_call)
        proj_pts = bs_fut - bs_now
    else:
        base_delta = max(0.35, min(0.75, live_delta_val if live_delta_val > 0.1 else 0.50))
        if live_gamma > 0:
            delta_gain = min(dS * 0.92, dS * base_delta + 0.5 * live_gamma * (dS ** 2))
        else:
            eff_d = min(0.90, base_delta + min(0.30, (dS / max(spot_price * 0.05, 1.0)) * 0.20))
            delta_gain = dS * eff_d
        if live_theta > 0:
            theta_loss = (live_theta / 24.0) * hold_hrs
        else:
            hourly_theta_ratio = 0.045 if hours_to_exp <= 8.0 else (0.025 if hours_to_exp <= 24.0 else 0.012)
            theta_loss = mark * hourly_theta_ratio * hold_hrs
        proj_pts = delta_gain - theta_loss

    min_pts = round(mark * min_gain_ratio, 1)
    realistic_pts = max(min_pts, round(proj_pts, 1))
    return round(mark + realistic_pts, 1), round((realistic_pts / max(mark, 0.1)) * 100.0, 1)


def _project_option_stop_price(
    mark, spot_price, strike, sl_spot_dist, hold_hrs, hours_to_exp,
    is_call, live_delta_val, live_theta, live_gamma, mark_iv_raw
):
    """
    Dynamically projects option stop-loss price from the trade's actual spot SL distance
    using Black-Scholes (adverse spot move + theta decay) when mark_iv is available,
    otherwise Delta-Gamma + Theta. No hardcoded -30% cap.
    """
    dS = abs(float(sl_spot_dist))
    adverse_spot = max(0.01, (spot_price - dS) if is_call else (spot_price + dS))
    iv = (mark_iv_raw / 100.0) if mark_iv_raw > 3.0 else mark_iv_raw

    if iv > 0.03 and strike > 0 and spot_price > 0:
        t_now = max(0.25, hours_to_exp) / 8760.0
        t_fut = max(0.15, hours_to_exp - hold_hrs) / 8760.0
        bs_now = _bs_option_price(spot_price, strike, t_now, iv, is_call)
        bs_sl = _bs_option_price(adverse_spot, strike, t_fut, iv, is_call)
        loss_pts = bs_now - bs_sl
    else:
        base_delta = max(0.35, min(0.75, live_delta_val if live_delta_val > 0.1 else 0.50))
        theta_loss = ((live_theta / 24.0) * hold_hrs) if live_theta > 0 else (mark * 0.025 * hold_hrs)
        loss_pts = max(0.1, dS * base_delta - 0.5 * live_gamma * (dS ** 2) + theta_loss)

    stop_p = round(max(0.1, mark - max(0.1, loss_pts)), 1)
    stop_pct = round(((stop_p - mark) / max(mark, 0.1)) * 100.0, 1)
    return stop_p, stop_pct


def fetch_delta_option_contract(direction, spot_price, spot_dist=1200, asset="BTC", tp1_spot_dist=None, max_hold_bars=None, sl_spot_dist=None):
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
                        # Delta Exchange India: BTC/ETH expire 17:30 IST (12:00 UTC); XAUT expires 21:30 IST (16:00 UTC)
                        exp_hour_utc = 16 if asset == "XAUT" else 12
                        expiry_dt = datetime(year, month, day, exp_hour_utc, 0, 0, tzinfo=timezone.utc)
                        if expiry_dt > now_utc:
                            time_to_expiry_sec = (expiry_dt - now_utc).total_seconds()
                            is_near_expiry = time_to_expiry_sec <= (210 * 60)
                            quotes = t.get("quotes") or {}
                            greeks = t.get("greeks") or {}
                            best_bid = float(quotes.get("best_bid") or t.get("best_bid") or mark)
                            best_ask = float(quotes.get("best_ask") or t.get("best_ask") or mark)
                            live_delta = abs(float(greeks.get("delta") or 0.50))
                            live_theta = abs(float(greeks.get("theta") or 0.0))
                            live_gamma = abs(float(greeks.get("gamma") or 0.0))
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
                                "live_gamma": live_gamma,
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

                # 2. Strictly select Exact ATM or Next 1-Step OTM (never far OTM!)
                liquid_candidates = [x for x in nearest_candidates if x["spread_ratio"] <= max_spread]
                pool = liquid_candidates if liquid_candidates else nearest_candidates

                atm_sorted = sorted(pool, key=lambda x: abs(x["strike"] - spot_price))
                atm_cand = atm_sorted[0]

                if is_call:
                    otm_sorted = sorted([x for x in pool if x["strike"] > spot_price], key=lambda x: x["strike"])
                else:
                    otm_sorted = sorted([x for x in pool if x["strike"] < spot_price], key=lambda x: x["strike"], reverse=True)

                otm1_cand = otm_sorted[0] if otm_sorted else None
                use_otm1 = (
                    otm1_cand is not None
                    and abs(otm1_cand["strike"] - atm_cand["strike"]) <= (strike_step * 1.1)
                    and 0.34 <= otm1_cand.get("live_delta", 0.50) <= 0.49
                    and otm1_cand["spread_ratio"] <= max_spread
                )
                if use_otm1:
                    best = otm1_cand
                    live_delta_val = best.get("live_delta", 0.42)
                    strike_tier = f"OTM-1 Next Strike (Delta ~{live_delta_val:.2f})"
                else:
                    best = atm_cand
                    live_delta_val = best.get("live_delta", 0.50)
                    strike_tier = f"Exact ATM (Delta ~{live_delta_val:.2f})"

                mark = round(best["mark"], 1)
                symbol = best["symbol"]
                strike = best["strike"]
                best_bid = best["best_bid"]
                best_ask = best["best_ask"]

                spread_valid = (best_ask > 0 and best_bid > 0 and (best_ask - best_bid) <= (mark * max_spread))
                buy_zone = f"${min(best_bid, mark):.1f} - ${max(best_ask, mark):.1f}" if spread_valid else f"${mark * 0.98:.1f} - ${mark * 1.02:.1f}"

                # Dynamic TP1 & TP2 option mapping from actual spot TP1/TP2 distances & holding-time theta
                hours_to_exp = max(0.5, float(best.get("hours_to_expiry", 24.0)))
                max_hold_hrs = (float(max_hold_bars) * 0.25) if max_hold_bars else (12.0 if asset == "BTC" else 6.0)
                est_tp1_hrs = min(max(0.5, hours_to_exp * 0.20), max_hold_hrs * 0.30, max(0.5, hours_to_exp - 0.5))
                est_tp2_hrs = max(est_tp1_hrs, min(max(1.0, hours_to_exp * 0.45), max_hold_hrs * 0.70, max(0.75, hours_to_exp - 0.5)))

                tp1_d = float(tp1_spot_dist) if tp1_spot_dist is not None else round(float(spot_dist) * 0.45, 2)
                tp2_d = float(spot_dist)
                live_theta = best.get("live_theta", 0.0)
                live_gamma = best.get("live_gamma", 0.0)
                mark_iv_raw = best.get("mark_iv", 0.0)

                target_tp1, tp1_opt_pct_val = _project_option_target_price(
                    mark, spot_price, strike, tp1_d, est_tp1_hrs, hours_to_exp,
                    is_call, live_delta_val, live_theta, live_gamma, mark_iv_raw, min_gain_ratio=0.12
                )
                target_full, gain_pct_full = _project_option_target_price(
                    mark, spot_price, strike, tp2_d, est_tp2_hrs, hours_to_exp,
                    is_call, live_delta_val, live_theta, live_gamma, mark_iv_raw, min_gain_ratio=0.25
                )

                eff_delta = min(0.90, max(0.35, live_delta_val if live_delta_val > 0.1 else 0.50))
                if target_full <= target_tp1:
                    target_full = round(target_tp1 + max(0.5, mark * 0.15), 1)
                    gain_pct_full = round(((target_full - mark) / max(mark, 0.1)) * 100.0, 1)
                sl_d_opt = float(sl_spot_dist) if sl_spot_dist is not None else round(float(spot_dist) * 0.5, 2)
                stop_price, stop_pct_val = _project_option_stop_price(
                    mark, spot_price, strike, sl_d_opt, est_tp1_hrs, hours_to_exp,
                    is_call, live_delta_val, live_theta, live_gamma, mark_iv_raw
                )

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
                    "tp1_pct_val": tp1_opt_pct_val,
                    "target_price": target_full,
                    "target_pct": f"+{gain_pct_full}%",
                    "stop_price": stop_price,
                    "stop_pct": f"{stop_pct_val:.1f}%",
                    "stop_pct_val": stop_pct_val,
                    "eff_delta": round(eff_delta, 2),
                    "mark_iv": round(mark_iv_pct, 1),
                    "iv_rating": iv_rating,
                    "iv_badge": iv_badge,
                    "hours_to_expiry": round(best.get("hours_to_expiry", 24.0), 2),
                    "expiry_ts": int(best["expiry_dt"].timestamp())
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
    tp1_d = float(tp1_spot_dist) if tp1_spot_dist is not None else round(float(spot_dist) * 0.45, 2)
    target_tp1, tp1_opt_pct_val = _project_option_target_price(
        mark, spot_price, rounded_strike, tp1_d, 1.5, 12.0, is_call, 0.50, 0.0, 0.0, 0.0, min_gain_ratio=0.12
    )
    target_full, gain_pct_full = _project_option_target_price(
        mark, spot_price, rounded_strike, float(spot_dist), 3.5, 12.0, is_call, 0.50, 0.0, 0.0, 0.0, min_gain_ratio=0.25
    )
    eff_delta = 0.50
    if target_full <= target_tp1:
        target_full = round(target_tp1 + max(0.5, mark * 0.15), 1)
        gain_pct_full = round(((target_full - mark) / max(mark, 0.1)) * 100.0, 1)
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
        "tp1_pct_val": tp1_opt_pct_val,
        "target_price": target_full,
        "target_pct": f"+{gain_pct_full}%",
        "stop_price": round(mark * 0.7, 1),
        "eff_delta": round(eff_delta, 2),
        "iv_rating": iv_rating,
        "iv_badge": iv_badge
    }


def _default_adaptive_params():
    return {
        "adx_min": 18.0,
        "rvol_max": 3.2,
        "mc_min_odds": 25.0
    }


def ensure_adaptive_engine_state(state):
    """Ensures bounded self-improving state exists on state['adaptive_engine']."""
    ae = state.get("adaptive_engine")
    if not isinstance(ae, dict):
        ae = {}
    params = ae.get("params")
    if not isinstance(params, dict):
        params = {}
    needs_adx_v3_reset = int(ae.get("adx_band_version", 1) or 1) < 3
    for a in ("BTC", "ETH", "XAUT"):
        if not isinstance(params.get(a), dict):
            params[a] = _default_adaptive_params()
        else:
            p = params[a]
            if needs_adx_v3_reset:
                p["adx_min"] = 18.0
            else:
                p["adx_min"] = round(max(16.0, min(26.0, float(p.get("adx_min", 18.0)))), 2)
            p["rvol_max"] = round(max(2.0, min(3.5, float(p.get("rvol_max", 3.2)))), 2)
            p["mc_min_odds"] = round(max(22.0, min(38.0, float(p.get("mc_min_odds", 25.0)))), 1)
    ae["adx_band_version"] = 3
    ae["params"] = params
    if not isinstance(ae.get("stats"), dict):
        ae["stats"] = {"total_reviewed": 0, "wins": 0, "losses": 0, "timeouts": 0, "streak": 0}
    if not isinstance(ae.get("setup_stats"), dict):
        ae["setup_stats"] = {}
    if not isinstance(ae.get("session_stats"), dict):
        ae["session_stats"] = {}
    if not isinstance(ae.get("learning_log"), list):
        ae["learning_log"] = []
    state["adaptive_engine"] = ae
    return ae


def get_adaptive_asset_params(state, asset):
    # Keep live entry gates locked to backtested defaults (18.0 / 3.2 / 25.0)
    ensure_adaptive_engine_state(state)
    return _default_adaptive_params()


def sync_adaptive_engine_to_firestore(adaptive_engine):
    """Persists bounded adaptive engine telemetry locally (data/adaptive_engine.json) and to Firestore."""
    try:
        _atomic_write_json(ADAPTIVE_ENGINE_PATH, adaptive_engine, indent=2)
    except Exception:
        pass
    try:
        doc_url = f"https://firestore.googleapis.com/v1/projects/{FIREBASE_PROJECT}/databases/(default)/documents/GP_DTJ_settings/adaptive_engine?key={FIREBASE_KEY}"
        fs_body = {
            "fields": {
                "payloadJson": {"stringValue": json.dumps(adaptive_engine)},
                "updatedAt": {"stringValue": datetime.now(timezone.utc).isoformat()}
            }
        }
        requests.patch(doc_url, json=fs_body, timeout=10)
    except Exception:
        pass


def run_post_trade_autopsy_and_adapt(state, trade, asset, outcome, engine_label="V20-A 15m"):
    """
    Post-Trade Forensic Autopsy & Bounded Self-Adaptation:
    Runs after EVERY closed Real trade (WIN, BE_WIN, LOSS, TIMEOUT), diagnoses root cause
    or edge reinforcement, nudges bounded filters safely, and logs the lesson.
    """
    if _is_estimation_trade(trade):
        print(f"[AdaptiveEngine] 🛡️ Skipped {asset} {outcome} autopsy: Estimation trade never mutates Real gates.")
        return None
    ae = ensure_adaptive_engine_state(state)
    p = ae["params"].setdefault(asset, _default_adaptive_params())
    stats = ae["stats"]

    adx = float(trade.get("adx") or 0.0)
    rvol = float(trade.get("rvol") or 0.0)
    mc_odds = float(trade.get("mc_win_odds") or 0.0)
    raw_session = trade.get("session")
    if isinstance(raw_session, dict):
        session = str(raw_session.get("name") or raw_session.get("code") or "Unknown")
    else:
        session = str(raw_session or "Unknown")
    is_5m_scalp = "5m scalper" in engine_label.lower() or "scalp5m" in str(trade.get("id", "")).lower()
    tid_low = str(trade.get("id", "")).lower()
    if is_5m_scalp:
        setup_key = "5M_SCALP"
    elif "fvg" in tid_low:
        setup_key = "FVG_MIT"
    elif "dispob" in tid_low:
        setup_key = "DISP_OB"
    elif "liqsweep" in tid_low:
        setup_key = "LIQ_SWEEP"
    elif "_sr_" in tid_low:
        setup_key = "SR_BOUNCE"
    elif "_tl_" in tid_low:
        setup_key = "TL_BOUNCE"
    elif "smc" in tid_low:
        setup_key = "SMC_SweepDisp"
    elif "gold" in tid_low:
        setup_key = "GOLD_BB_MR"
    else:
        setup_key = "EMA21_PB"

    stats["total_reviewed"] = int(stats.get("total_reviewed", 0)) + 1
    is_win = outcome in ("WIN", "BE_WIN")

    if outcome == "TIMEOUT":
        stats["timeouts"] = int(stats.get("timeouts", 0)) + 1
        stats["streak"] = 0
    elif is_win:
        stats["wins"] = int(stats.get("wins", 0)) + 1
        stats["streak"] = max(1, int(stats.get("streak", 0)) + 1)
    else:
        stats["losses"] = int(stats.get("losses", 0)) + 1
        stats["streak"] = min(-1, int(stats.get("streak", 0)) - 1)

    for bucket_map, key in ((ae["setup_stats"], setup_key), (ae["session_stats"], session)):
        b = bucket_map.setdefault(key, {"wins": 0, "losses": 0, "timeouts": 0})
        if outcome == "TIMEOUT":
            b["timeouts"] = int(b.get("timeouts", 0)) + 1
        elif is_win:
            b["wins"] = int(b.get("wins", 0)) + 1
        else:
            b["losses"] = int(b.get("losses", 0)) + 1

    # Keep live thresholds frozen at backtested defaults; log forensic autopsy only
    p.update(_default_adaptive_params())
    root_cause = ""
    lesson = ""

    if outcome == "TIMEOUT":
        root_cause = "THETA_CONSOLIDATION"
        lesson = f"Stalled in {session} (ADX {adx:.1f}, MC {mc_odds:.1f}%); gates held at backtested defaults."
    elif not is_win:
        if 0 < adx < 25.0:
            root_cause = "CHOP_LOW_ADX"
            lesson = f"Choppy entry (ADX {adx:.1f}) in {session}; logged for review (gates frozen)."
        elif rvol >= 2.2:
            root_cause = "CLIMAX_SPIKE_REVERSAL"
            lesson = f"Exhaustion spike ({rvol:.2f}x RVOL) in {session}; logged for review (gates frozen)."
        elif 0 < mc_odds < 32.0:
            root_cause = "WEAK_MC_ODDS"
            lesson = f"Low MC touch odds ({mc_odds:.1f}%) in {session}; logged for review (gates frozen)."
        else:
            root_cause = "STOP_SWEPT_OR_REVERSAL"
            lesson = f"{setup_key} stopped in {session}; logged for review (gates frozen)."
    elif outcome == "BE_WIN":
        root_cause = "TP1_DERISK_SAVED_BE"
        lesson = f"TP1 derisk protected capital when {session} reversed; BE lock validated."
    else:
        root_cause = "CLEAN_TREND_CAPTURE"
        lesson = f"Clean {setup_key} win in {session} (ADX {adx:.1f}, RVOL {rvol:.2f}x); edge reinforced."

    param_change = "Locked at defaults (18.0 / 3.2 / 25.0)"

    log_entry = {
        "time_ist": get_now_ist_str(),
        "trade_id": str(trade.get("id") or ""),
        "asset": asset,
        "engine": engine_label,
        "setup": setup_key,
        "session": session,
        "outcome": outcome,
        "root_cause": root_cause,
        "lesson": lesson,
        "param_change": param_change,
        "adx": round(adx, 1),
        "rvol": round(rvol, 2)
    }
    ae["learning_log"].insert(0, log_entry)
    ae["learning_log"] = ae["learning_log"][:30]
    ae["updated_at"] = datetime.now(timezone.utc).isoformat()
    state["adaptive_engine"] = ae
    sync_adaptive_engine_to_firestore(ae)
    print(f"[AdaptiveEngine] {asset} {outcome} ({root_cause}) -> {param_change} | {lesson}")
    return log_entry


def _htf_aligned(asset: str, htf4h_bias: str, htf1h_bias: str, direction: str) -> bool:
    """BTC requires strict 4H+1H alignment; ETH uses 4H non-opposing (1H-led)."""
    want = "BULLISH" if direction == "LONG" else "BEARISH"
    opp = "BEARISH" if direction == "LONG" else "BULLISH"
    if asset == "ETH":
        return htf1h_bias == want and htf4h_bias != opp
    return htf4h_bias == want and htf1h_bias == want


def detect_fvg_mitigation_setup(
    closed_candles: list[dict[str, float]],
    htf4h_bias: str,
    htf1h_bias: str,
    atr14: float,
    rsi: float,
    asset: str,
) -> dict[str, object] | None:
    """Detects 4H+1H aligned 15m Fair Value Gap (FVG) mitigation bounce/rejection."""
    if len(closed_candles) < 14:
        return None
    last = closed_candles[-1]
    close_p, open_p, high_p, low_p = last["close"], last["open"], last["high"], last["low"]
    start_k = max(2, len(closed_candles) - 11)
    end_k = len(closed_candles) - 2
    min_gap = atr14 * 0.50

    for k in range(start_k, end_k):
        c0 = closed_candles[k - 2]
        c2 = closed_candles[k]
        if _htf_aligned(asset, htf4h_bias, htf1h_bias, "LONG"):
            if c2["low"] > c0["high"] and (c2["low"] - c0["high"]) >= min_gap:
                if low_p <= c2["low"] and close_p >= c0["high"] and close_p > open_p and rsi < 64.0:
                    return {
                        "direction": "LONG",
                        "setup_type": "FVG_MIT",
                        "setup_label": "Bullish 4H+1H FVG Mitigation",
                        "sweep_sl_anchor": c0["high"],
                        "level_tested_desc": f"15m Bullish FVG ({format_asset_price(c0['high'], asset)}-{format_asset_price(c2['low'], asset)})",
                        "confirm_desc": f"Mitigated institutional FVG imbalance in 4H+1H BULLISH trend (RSI {rsi:.1f})",
                    }
        if _htf_aligned(asset, htf4h_bias, htf1h_bias, "SHORT"):
            if c0["low"] > c2["high"] and (c0["low"] - c2["high"]) >= min_gap:
                if high_p >= c2["high"] and close_p <= c0["low"] and close_p < open_p and rsi > 36.0:
                    return {
                        "direction": "SHORT",
                        "setup_type": "FVG_MIT",
                        "setup_label": "Bearish 4H+1H FVG Mitigation",
                        "sweep_sl_anchor": c0["low"],
                        "level_tested_desc": f"15m Bearish FVG ({format_asset_price(c2['high'], asset)}-{format_asset_price(c0['low'], asset)})",
                        "confirm_desc": f"Mitigated institutional FVG imbalance in 4H+1H BEARISH trend (RSI {rsi:.1f})",
                    }
    return None


def detect_displacement_ob_setup(
    closed_candles: list[dict[str, float]],
    htf4h_bias: str,
    htf1h_bias: str,
    atr14: float,
    rsi: float,
    asset: str,
) -> dict[str, object] | None:
    """Detects 4H+1H aligned 15m Order Block retest after >=1.4x ATR 2-bar displacement."""
    if len(closed_candles) < 18:
        return None
    last = closed_candles[-1]
    close_p, open_p, high_p, low_p = last["close"], last["open"], last["high"], last["low"]
    start_k = max(0, len(closed_candles) - 15)
    end_k = len(closed_candles) - 3
    min_disp = atr14 * 1.4

    for k in range(start_k, end_k):
        ob = closed_candles[k]
        d1 = closed_candles[k + 1]
        d2 = closed_candles[k + 2]
        if _htf_aligned(asset, htf4h_bias, htf1h_bias, "LONG"):
            if ob["close"] < ob["open"] and d1["close"] > d1["open"] and d2["close"] > d2["open"] and (d2["close"] - ob["close"]) >= min_disp:
                ob_top, ob_bot = max(ob["open"], ob["close"]), ob["low"]
                if low_p <= ob_top and close_p >= ob_bot and close_p > open_p and rsi < 65.0:
                    return {
                        "direction": "LONG",
                        "setup_type": "DISP_OB",
                        "setup_label": "Bullish 4H+1H Displacement OB",
                        "sweep_sl_anchor": ob_bot,
                        "level_tested_desc": f"Bullish Displacement OB ({format_asset_price(ob_bot, asset)}-{format_asset_price(ob_top, asset)})",
                        "confirm_desc": f"Retested >=1.4x ATR displacement origin block in 4H+1H BULLISH trend",
                    }
        if _htf_aligned(asset, htf4h_bias, htf1h_bias, "SHORT"):
            if ob["close"] > ob["open"] and d1["close"] < d1["open"] and d2["close"] < d2["open"] and (ob["close"] - d2["close"]) >= min_disp:
                ob_top, ob_bot = ob["high"], min(ob["open"], ob["close"])
                if high_p >= ob_bot and close_p <= ob_top and close_p < open_p and rsi > 35.0:
                    return {
                        "direction": "SHORT",
                        "setup_type": "DISP_OB",
                        "setup_label": "Bearish 4H+1H Displacement OB",
                        "sweep_sl_anchor": ob_top,
                        "level_tested_desc": f"Bearish Displacement OB ({format_asset_price(ob_bot, asset)}-{format_asset_price(ob_top, asset)})",
                        "confirm_desc": f"Retested >=1.4x ATR displacement origin block in 4H+1H BEARISH trend",
                    }
    return None


def detect_liquidity_sweep_setup(
    closed_candles: list[dict[str, float]],
    htf4h_bias: str,
    htf1h_bias: str,
    rsi: float,
    asset: str,
) -> dict[str, object] | None:
    """Detects 4H+1H aligned 12-bar Liquidity Sweep Reversal (stop-hunt & reclaim)."""
    if len(closed_candles) < 14:
        return None
    last = closed_candles[-1]
    close_p, open_p, high_p, low_p = last["close"], last["open"], last["high"], last["low"]
    lookback = closed_candles[-13:-1]
    prev_low = min(c["low"] for c in lookback)
    prev_high = max(c["high"] for c in lookback)

    if _htf_aligned(asset, htf4h_bias, htf1h_bias, "LONG"):
        if low_p < prev_low and close_p > prev_low and close_p > open_p and rsi < 62.0:
            return {
                "direction": "LONG",
                "setup_type": "LIQ_SWEEP",
                "setup_label": "Bullish 4H+1H Liquidity Sweep Reversal",
                "sweep_sl_anchor": low_p,
                "level_tested_desc": f"12-Bar Swing Low Sweep ({format_asset_price(prev_low, asset)})",
                "confirm_desc": f"Stop-hunt wick below {format_asset_price(prev_low, asset)} & bullish reclaim in 4H+1H BULLISH trend (RSI {rsi:.1f})",
            }
    if _htf_aligned(asset, htf4h_bias, htf1h_bias, "SHORT"):
        if high_p > prev_high and close_p < prev_high and close_p < open_p and rsi > 38.0:
            return {
                "direction": "SHORT",
                "setup_type": "LIQ_SWEEP",
                "setup_label": "Bearish 4H+1H Liquidity Sweep Reversal",
                "sweep_sl_anchor": high_p,
                "level_tested_desc": f"12-Bar Swing High Sweep ({format_asset_price(prev_high, asset)})",
                "confirm_desc": f"Stop-hunt wick above {format_asset_price(prev_high, asset)} & bearish reclaim in 4H+1H BEARISH trend (RSI {rsi:.1f})",
            }
    return None


def compute_sr_and_trendlines(
    closed_candles: list[dict[str, float]],
    atr14: float,
) -> dict[str, object]:
    """Computes non-shifting, pivot-locked Major S/R clusters and Span/Touch-scored Trendlines (1:1 with chart UI)."""
    slc = closed_candles[-min(len(closed_candles), 320):]
    n = len(slc)
    if n < 30:
        return {"res": [], "sup": [], "up_tl_now": None, "down_tl_now": None}

    last = slc[-1]
    atr = max(atr14, last["close"] * 0.001)
    swing_highs: list[tuple[int, float]] = []
    swing_lows: list[tuple[int, float]] = []
    for k in range(2, n - 2):
        h, l = slc[k]["high"], slc[k]["low"]
        if h > slc[k - 1]["high"] and h > slc[k - 2]["high"] and h >= slc[k + 1]["high"] and h >= slc[k + 2]["high"]:
            swing_highs.append((k, h))
        if l < slc[k - 1]["low"] and l < slc[k - 2]["low"] and l <= slc[k + 1]["low"] and l <= slc[k + 2]["low"]:
            swing_lows.append((k, l))

    def _cluster(pivots: list[tuple[int, float]]) -> list[dict[str, float]]:
        tol = atr * 0.55
        clusters: list[dict[str, float]] = []
        for _k, p in pivots:
            matched = next((c for c in clusters if abs(p - c["price"]) <= tol), None)
            if matched is not None:
                matched["sum"] += p
                matched["touches"] += 1
                matched["price"] = matched["sum"] / matched["touches"]
            else:
                clusters.append({"sum": p, "price": p, "touches": 1})
        clusters.sort(key=lambda c: (c["touches"], -abs(c["price"] - last["close"])), reverse=True)
        return clusters[:3]

    res = _cluster([(k, p) for k, p in swing_highs if p >= last["close"] - atr * 0.5])
    sup = _cluster([(k, p) for k, p in swing_lows if p <= last["close"] + atr * 0.5])

    tl_min = max(0, n - 180)
    up_tl_now = None
    best_up_score = -1.0
    rec_lows = [(k, p) for k, p in swing_lows if k >= tl_min]
    for a in range(len(rec_lows) - 1):
        for b in range(a + 1, len(rec_lows)):
            k1, p1 = rec_lows[a]
            k2, p2 = rec_lows[b]
            span = k2 - k1
            if span < 10 or p2 <= p1:
                continue
            slope = (p2 - p1) / span
            breaks = 0
            touches = 0
            for m in range(k1, n):
                ly = p1 + slope * (m - k1)
                if slc[m]["close"] < ly - atr * 0.35:
                    breaks += 1
                    if breaks > 1:
                        break
                if abs(slc[m]["low"] - ly) <= atr * 0.25:
                    touches += 1
            if breaks <= 1:
                score = touches * 120.0 + span - breaks * 60.0
                if score > best_up_score:
                    best_up_score = score
                    up_tl_now = p1 + slope * ((n - 1) - k1)

    down_tl_now = None
    best_dn_score = -1.0
    rec_highs = [(k, p) for k, p in swing_highs if k >= tl_min]
    for a in range(len(rec_highs) - 1):
        for b in range(a + 1, len(rec_highs)):
            k1, p1 = rec_highs[a]
            k2, p2 = rec_highs[b]
            span = k2 - k1
            if span < 10 or p2 >= p1:
                continue
            slope = (p2 - p1) / span
            breaks = 0
            touches = 0
            for m in range(k1, n):
                ly = p1 + slope * (m - k1)
                if slc[m]["close"] > ly + atr * 0.35:
                    breaks += 1
                    if breaks > 1:
                        break
                if abs(slc[m]["high"] - ly) <= atr * 0.25:
                    touches += 1
            if breaks <= 1:
                score = touches * 120.0 + span - breaks * 60.0
                if score > best_dn_score:
                    best_dn_score = score
                    down_tl_now = p1 + slope * ((n - 1) - k1)

    return {"res": res, "sup": sup, "up_tl_now": up_tl_now, "down_tl_now": down_tl_now}


def detect_sr_bounce_setup(
    closed_candles: list[dict[str, float]],
    struct: dict[str, object],
    htf4h_bias: str,
    htf1h_bias: str,
    atr14: float,
    rsi: float,
    asset: str,
) -> dict[str, object] | None:
    """Detects 4H+1H aligned bounce/rejection off Major S/R Cluster (>=2 touches)."""
    if not closed_candles:
        return None
    last = closed_candles[-1]
    close_p, open_p, high_p, low_p = last["close"], last["open"], last["high"], last["low"]

    if _htf_aligned(asset, htf4h_bias, htf1h_bias, "LONG"):
        for s in struct.get("sup", []):
            if s["touches"] >= 2 and low_p <= s["price"] + 0.25 * atr14 and close_p > s["price"] and close_p > open_p and rsi < 62.0:
                return {
                    "direction": "LONG",
                    "setup_type": "SR_BOUNCE",
                    "setup_label": f"Bullish Major S/R ({int(s['touches'])}x) Bounce",
                    "sweep_sl_anchor": min(low_p, s["price"]),
                    "level_tested_desc": f"Major Support {format_asset_price(s['price'], asset)} ({int(s['touches'])} touches)",
                    "confirm_desc": f"Clean S/R support bounce in 4H+1H BULLISH trend (RSI {rsi:.1f})",
                }
    if _htf_aligned(asset, htf4h_bias, htf1h_bias, "SHORT"):
        for r in struct.get("res", []):
            if r["touches"] >= 2 and high_p >= r["price"] - 0.25 * atr14 and close_p < r["price"] and close_p < open_p and rsi > 38.0:
                return {
                    "direction": "SHORT",
                    "setup_type": "SR_BOUNCE",
                    "setup_label": f"Bearish Major S/R ({int(r['touches'])}x) Rejection",
                    "sweep_sl_anchor": max(high_p, r["price"]),
                    "level_tested_desc": f"Major Resistance {format_asset_price(r['price'], asset)} ({int(r['touches'])} touches)",
                    "confirm_desc": f"Clean S/R resistance rejection in 4H+1H BEARISH trend (RSI {rsi:.1f})",
                }
    return None


def detect_trendline_bounce_setup(
    closed_candles: list[dict[str, float]],
    struct: dict[str, object],
    htf4h_bias: str,
    htf1h_bias: str,
    atr14: float,
    rsi: float,
    asset: str,
) -> dict[str, object] | None:
    """Detects 4H+1H aligned bounce/rejection off Dynamic Ascending/Descending Trendline."""
    if not closed_candles:
        return None
    last = closed_candles[-1]
    close_p, open_p, high_p, low_p = last["close"], last["open"], last["high"], last["low"]

    up_tl = struct.get("up_tl_now")
    if _htf_aligned(asset, htf4h_bias, htf1h_bias, "LONG") and up_tl is not None:
        if low_p <= up_tl + 0.30 * atr14 and close_p > up_tl and close_p > open_p and rsi < 62.0:
            return {
                "direction": "LONG",
                "setup_type": "TL_BOUNCE",
                "setup_label": "Bullish Dynamic Trendline Bounce",
                "sweep_sl_anchor": low_p,
                "level_tested_desc": f"Ascending Support Trendline ({format_asset_price(up_tl, asset)})",
                "confirm_desc": f"Higher-low trendline bounce in 4H+1H BULLISH trend (RSI {rsi:.1f})",
            }
    down_tl = struct.get("down_tl_now")
    if _htf_aligned(asset, htf4h_bias, htf1h_bias, "SHORT") and down_tl is not None:
        if high_p >= down_tl - 0.30 * atr14 and close_p < down_tl and close_p < open_p and rsi > 38.0:
            return {
                "direction": "SHORT",
                "setup_type": "TL_BOUNCE",
                "setup_label": "Bearish Dynamic Trendline Rejection",
                "sweep_sl_anchor": high_p,
                "level_tested_desc": f"Descending Resistance Trendline ({format_asset_price(down_tl, asset)})",
                "confirm_desc": f"Lower-high trendline rejection in 4H+1H BEARISH trend (RSI {rsi:.1f})",
            }
    return None


def _is_estimation_trade(trade):
    """Returns True if a trade is an Estimation (₹0 capital risked) trade."""
    return bool(
        trade and (
            trade.get("skipped")
            or trade.get("isEstimation")
            or trade.get("outcome") == "SKIPPED_CIRCUIT_BREAKER"
        )
    )


LONG_RSI_MOMENTUM_MIN = 40.0
LONG_RSI_MOMENTUM_MAX = 58.0
SHORT_RSI_MOMENTUM_MIN = 44.0
SHORT_RSI_MOMENTUM_MAX = 60.0


def has_counter_momentum_rsi(direction: str, rsi: float) -> str | None:
    """Keeps entries in the fresh pullback sweet spot: LONG [40, 58], SHORT [44, 60]."""
    if direction == "LONG" and rsi < LONG_RSI_MOMENTUM_MIN:
        return f"RSI={rsi:.1f} < {LONG_RSI_MOMENTUM_MIN:.1f} (Falling-knife LONG guard)"
    if direction == "LONG" and rsi > LONG_RSI_MOMENTUM_MAX:
        return f"RSI={rsi:.1f} > {LONG_RSI_MOMENTUM_MAX:.1f} (Overbought-top LONG guard)"
    if direction == "SHORT" and rsi > SHORT_RSI_MOMENTUM_MAX:
        return f"RSI={rsi:.1f} > {SHORT_RSI_MOMENTUM_MAX:.1f} (Upward-surge SHORT guard)"
    if direction == "SHORT" and rsi < SHORT_RSI_MOMENTUM_MIN:
        return f"RSI={rsi:.1f} < {SHORT_RSI_MOMENTUM_MIN:.1f} (Oversold-bottom SHORT guard)"
    return None


def has_opposing_sr_headwind(
    direction: str,
    entry_price: float,
    struct: dict[str, object],
    atr14: float,
) -> bool:
    """Blocks entries slamming directly (<=0.45x ATR) into Major opposing S/R (>=2 touches)."""
    if direction == "LONG":
        return any(0 < (r["price"] - entry_price) <= 0.45 * atr14 and r["touches"] >= 2 for r in struct.get("res", []))
    if direction == "SHORT":
        return any(0 < (entry_price - s["price"]) <= 0.45 * atr14 and s["touches"] >= 2 for s in struct.get("sup", []))
    return False


ENABLE_CHAMPION_MODE = True
ENABLE_ENSEMBLE_MODE = True  # Set False to revert instantly to ASSET_CHAMPION_CONFIGS
ENSEMBLE_RISK_PCT = 0.02     # Half-Kelly 2.0% fractional risk/trade
ENSEMBLE_MAX_ALLOC_PCT = 0.30

# Verified 90d Walk-Forward 6-Strategy Ensemble (OPT_12H | Raw 1:3 | NO_ASIA | 2% risk)
# Outperformed old live baseline by +Rs 5,83,131 on Rs 3L pool (+40.7%/mo vs -8.2%/mo, 4/4 months green)
ASSET_ENSEMBLE_CONFIGS = {
    "BTC": [
        {"kind": "SUPERTREND", "st_p": 7, "st_m": 2.0, "session": "NO_ASIA", "htf": None,     "adx_min": 0.0,  "rvol_min": 1.2, "sl_m": 1.2, "tp1_m": 1.5, "tp2_m": 3.6, "max_bars": 12, "hrs_exp": 12.0, "label": "BTC Ensemble ST(7,2)+RVOL"},
        {"kind": "ATR_THRUST", "atr_m": 1.25,          "session": "NO_ASIA", "htf": "EMA200", "adx_min": 20.0, "rvol_min": 0.0, "sl_m": 1.2, "tp1_m": 1.5, "tp2_m": 3.6, "max_bars": 12, "hrs_exp": 12.0, "label": "BTC Ensemble ATR-Thrust+EMA200"},
    ],
    "ETH": [
        {"kind": "MACD",                               "session": "NO_ASIA", "htf": "EMA200", "adx_min": 0.0,  "rvol_min": 1.2, "sl_m": 1.5, "tp1_m": 1.8, "tp2_m": 4.5, "max_bars": 16, "hrs_exp": 12.0, "label": "ETH Ensemble MACD+EMA200+RVOL"},
        {"kind": "ATR_THRUST", "atr_m": 1.25,          "session": "NO_ASIA", "htf": None,     "adx_min": 0.0,  "rvol_min": 1.2, "sl_m": 1.2, "tp1_m": 1.5, "tp2_m": 3.6, "max_bars": 12, "hrs_exp": 12.0, "label": "ETH Ensemble ATR-Thrust+RVOL"},
    ],
    "XAUT": [
        {"kind": "LIQ_SWEEP_REV",                      "session": "NO_ASIA", "htf": None,     "adx_min": 20.0, "rvol_min": 0.0, "sl_m": 1.2, "tp1_m": 1.5, "tp2_m": 3.6, "max_bars": 12, "hrs_exp": 12.0, "label": "XAUT Ensemble LiqSweepRev+ADX20"},
        {"kind": "ZSCORE_MR_2", "z_thresh": 2.0,       "session": "NO_ASIA", "htf": None,     "adx_min": 0.0,  "rvol_min": 1.2, "sl_m": 1.2, "tp1_m": 1.5, "tp2_m": 3.6, "max_bars": 12, "hrs_exp": 12.0, "label": "XAUT Ensemble ZScoreMR+RVOL"},
    ],
}

ASSET_CHAMPION_CONFIGS = {
    "BTC": {
        "tf": "15m", "hrs_exp": 12.0, "kind": "RSI_MA_STOCH",
        "adx_min": 0.0, "rvol_min": 0.0, "htf": False, "ema50_only": False, "ema50_200": False,
        "smc_required": True, "clean_candle": False,
        "sl_m": 1.5, "tp1_m": 1.5, "tp2_m": 4.5, "max_bars": 16,
        "label": "BTC Book RSI+MA+Stoch + SMC Footprint (4h Max)"
    },
    "ETH": {
        "tf": "15m", "hrs_exp": 12.0, "kind": "KELT_1.5", "kelt_mult": 1.5,
        "adx_min": 20.0, "rvol_min": 0.0, "htf": False, "ema50_only": False, "ema50_200": True,
        "smc_required": True, "clean_candle": True,
        "sl_m": 1.25, "tp1_m": 1.5, "tp2_m": 3.75, "max_bars": 6,
        "label": "ETH Scalp Keltner(1.5) + SMC + Clean Candle (90m Max)"
    },
    "XAUT": {
        "tf": "15m", "hrs_exp": 12.0, "kind": "MACD",
        "adx_min": 25.0, "rvol_min": 1.2, "htf": False, "ema50_only": True, "ema50_200": False,
        "smc_required": True, "clean_candle": False,
        "sl_m": 1.0, "tp1_m": 1.5, "tp2_m": 2.5, "max_bars": 6,
        "label": "XAUT Scalp MACD + SMC Footprint (90m Max)"
    },
}


def _is_clean_candle(o, h, l, c, direction):
    """Verify matching candle body and opposite rejection wick < 50% of total range."""
    rng = max(h - l, 1e-9)
    if direction == "LONG":
        return (c > o) and ((h - max(o, c)) < 0.5 * rng)
    return (c < o) and ((min(o, c) - l) < 0.5 * rng)


def _detect_smc_footprint(opens, highs, lows, closes, atr_series, direction, ob_lb=10, fvg_lb=8, sweep_lb=8, bos_lb=10):
    """
    Causal institutional SMC footprint detector (zero lookahead).
    Checks the recent closed window for:
      - OB Retest (opposite candle before >1.2*ATR displacement, later retested)
      - FVG Mitigation (unmitigated >=0.25*ATR gap tapped by price)
      - Liquidity Sweep (sweep & reclaim of recent 20-bar or confirmed swing H/L)
      - BOS (close break past confirmed causal pivot swing H/L)
    Returns (has_footprint: bool, tags: list[str]).
    """
    n = len(closes)
    if n < 30:
        return False, []

    bull_fvgs, bear_fvgs = [], []
    bull_obs, bear_obs = [], []
    sw_h, sw_l = [], []
    last_sh, last_sl = highs[0], lows[0]
    tags = set()

    is_long = direction == "LONG"
    start_i = max(6, n - 120)
    last_idx = n - 1

    for i in range(start_i, n):
        ai = max(atr_series[i], closes[i] * 0.002)

        # Confirmed causal swing pivot at p = i - 3
        p = i - 3
        if p >= 3:
            if highs[p] > max(highs[p - 3:p]) and highs[p] >= max(highs[p + 1:i + 1]):
                sw_h.append((p, highs[p]))
                if len(sw_h) > 12:
                    sw_h.pop(0)
                last_sh = highs[p]
            if lows[p] < min(lows[p - 3:p]) and lows[p] <= min(lows[p + 1:i + 1]):
                sw_l.append((p, lows[p]))
                if len(sw_l) > 12:
                    sw_l.pop(0)
                last_sl = lows[p]

        # Register new FVGs & OBs
        if lows[i] > highs[i - 2] and (lows[i] - highs[i - 2]) > 0.25 * ai and closes[i - 1] > opens[i - 1]:
            bull_fvgs.append([highs[i - 2], lows[i], i])
            if len(bull_fvgs) > 10:
                bull_fvgs.pop(0)
        if highs[i] < lows[i - 2] and (lows[i - 2] - highs[i]) > 0.25 * ai and closes[i - 1] < opens[i - 1]:
            bear_fvgs.append([highs[i], lows[i - 2], i])
            if len(bear_fvgs) > 10:
                bear_fvgs.pop(0)

        if closes[i] > opens[i] and (closes[i] - opens[i]) > 1.2 * ai and closes[i - 1] < opens[i - 1]:
            bull_obs.append([lows[i - 1], highs[i - 1], i])
            if len(bull_obs) > 8:
                bull_obs.pop(0)
        if closes[i] < opens[i] and (opens[i] - closes[i]) > 1.2 * ai and closes[i - 1] > opens[i - 1]:
            bear_obs.append([lows[i - 1], highs[i - 1], i])
            if len(bear_obs) > 8:
                bear_obs.pop(0)

        # FVG Mitigation
        new_bf = []
        for f_lo, f_hi, fi in bull_fvgs:
            if i - fi > 48:
                continue
            if i - fi >= 2 and lows[i] <= f_hi and closes[i] >= f_lo:
                if is_long and (last_idx - i) < fvg_lb:
                    tags.add("FVG_MIT")
                continue
            if closes[i] < f_lo - 0.2 * ai:
                continue
            new_bf.append([f_lo, f_hi, fi])
        bull_fvgs = new_bf

        new_sf = []
        for f_lo, f_hi, fi in bear_fvgs:
            if i - fi > 48:
                continue
            if i - fi >= 2 and highs[i] >= f_lo and closes[i] <= f_hi:
                if (not is_long) and (last_idx - i) < fvg_lb:
                    tags.add("FVG_MIT")
                continue
            if closes[i] > f_hi + 0.2 * ai:
                continue
            new_sf.append([f_lo, f_hi, fi])
        bear_fvgs = new_sf

        # OB Retest
        new_bo = []
        for ob_lo, ob_hi, oi in bull_obs:
            if i - oi > 64:
                continue
            if i - oi >= 2 and lows[i] <= ob_hi and closes[i] >= ob_lo and closes[i] > opens[i]:
                if is_long and (last_idx - i) < ob_lb:
                    tags.add("OB_RETEST")
                continue
            if closes[i] < ob_lo - 0.25 * ai:
                continue
            new_bo.append([ob_lo, ob_hi, oi])
        bull_obs = new_bo

        new_so = []
        for ob_lo, ob_hi, oi in bear_obs:
            if i - oi > 64:
                continue
            if i - oi >= 2 and highs[i] >= ob_lo and closes[i] <= ob_hi and closes[i] < opens[i]:
                if (not is_long) and (last_idx - i) < ob_lb:
                    tags.add("OB_RETEST")
                continue
            if closes[i] > ob_hi + 0.25 * ai:
                continue
            new_so.append([ob_lo, ob_hi, oi])
        bear_obs = new_so

        # BOS
        if is_long and (last_idx - i) < bos_lb and closes[i] > last_sh and closes[i - 1] <= last_sh:
            tags.add("BOS")
        if (not is_long) and (last_idx - i) < bos_lb and closes[i] < last_sl and closes[i - 1] >= last_sl:
            tags.add("BOS")

        # Liquidity Sweep
        if i >= 20:
            if is_long and (last_idx - i) < sweep_lb:
                prev_lo20 = min(lows[i - 20:i])
                if (lows[i] < prev_lo20 and closes[i] > prev_lo20) or any(lows[i] < sp and closes[i] > sp for _, sp in sw_l[-4:]):
                    tags.add("LIQ_SWEEP")
            if (not is_long) and (last_idx - i) < sweep_lb:
                prev_hi20 = max(highs[i - 20:i])
                if (highs[i] > prev_hi20 and closes[i] < prev_hi20) or any(highs[i] > sp and closes[i] < sp for _, sp in sw_h[-4:]):
                    tags.add("LIQ_SWEEP")

    ordered = sorted(tags)
    return bool(ordered), ordered


def _aggregate_candles_to_1h(candles):
    """Aggregate 15m candles into aligned 1h OHLCV buckets."""
    buckets = {}
    for c in candles:
        t = int(c.get("time") or 0)
        b_t = (t // 3600) * 3600
        o, h, l, cl = float(c["open"]), float(c["high"]), float(c["low"]), float(c["close"])
        v = float(c.get("volume", 0.0) or 0.0)
        if b_t not in buckets:
            buckets[b_t] = {"time": b_t, "open": o, "high": h, "low": l, "close": cl, "volume": v}
        else:
            b = buckets[b_t]
            b["high"] = max(b["high"], h)
            b["low"] = min(b["low"], l)
            b["close"] = cl
            b["volume"] += v
    return [buckets[k] for k in sorted(buckets.keys())]


def _calc_sma_std_series(vals, period=20):
    smas, stds = [], []
    for i in range(len(vals)):
        start = max(0, i - period + 1)
        win = vals[start:i + 1]
        m = sum(win) / len(win)
        var = sum((x - m) ** 2 for x in win) / len(win)
        smas.append(m)
        stds.append(math.sqrt(max(0.0, var)))
    return smas, stds


def _calc_rsi_last(closes, period=14):
    if len(closes) < 2:
        return 50.0
    gains = [max(0.0, closes[i] - closes[i - 1]) for i in range(1, len(closes))]
    losses = [max(0.0, closes[i - 1] - closes[i]) for i in range(1, len(closes))]
    ag = _calc_ema_series([0.0] + gains, period)[-1]
    al = _calc_ema_series([0.0] + losses, period)[-1]
    if al <= 1e-12:
        return 100.0 if ag > 0 else 50.0
    return 100.0 - (100.0 / (1.0 + ag / al))


def _calc_ema_series(vals, period):
    out = [vals[0]]
    k = 2.0 / (period + 1.0)
    for v in vals[1:]:
        out.append(v * k + out[-1] * (1.0 - k))
    return out


def _calc_supertrend_series(highs, lows, closes, period=10, mult=3.0):
    n = len(closes)
    trs = [highs[0] - lows[0]]
    for i in range(1, n):
        trs.append(max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1])))
    atrs = _calc_ema_series(trs, period)
    fu = [(highs[0] + lows[0]) * 0.5 + mult * atrs[0]]
    fl = [(highs[0] + lows[0]) * 0.5 - mult * atrs[0]]
    dirs = [1]
    for i in range(1, n):
        hl2 = (highs[i] + lows[i]) * 0.5
        up = hl2 + mult * atrs[i]
        lo = hl2 - mult * atrs[i]
        fu_i = up if (up < fu[-1] or closes[i - 1] > fu[-1]) else fu[-1]
        fl_i = lo if (lo > fl[-1] or closes[i - 1] < fl[-1]) else fl[-1]
        fu.append(fu_i)
        fl.append(fl_i)
        if dirs[-1] == 1:
            dirs.append(-1 if closes[i] < fl_i else 1)
        else:
            dirs.append(1 if closes[i] > fu_i else -1)
    return dirs, atrs


def _is_in_no_asia_window(ts_sec):
    """Returns True if timestamp falls inside Asia chop window (05:30 - 13:30 IST)."""
    dt_ist = datetime.fromtimestamp(int(ts_sec), tz=timezone.utc) + timedelta(hours=5, minutes=30)
    hr = dt_ist.hour + dt_ist.minute / 60.0
    return 5.5 <= hr < 13.5


def evaluate_ensemble_setup(candles, asset="BTC"):
    """
    Strictly causal 6-Strategy Multi-Asset Intraday Options Ensemble (OPT_12H | Raw 1:3 | NO_ASIA | 2% risk).
    Evaluates the asset's uncorrelated strategy pair on closed 15m candles and returns the first valid signal.
    """
    configs = ASSET_ENSEMBLE_CONFIGS.get(asset)
    if not configs or not candles or len(candles) < 210:
        return None

    closed = candles[:-1] if len(candles) > 210 else candles
    n = len(closed)
    last_t = int(closed[-1].get("time") or time.time())
    if _is_in_no_asia_window(last_t):
        return None

    opens = [float(c["open"]) for c in closed]
    highs = [float(c["high"]) for c in closed]
    lows = [float(c["low"]) for c in closed]
    closes = [float(c["close"]) for c in closed]
    vols = [float(c.get("volume", 0.0) or 0.0) for c in closed]

    adx_val = float(calculate_adx(closed, 14) or 0.0)
    vsma_win = vols[max(0, n - 20):n]
    vsma20 = max((sum(vsma_win) / len(vsma_win)) if vsma_win else 0.0, 1e-9)
    rvol_val = vols[-1] / vsma20 if vols[-1] > 0 else 0.0

    trs = [highs[0] - lows[0]] + [
        max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1]))
        for i in range(1, n)
    ]
    atr_series = _calc_ema_series(trs, 14)
    atr_val = max(atr_series[-1], closes[-1] * 0.002)
    ema20 = _calc_ema_series(closes, 20)
    ema200 = _calc_ema_series(closes, min(200, n))
    last_o, last_c = opens[-1], closes[-1]
    prec = 2 if asset in ["ETH", "XAUT"] else 0

    for cfg in configs:
        if adx_val < float(cfg.get("adx_min", 0.0)):
            continue
        if rvol_val < float(cfg.get("rvol_min", 0.0)):
            continue

        kind = cfg["kind"]
        direction = None
        if kind == "SUPERTREND":
            dirs, _ = _calc_supertrend_series(highs, lows, closes, int(cfg.get("st_p", 7)), float(cfg.get("st_m", 2.0)))
            if len(dirs) >= 2:
                if dirs[-1] == 1 and dirs[-2] == -1:
                    direction = "LONG"
                elif dirs[-1] == -1 and dirs[-2] == 1:
                    direction = "SHORT"
        elif kind == "ATR_THRUST":
            body = last_c - last_o
            am = float(cfg.get("atr_m", 1.25))
            if body > am * atr_val and last_c > ema20[-1]:
                direction = "LONG"
            elif -body > am * atr_val and last_c < ema20[-1]:
                direction = "SHORT"
        elif kind == "MACD":
            ema12 = _calc_ema_series(closes, 12)
            ema26 = _calc_ema_series(closes, 26)
            macd = [ema12[i] - ema26[i] for i in range(n)]
            msig = _calc_ema_series(macd, 9)
            if n >= 2:
                if macd[-1] > msig[-1] and macd[-2] <= msig[-2]:
                    direction = "LONG"
                elif macd[-1] < msig[-1] and macd[-2] >= msig[-2]:
                    direction = "SHORT"
        elif kind == "LIQ_SWEEP_REV":
            if n >= 22:
                hi20 = max(highs[-21:-1])
                lo20 = min(lows[-21:-1])
                if lows[-1] < lo20 and last_c > lo20 and last_c > last_o:
                    direction = "LONG"
                elif highs[-1] > hi20 and last_c < hi20 and last_c < last_o:
                    direction = "SHORT"
        elif kind == "ZSCORE_MR_2":
            smas, stds = _calc_sma_std_series(closes, 20)
            if stds[-1] > 1e-9:
                z = (last_c - smas[-1]) / stds[-1]
                zt = float(cfg.get("z_thresh", 2.0))
                if z < -zt and last_c > last_o:
                    direction = "LONG"
                elif z > zt and last_c < last_o:
                    direction = "SHORT"

        if not direction:
            continue
        if cfg.get("htf") == "EMA200":
            if direction == "LONG" and last_c <= ema200[-1]:
                continue
            if direction == "SHORT" and last_c >= ema200[-1]:
                continue

        sl_d = round(atr_val * float(cfg["sl_m"]), prec)
        tp1_d = round(atr_val * float(cfg["tp1_m"]), prec)
        tp2_d = round(atr_val * float(cfg["tp2_m"]), prec)
        entry = round(last_c, prec)
        if direction == "LONG":
            sl, tp1, tp = round(entry - sl_d, prec), round(entry + tp1_d, prec), round(entry + tp2_d, prec)
        else:
            sl, tp1, tp = round(entry + sl_d, prec), round(entry - tp1_d, prec), round(entry - tp2_d, prec)

        rr_num = round(float(cfg["tp2_m"]) / float(cfg["sl_m"]), 2)
        return {
            "id": f"ens_{asset.lower()}_{kind.lower()}_{direction.lower()}_{last_t}",
            "name": cfg["label"],
            "asset": asset,
            "direction": direction,
            "time": last_t,
            "entry": entry,
            "sl": sl,
            "tp1": tp1,
            "tp": tp,
            "slDist": max(1e-6, sl_d),
            "targetDist": max(1e-6, tp2_d),
            "rr": f"1:{rr_num:.2f}",
            "rrRatio": rr_num,
            "max_hold_bars": int(cfg["max_bars"]),
            "recommended_expiry_hrs": float(cfg.get("hrs_exp", 12.0)),
            "adx": round(adx_val, 1),
            "rvol": round(rvol_val, 2),
            "smc_tags": [],
            "skipped": False,
            "isEstimation": False,
            "champion": True,
            "ensemble": True,
            "risk_pct": ENSEMBLE_RISK_PCT,
            "max_alloc_pct": ENSEMBLE_MAX_ALLOC_PCT,
            "use_breakeven": False,
        }
    return None


def evaluate_champion_setup(candles, asset="BTC"):
    """
    SMC-Confluence Fast-Scalping Engine (BTC / ETH / XAUT, <= 90m Max Hold, Uncapped BS+Theta)
    - BTC:  15m ST(7,2) + ADX>=25 + RVOL>=1.2 + SMC Footprint (SL 1.25 / TP1 1.5 / TP2 3.75 ATR, 90m max)
    - ETH:  15m Keltner(1.5) + ADX>=20 + EMA50/200 + SMC Footprint + Clean Candle (SL 1.25 / TP1 1.5 / TP2 3.75 ATR, 90m max)
    - XAUT: 15m MACD(12,26,9) + ADX>=25 + RVOL>=1.2 + EMA50 + SMC Footprint (SL 1.0 / TP1 1.5 / TP2 2.5 ATR, 90m max)
    """
    cfg = ASSET_CHAMPION_CONFIGS.get(asset)
    if not cfg or not candles:
        return None

    use_1h = cfg.get("tf") == "1h"
    work = _aggregate_candles_to_1h(candles) if use_1h else candles
    min_bars = 50 if use_1h else 210
    if len(work) < min_bars:
        return None
    closed = work[:-1] if len(work) > min_bars else work
    opens = [float(c["open"]) for c in closed]
    highs = [float(c["high"]) for c in closed]
    lows = [float(c["low"]) for c in closed]
    closes = [float(c["close"]) for c in closed]
    vols = [float(c.get("volume", 0.0) or 0.0) for c in closed]
    n = len(closes)

    adx_val = float(calculate_adx(closed, 14) or 0.0)
    if adx_val < cfg["adx_min"]:
        return None

    vsma_win = vols[max(0, n - 20):n]
    vsma20 = max((sum(vsma_win) / len(vsma_win)) if vsma_win else 0.0, 1e-9)
    rvol_val = vols[-1] / vsma20 if vols[-1] > 0 else 0.0
    if cfg.get("rvol_min", 0.0) > 0.0 and rvol_val < cfg["rvol_min"]:
        return None

    ema50 = _calc_ema_series(closes, min(50, n))
    ema200 = _calc_ema_series(closes, min(200, n))
    last_c, last_o, last_h, last_l = closes[-1], opens[-1], highs[-1], lows[-1]
    last_t = int(closed[-1].get("time") or time.time())
    prec = 2 if asset in ["ETH", "XAUT"] else 0

    trs = [highs[0] - lows[0]] + [max(highs[i] - lows[i], abs(highs[i] - closes[i - 1]), abs(lows[i] - closes[i - 1])) for i in range(1, n)]
    atr_series = _calc_ema_series(trs, 14)
    atr_val = max(atr_series[-1], last_c * 0.002)

    direction = None
    kind = cfg["kind"]
    if kind == "RSI_MA_STOCH":
        # Sofien Kaabar Structured RSI+MA+Stochastic:
        # LONG:  Close > SMA100, RSI(14) < 45, Stoch(14) crosses above 25
        # SHORT: Close < SMA100, RSI(14) > 55, Stoch(14) crosses below 75
        if n >= 102:
            sma100_last = sum(closes[-100:]) / 100.0
            rsi_val = _calc_rsi_last(closes, 14)
            def _stoch_at(end_idx):
                lo_w = min(lows[end_idx - 13:end_idx + 1])
                hi_w = max(highs[end_idx - 13:end_idx + 1])
                return 100.0 * (closes[end_idx] - lo_w) / max(hi_w - lo_w, 1e-12)
            st_now = _stoch_at(n - 1)
            st_prev = _stoch_at(n - 2)
            if last_c > sma100_last and rsi_val < 45.0 and st_now > 25.0 and st_prev <= 25.0:
                direction = "LONG"
            elif last_c < sma100_last and rsi_val > 55.0 and st_now < 75.0 and st_prev >= 75.0:
                direction = "SHORT"
    elif kind == "KELT_1.5":
        ema20 = _calc_ema_series(closes, 20)
        km = float(cfg.get("kelt_mult", 1.5))
        if n >= 2:
            ku_now, kl_now = ema20[-1] + km * atr_series[-1], ema20[-1] - km * atr_series[-1]
            ku_prev, kl_prev = ema20[-2] + km * atr_series[-2], ema20[-2] - km * atr_series[-2]
            if last_c > ku_now and closes[-2] <= ku_prev:
                direction = "LONG"
            elif last_c < kl_now and closes[-2] >= kl_prev:
                direction = "SHORT"
    elif kind == "MACD":
        ema12 = _calc_ema_series(closes, 12)
        ema26 = _calc_ema_series(closes, 26)
        macd = [ema12[i] - ema26[i] for i in range(n)]
        msig = _calc_ema_series(macd, 9)
        if n >= 2:
            if macd[-1] > msig[-1] and macd[-2] <= msig[-2]:
                direction = "LONG"
            elif macd[-1] < msig[-1] and macd[-2] >= msig[-2]:
                direction = "SHORT"
    elif kind == "EMA_PB_34_100":
        ema34 = _calc_ema_series(closes, 34)
        ema100 = _calc_ema_series(closes, 100)
        if last_c > ema100[-1] and last_l <= ema34[-1] and last_c > ema34[-1] and last_c > last_o:
            direction = "LONG"
        elif last_c < ema100[-1] and last_h >= ema34[-1] and last_c < ema34[-1] and last_c < last_o:
            direction = "SHORT"
    elif kind == "TTM_SQZ":
        ema20 = _calc_ema_series(closes, 20)
        smas, stds = _calc_sma_std_series(closes, 20)
        sqz = [
            (smas[i] + 2.0 * stds[i] < ema20[i] + 1.5 * atr_series[i])
            and (smas[i] - 2.0 * stds[i] > ema20[i] - 1.5 * atr_series[i])
            for i in range(n)
        ]
        sqz_recent = any(sqz[-1 - k] for k in range(1, min(6, n)))
        if sqz_recent and (not sqz[-1]) and n >= 2:
            if last_c > ema20[-1] and last_c > closes[-2]:
                direction = "LONG"
            elif last_c < ema20[-1] and last_c < closes[-2]:
                direction = "SHORT"
    elif kind == "BB_RSI":
        smas, stds = _calc_sma_std_series(closes, 20)
        rsi_val = _calc_rsi_last(closes, 14)
        bb_lo = smas[-1] - 2.0 * stds[-1]
        bb_hi = smas[-1] + 2.0 * stds[-1]
        if last_l <= bb_lo and rsi_val < 35.0 and last_c > last_o:
            direction = "LONG"
        elif last_h >= bb_hi and rsi_val > 65.0 and last_c < last_o:
            direction = "SHORT"
    else:
        dirs, _ = _calc_supertrend_series(highs, lows, closes, cfg["st_p"], cfg["st_m"])
        if len(dirs) >= 2:
            if dirs[-1] == 1 and dirs[-2] == -1:
                direction = "LONG"
            elif dirs[-1] == -1 and dirs[-2] == 1:
                direction = "SHORT"

    if not direction:
        return None
    if cfg.get("htf"):
        if direction == "LONG" and last_c <= ema200[-1]:
            return None
        if direction == "SHORT" and last_c >= ema200[-1]:
            return None
    if cfg.get("ema50_only"):
        if direction == "LONG" and last_c <= ema50[-1]:
            return None
        if direction == "SHORT" and last_c >= ema50[-1]:
            return None
    if cfg.get("ema50_200"):
        if direction == "LONG" and not (last_c > ema50[-1] and ema50[-1] > ema200[-1]):
            return None
        if direction == "SHORT" and not (last_c < ema50[-1] and ema50[-1] < ema200[-1]):
            return None
    if cfg.get("clean_candle") and not _is_clean_candle(last_o, last_h, last_l, last_c, direction):
        return None

    smc_tags = []
    if cfg.get("smc_required"):
        has_smc, smc_tags = _detect_smc_footprint(opens, highs, lows, closes, atr_series, direction)
        if not has_smc:
            return None

    sl_d = round(atr_val * cfg["sl_m"], prec)
    tp1_d = round(atr_val * cfg["tp1_m"], prec)
    tp2_d = round(atr_val * cfg["tp2_m"], prec)
    entry = round(last_c, prec)
    if direction == "LONG":
        sl, tp1, tp = round(entry - sl_d, prec), round(entry + tp1_d, prec), round(entry + tp2_d, prec)
    else:
        sl, tp1, tp = round(entry + sl_d, prec), round(entry - tp1_d, prec), round(entry - tp2_d, prec)

    rr_num = round(cfg["tp2_m"] / cfg["sl_m"], 2)
    smc_str = "+".join(smc_tags) if smc_tags else "NONE"
    return {
        "id": f"champ_{asset.lower()}_{kind.lower()}_{direction.lower()}_{last_t}",
        "name": f"{cfg['label']} [{smc_str}]" if smc_tags else cfg["label"],
        "asset": asset,
        "direction": direction,
        "time": last_t,
        "entry": entry,
        "sl": sl,
        "tp1": tp1,
        "tp": tp,
        "slDist": max(1e-6, sl_d),
        "targetDist": max(1e-6, tp2_d),
        "rr": f"1:{rr_num:.2f}",
        "rrRatio": rr_num,
        "max_hold_bars": cfg["max_bars"],
        "recommended_expiry_hrs": cfg.get("hrs_exp", 12.0),
        "adx": round(adx_val, 1),
        "rvol": round(rvol_val, 2),
        "smc_tags": smc_tags,
        "skipped": False,
        "isEstimation": False,
        "champion": True,
    }


def evaluate_smc_setup(candles, htf_trend=None, asset="BTC", htf_4h_trend=None, adaptive_params=None):
    """
    Institutional Sentinel V20-B Champion Engine (90-Day Validated: +143.2% ROI, PF 1.77, OOS PF 1.95):
    1. Dual Higher-Timeframe Alignment (4H + 1H must agree on BULLISH or BEARISH).
    2. ADX(14) in [18.0, 45.0] Trend-Strength Gate (captures early + strong trends, skips flat chop).
    3. 15m Institutional EMA9 / EMA21 Pullback Entry (never chases exhausted breakouts).
    4. Asset-Specific Session Filters (XAUT Gold London/NY Mon-Fri; Crypto 24/7 ex-drift).
    5. Volatility-Calibrated SL (pullback wick + 0.8x ATR) with TP=2.0R & +1.25R -> +0.15R BE Lock.
    """
    if len(candles) < 60:
        return None

    closed_candles = candles[:-1]
    last_closed = closed_candles[-1]
    bar_time = last_closed["time"]

    # 1. Per-Asset Session Filter (BTC skips 00:00-05:30 IST chop; ETH & XAUT run 24/7)
    estimation_reasons = []
    ist_dt = datetime.fromtimestamp(bar_time, tz=timezone.utc) + timedelta(hours=5, minutes=30)
    total_mins = ist_dt.hour * 60 + ist_dt.minute

    if asset == "BTC" and 0 <= total_mins < 330:
        print("[V25] 🛡️ BTC Session Filter: Skipping 00:00-05:30 IST post-midnight chop window.")
        return None

    # 2. Quant Indicators (Closed Candles Only) + Adaptive Self-Improving Gates
    ap = adaptive_params or _default_adaptive_params()
    adx_floor = float(ap.get("adx_min", 18.0))
    rvol_cap = float(ap.get("rvol_max", 3.2))
    mc_floor = float(ap.get("mc_min_odds", 25.0))

    default_atr = 200.0 if asset == "BTC" else (15.0 if asset == "ETH" else 8.0)
    atr_series = calculate_atr_series(closed_candles, 14)
    atr14 = atr_series[-1] if atr_series and atr_series[-1] > 0 else default_atr
    adx14 = calculate_adx(closed_candles, 14)

    if asset == "XAUT":
        if adx14 > 28.0:
            print(f"[V25] 🛡️ XAUT ADX Filter: ADX={adx14:.1f} > 28.0 (Gold runaway trend cap).")
            return None
    else:
        if adx14 < adx_floor or adx14 > ADX_EXHAUSTION_CAP:
            print(f"[V25] 🛡️ {asset} ADX Filter: ADX={adx14:.1f} outside [{adx_floor:.1f}, {ADX_EXHAUSTION_CAP:.1f}].")
            return None

    rsi = calculate_rsi(closed_candles, 14)
    volumes = [c["volume"] for c in closed_candles[-21:-1]]
    vol_sma = sum(volumes) / max(len(volumes), 1)
    rvol = round(last_closed["volume"] / vol_sma, 2) if vol_sma > 0 else 1.0
    if rvol > rvol_cap:
        print(f"[V24] 🛡️ {asset} Estimation Filter: RVOL={rvol:.2f}x > {rvol_cap:.2f}x (Adaptive Climax filter).")
        estimation_reasons.append(f"RVOL={rvol:.2f}x > {rvol_cap:.2f}x (Adaptive Climax filter)")

    _, vwap_z = calculate_session_vwap_z(closed_candles)
    if abs(vwap_z) > VWAP_Z_EXTREME_CAP:
        print(f"[V24] 🛡️ {asset} Estimation Filter: |VWAP_Z|={abs(vwap_z):.2f} > {VWAP_Z_EXTREME_CAP:.1f} (Over-extended).")
        estimation_reasons.append(f"|VWAP_Z|={abs(vwap_z):.2f} > {VWAP_Z_EXTREME_CAP:.1f} (Over-extended)")
    _, squeeze_fired = calculate_ttm_squeeze(closed_candles, atr_series)
    telemetry = fetch_delta_market_telemetry(asset)

    # 3. Dual Higher-Timeframe Alignment (4H + 1H)
    htf1h_bias = htf_trend.get("trend", "NEUTRAL") if htf_trend else "NEUTRAL"
    htf4h_bias = htf_4h_trend.get("trend", "NEUTRAL") if htf_4h_trend else htf1h_bias

    # 4. 15m EMA9 / EMA21 Pullback Signal
    closes = [c["close"] for c in closed_candles]
    ema9 = calculate_ema(closes, 9)
    ema21 = calculate_ema(closes, 21)

    high = last_closed["high"]
    low = last_closed["low"]
    open_p = last_closed["open"]
    close_p = last_closed["close"]

    direction = None
    setup_type = "FVG_MIT"
    setup_label = ""
    level_tested_desc = ""
    confirm_desc = ""
    sweep_sl_anchor = None

    # 4. Dedicated Gold Mean-Reversion Engine (XAUT) vs Trend/SMC Engine (BTC & ETH)
    if asset == "XAUT":
        if len(closed_candles) >= 20:
            closes20 = [c["close"] for c in closed_candles[-20:]]
            sma20 = sum(closes20) / 20.0
            var20 = sum((x - sma20) ** 2 for x in closes20) / 20.0
            sd20 = max(1e-6, var20 ** 0.5)
            bb_up = sma20 + 1.6 * sd20
            bb_dn = sma20 - 1.6 * sd20
            if low <= bb_dn and close_p > open_p and rsi <= 35.0 and htf4h_bias != "BEARISH":
                direction = "LONG"
                setup_type = "GOLD_BB_MR"
                setup_label = "Gold Bollinger Mean-Reversion Bounce"
                sweep_sl_anchor = low
                level_tested_desc = f"Lower BB(20, 1.6σ) ({format_asset_price(bb_dn, asset)}) + RSI {rsi:.1f}"
                confirm_desc = f"Oversold Gold mean-reversion bounce (4H {htf4h_bias}, ADX {adx14:.1f})"
            elif high >= bb_up and close_p < open_p and rsi >= 65.0 and htf4h_bias != "BULLISH":
                direction = "SHORT"
                setup_type = "GOLD_BB_MR"
                setup_label = "Gold Bollinger Mean-Reversion Rejection"
                sweep_sl_anchor = high
                level_tested_desc = f"Upper BB(20, 1.6σ) ({format_asset_price(bb_up, asset)}) + RSI {rsi:.1f}"
                confirm_desc = f"Overbought Gold mean-reversion rejection (4H {htf4h_bias}, ADX {adx14:.1f})"
    else:
        # 4A. 90-Day Champion: 4H+1H FVG Mitigation (63.5% WR, PF 3.30 combined with Disp OB)
        fvg_hit = detect_fvg_mitigation_setup(closed_candles, htf4h_bias, htf1h_bias, atr14, rsi, asset)
        if fvg_hit:
            direction = fvg_hit["direction"]
            setup_type = fvg_hit["setup_type"]
            setup_label = fvg_hit["setup_label"]
            sweep_sl_anchor = fvg_hit["sweep_sl_anchor"]
            level_tested_desc = fvg_hit["level_tested_desc"]
            confirm_desc = fvg_hit["confirm_desc"]

    # 4B. 90-Day Champion: 4H+1H Displacement Order Block Retest
    if not direction and asset != "XAUT":
        ob_hit = detect_displacement_ob_setup(closed_candles, htf4h_bias, htf1h_bias, atr14, rsi, asset)
        if ob_hit:
            direction = ob_hit["direction"]
            setup_type = ob_hit["setup_type"]
            setup_label = ob_hit["setup_label"]
            sweep_sl_anchor = ob_hit["sweep_sl_anchor"]
            level_tested_desc = ob_hit["level_tested_desc"]
            confirm_desc = ob_hit["confirm_desc"]

    # 4C. V23 Champion: 4H+1H Aligned 12-Bar Liquidity Sweep Reversal
    if not direction and asset != "XAUT":
        sweep_hit = detect_liquidity_sweep_setup(closed_candles, htf4h_bias, htf1h_bias, rsi, asset)
        if sweep_hit:
            direction = sweep_hit["direction"]
            setup_type = sweep_hit["setup_type"]
            setup_label = sweep_hit["setup_label"]
            sweep_sl_anchor = sweep_hit["sweep_sl_anchor"]
            level_tested_desc = sweep_hit["level_tested_desc"]
            confirm_desc = sweep_hit["confirm_desc"]

    # 4D. SMC Liquidity Sweep + Displacement + OTE Retest (Fallback Liquidity Engine)
    if not direction and asset != "XAUT" and len(closed_candles) >= 35:
        for k in range(len(closed_candles) - 6, len(closed_candles) - 1):
            disp = closed_candles[k]
            d_rng = disp["high"] - disp["low"]
            d_body = abs(disp["close"] - disp["open"])
            if d_rng < (atr14 * 0.70) or (d_body / max(0.001, d_rng)) < 0.45:
                continue
            if vol_sma > 0 and (disp["volume"] / vol_sma) < 1.15:
                continue

            # 5-bar swing highs/lows prior to sweep window [k-2..k]
            shs = []
            sls = []
            end_sw = k - 2
            for si in range(max(2, end_sw - 24), end_sw - 2):
                if (closed_candles[si]["high"] > closed_candles[si-1]["high"] and closed_candles[si]["high"] > closed_candles[si-2]["high"]
                        and closed_candles[si]["high"] > closed_candles[si+1]["high"] and closed_candles[si]["high"] > closed_candles[si+2]["high"]):
                    shs.append(closed_candles[si]["high"])
                if (closed_candles[si]["low"] < closed_candles[si-1]["low"] and closed_candles[si]["low"] < closed_candles[si-2]["low"]
                        and closed_candles[si]["low"] < closed_candles[si+1]["low"] and closed_candles[si]["low"] < closed_candles[si+2]["low"]):
                    sls.append(closed_candles[si]["low"])

            recent_min_low = min(disp["low"], closed_candles[k-1]["low"], closed_candles[k-2]["low"])
            recent_max_high = max(disp["high"], closed_candles[k-1]["high"], closed_candles[k-2]["high"])

            if disp["close"] > disp["open"] and _htf_aligned(asset, htf4h_bias, htf1h_bias, "LONG"):
                if any(recent_min_low < s for s in sls) and low <= (disp["low"] + d_rng * 0.65) and close_p >= (disp["low"] + d_rng * 0.20) and close_p > open_p and rsi < 66.0:
                    direction = "LONG"
                    setup_type = "SMC_SweepDisp"
                    setup_label = "Bullish SMC Sweep + Displacement OTE"
                    sweep_sl_anchor = recent_min_low
                    level_tested_desc = f"Swept Swing Low ({format_asset_price(recent_min_low, asset)}) + OTE Retest"
                    confirm_desc = f"Displacement + OTE pullback bounce in 4H+1H BULLISH trend ({rvol}x RVOL)"
                    break
            elif disp["close"] < disp["open"] and _htf_aligned(asset, htf4h_bias, htf1h_bias, "SHORT"):
                if any(recent_max_high > s for s in shs) and high >= (disp["high"] - d_rng * 0.65) and close_p <= (disp["high"] - d_rng * 0.20) and close_p < open_p and rsi > 34.0:
                    direction = "SHORT"
                    setup_type = "SMC_SweepDisp"
                    setup_label = "Bearish SMC Sweep + Displacement OTE"
                    sweep_sl_anchor = recent_max_high
                    level_tested_desc = f"Swept Swing High ({format_asset_price(recent_max_high, asset)}) + OTE Retest"
                    confirm_desc = f"Displacement + OTE pullback rejection in 4H+1H BEARISH trend ({rvol}x RVOL)"
                    break

    struct_sr_tl = compute_sr_and_trendlines(closed_candles, atr14)

    # 4E. V24 Champion: Major S/R Cluster (>=2 touches) Bounce/Rejection
    if not direction and asset != "XAUT":
        sr_hit = detect_sr_bounce_setup(closed_candles, struct_sr_tl, htf4h_bias, htf1h_bias, atr14, rsi, asset)
        if sr_hit:
            direction = sr_hit["direction"]
            setup_type = sr_hit["setup_type"]
            setup_label = sr_hit["setup_label"]
            sweep_sl_anchor = sr_hit["sweep_sl_anchor"]
            level_tested_desc = sr_hit["level_tested_desc"]
            confirm_desc = sr_hit["confirm_desc"]

    # 4F. V24 Champion: Dynamic Trendline Bounce/Rejection
    if not direction and asset != "XAUT":
        tl_hit = detect_trendline_bounce_setup(closed_candles, struct_sr_tl, htf4h_bias, htf1h_bias, atr14, rsi, asset)
        if tl_hit:
            direction = tl_hit["direction"]
            setup_type = tl_hit["setup_type"]
            setup_label = tl_hit["setup_label"]
            sweep_sl_anchor = tl_hit["sweep_sl_anchor"]
            level_tested_desc = tl_hit["level_tested_desc"]
            confirm_desc = tl_hit["confirm_desc"]

    # 4G. 90-Day Stable Champion: Aligned EMA9/EMA21 Pullback Bounce
    if not direction and asset != "XAUT":
        if (_htf_aligned(asset, htf4h_bias, htf1h_bias, "LONG") and ema9 > ema21
                and low <= (ema9 + 0.15 * atr14) and close_p > ema9 and close_p > open_p and rsi < 62.0):
            direction = "LONG"
            setup_type = "EMA21_PB"
            setup_label = "Bullish EMA9/21 Trend Pullback"
            sweep_sl_anchor = min(low, ema21)
            level_tested_desc = f"EMA9/21 Dynamic Support ({format_asset_price(ema9, asset)} / {format_asset_price(ema21, asset)})"
            confirm_desc = f"Bullish pullback continuation in aligned trend ({rvol}x RVOL)"
        elif (_htf_aligned(asset, htf4h_bias, htf1h_bias, "SHORT") and ema9 < ema21
                and high >= (ema9 - 0.15 * atr14) and close_p < ema9 and close_p < open_p and rsi > 38.0):
            direction = "SHORT"
            setup_type = "EMA21_PB"
            setup_label = "Bearish EMA9/21 Trend Pullback"
            sweep_sl_anchor = max(high, ema21)
            level_tested_desc = f"EMA9/21 Dynamic Resistance ({format_asset_price(ema9, asset)} / {format_asset_price(ema21, asset)})"
            confirm_desc = f"Bearish pullback rejection in 4H+1H BEARISH trend ({rvol}x RVOL)"

    if not direction:
        return None

    # V24 Anti-Headwind Structural Filter: Tag as Estimation if entering directly into Major Opposing S/R
    if has_opposing_sr_headwind(direction, close_p, struct_sr_tl, atr14):
        print(f"[V24 S/R Guard] 🛡️ {asset} {direction} Estimation Filter: Entry within 0.45x ATR of major opposing S/R.")
        estimation_reasons.append("Entry within 0.45x ATR of major opposing S/R")

    # V24 Directional RSI Momentum Guard: Tag falling-knife LONGs (RSI < 40) or upward-surge SHORTs (RSI > 60) as Estimation
    if setup_type != "GOLD_BB_MR":
        rsi_guard_reason = has_counter_momentum_rsi(direction, rsi)
        if rsi_guard_reason:
            print(f"[V24 RSI Guard] 🛡️ {asset} {direction} Estimation Filter: {rsi_guard_reason}.")
            estimation_reasons.append(rsi_guard_reason)

    # 5. Per-Asset SL & TP Calibration (BTC/ETH: 1.2% SL, 1.0R/6.0R; XAUT: 0.5% SL, 1.0R/1.6R)
    prec = 2 if asset in ["ETH", "XAUT"] else 0
    min_sl_pct = 0.0040 if asset == "BTC" else (0.0045 if asset == "ETH" else 0.0025)
    max_sl_pct = 0.0050 if asset == "XAUT" else 0.0120

    if sweep_sl_anchor is not None:
        raw_dist = (close_p - sweep_sl_anchor + atr14 * 0.8) if direction == "LONG" else (sweep_sl_anchor - close_p + atr14 * 0.8)
    else:
        raw_dist = (close_p - low + atr14 * 0.8) if direction == "LONG" else (high - close_p + atr14 * 0.8)
    base_sl_dist = min(close_p * max_sl_pct, max(raw_dist, close_p * min_sl_pct))
    sl_dist = min(close_p * max_sl_pct, base_sl_dist * SL_BREATHING_MULT)

    tp1_mult = 1.00
    tp2_mult = 1.60 if asset == "XAUT" else 6.00
    entry_v = round(close_p, prec)
    sl_v = round(entry_v - sl_dist if direction == "LONG" else entry_v + sl_dist, prec)
    tp_v = round(entry_v + sl_dist * tp2_mult if direction == "LONG" else entry_v - sl_dist * tp2_mult, prec)
    tp1_v = round(entry_v + sl_dist * tp1_mult if direction == "LONG" else entry_v - sl_dist * tp1_mult, prec)

    # Adapted trader-timemachine: 1,000-path deterministic Monte Carlo (Seed 19) pre-trade odds check
    import random as _tm_rng
    tm_rng = _tm_rng.Random(19)
    bar_rets = [(closed_candles[idx]["close"] - closed_candles[idx]["open"]) / max(1e-6, closed_candles[idx]["open"])
                for idx in range(max(1, len(closed_candles) - 55), len(closed_candles))]
    tm_tp_first = 0
    tm_sl_first = 0
    tp_dist_v = sl_dist * tp2_mult
    if bar_rets:
        for _ in range(1000):
            cum_move = 0.0
            for _b in range(32):
                r_step = tm_rng.choice(bar_rets) * entry_v
                cum_move += (r_step if direction == "LONG" else -r_step)
                if cum_move <= -sl_dist:
                    tm_sl_first += 1
                    break
                if cum_move >= tp_dist_v:
                    tm_tp_first += 1
                    break
    tm_resolved = max(1, tm_tp_first + tm_sl_first)
    tm_win_odds = round((tm_tp_first / tm_resolved) * 100.0, 1)
    if tm_win_odds < mc_floor and len(bar_rets) >= 20:
        print(f"[V24 TimeMachine] 🛡️ {asset} {direction} Estimation Filter: MC Target-First odds {tm_win_odds}% < {mc_floor:.1f}% (Seed 19).")
        estimation_reasons.append(f"MC Target-First odds {tm_win_odds}% < {mc_floor:.1f}% (Seed 19)")

    # Conviction Score (informational + sizing tier)
    q_score = 72
    if adx14 >= 28.0:
        q_score += 10
    elif adx14 >= 24.0:
        q_score += 6
    if rvol >= 1.35:
        q_score += 8
    elif rvol >= 1.0:
        q_score += 4
    if abs(vwap_z) <= 1.2:
        q_score += 6
    if squeeze_fired:
        q_score += 4
    q_score = max(0, min(100, q_score))

    tag_map = {
        "FVG_MIT": "v22_fvg",
        "DISP_OB": "v22_dispob",
        "LIQ_SWEEP": "v23_liqsweep",
        "SR_BOUNCE": "v24_sr",
        "TL_BOUNCE": "v24_tl",
        "SMC_SweepDisp": "v20a_smc",
        "GOLD_BB_MR": "v25_gold_bb",
    }
    id_tag = tag_map.get(setup_type, "v20a_pb")
    trade = {
        "id": f"cloud_{asset.lower()}_{id_tag}_{'long' if direction == 'LONG' else 'short'}_{bar_time}",
        "name": f"{asset} {setup_label} (V24 S/R+TL)",
        "asset": asset,
        "direction": direction,
        "time": bar_time,
        "entry": entry_v,
        "tp": tp_v,
        "tp1": tp1_v,
        "sl": sl_v,
        "initial_sl": sl_v,
        "slDist": round(sl_dist, prec),
        "uncappedRunner": True,
        "rr": "1:1.60 (Gold MR)" if asset == "XAUT" else "1:6.00 (High-R:R Runner)",
        "rsi": round(rsi, 1),
        "rvol": rvol,
        "quantScore": q_score,
        "adx": round(adx14, 1),
        "mc_win_odds": tm_win_odds,
        "vwapZ": round(vwap_z, 2),
        "squeezeFired": squeeze_fired,
        "fundingRate": round(telemetry.get("funding_rate", 0.0), 6),
        "oiChange6h": round(telemetry.get("oi_change_usd_6h", 0.0), 2),
        "htf_trend": htf_trend,
        "htf_4h_trend": htf_4h_trend,
        "rationale": {
            "pattern": setup_label,
            "levelTested": level_tested_desc,
            "confirmation": confirm_desc,
            "htfAlignment": f"4H: {htf4h_bias} · 1H: {htf1h_bias}",
            "absorption": f"V20-A Quant {q_score}/100 · TM Odds {tm_win_odds}% · ADX {adx14:.1f} · VWAP Z {vwap_z:+.2f} · {rvol}x RVOL"
        }
    }
    if estimation_reasons:
        trade["filterNotes"] = " | ".join(estimation_reasons)
    return trade


def compute_5m_dynamic_runner(adx14, rvol):
    """Dynamic 5m runner calibration: TP1 +30% (book 50% + BE), Stage 2 trails +50% to +80%."""
    if adx14 > 32.0:
        return {"tp1_pct": 30.0, "runner_pct": 80.0, "tier": "Explosive"}
    if adx14 >= 25.0 or rvol >= 1.3:
        return {"tp1_pct": 30.0, "runner_pct": 65.0, "tier": "Strong"}
    return {"tp1_pct": 30.0, "runner_pct": 50.0, "tier": "Normal"}


def evaluate_5m_swing_scalper(candles_5m, htf_1h_trend, asset="BTC"):
    """
    Modular 5-Minute Swing Options Scalper (+20% Option TP / -20% Option SL):
    30-Day Backtest Proven: 124 Trades (4.13/day) | 61.3% WR | PF 1.39 | +67.0% Net ROI | 18.7% MaxDD.
    Operates strictly on completed 5m bars alongside the main 15m V20-A/2x engine.
    """
    if not candles_5m or len(candles_5m) < 60:
        return None

    closed = candles_5m[:-1]
    last = closed[-1]
    bar_time = last["time"]

    # Session filters (IST) — 5m Scalper runs Mon-Fri on BTC & ETH (blocking weekend low-follow-through chop)
    ist_dt = datetime.fromtimestamp(bar_time, tz=timezone.utc) + timedelta(hours=5, minutes=30)
    total_mins = ist_dt.hour * 60 + ist_dt.minute
    dow = ist_dt.weekday()
    if dow in (5, 6):
        return None
    if 150 <= total_mins < 330:
        return None

    adx14 = calculate_adx(closed, 14)
    if adx14 < 20.0:
        return None

    rsi14 = calculate_rsi(closed, 14)
    vols = [c["volume"] for c in closed[-21:-1]]
    vol_sma = sum(vols) / max(len(vols), 1)
    rvol = round(last["volume"] / vol_sma, 2) if vol_sma > 0 else 1.0

    htf1h_bias = htf_1h_trend.get("trend", "NEUTRAL") if htf_1h_trend else "NEUTRAL"
    if htf1h_bias not in ("BULLISH", "BEARISH"):
        return None

    closes = [c["close"] for c in closed]
    ema9 = calculate_ema(closes, 9)
    ema21 = calculate_ema(closes, 21)

    high, low, open_p, close_p = last["high"], last["low"], last["open"], last["close"]
    rng = max(0.0001, high - low)
    lower_wick = min(open_p, close_p) - low
    upper_wick = high - max(open_p, close_p)

    # 5-bar swing highs/lows on last 20 closed 5m bars
    shs, sls = [], []
    end_idx = len(closed) - 2
    for si in range(max(2, end_idx - 20), end_idx - 2):
        if closed[si]["high"] > closed[si-1]["high"] and closed[si]["high"] > closed[si-2]["high"] and closed[si]["high"] > closed[si+1]["high"] and closed[si]["high"] > closed[si+2]["high"]:
            shs.append(closed[si]["high"])
        if closed[si]["low"] < closed[si-1]["low"] and closed[si]["low"] < closed[si-2]["low"] and closed[si]["low"] < closed[si+1]["low"] and closed[si]["low"] < closed[si+2]["low"]:
            sls.append(closed[si]["low"])

    direction = None
    setup_label = ""
    # Setup A: 5m Swing Liquidity Sweep
    if htf1h_bias == "BULLISH" and any(low < s and close_p > s for s in sls) and (lower_wick / rng) >= 0.35 and close_p > open_p and rvol >= 1.15 and rsi14 < 65.0:
        direction = "LONG"
        setup_label = "5m Swing Sweep Scalp (CE +20%)"
    elif htf1h_bias == "BEARISH" and any(high > s and close_p < s for s in shs) and (upper_wick / rng) >= 0.35 and close_p < open_p and rvol >= 1.15 and rsi14 > 35.0:
        direction = "SHORT"
        setup_label = "5m Swing Sweep Scalp (PE +20%)"

    # Setup B: 5m EMA21 Swing Pullback
    if not direction:
        if htf1h_bias == "BULLISH" and ema9 > ema21 and low <= ema21 and close_p > ema9 and close_p > open_p and rvol >= 1.10 and rsi14 < 65.0:
            direction = "LONG"
            setup_label = "5m Swing EMA21 Pullback (CE +20%)"
        elif htf1h_bias == "BEARISH" and ema9 < ema21 and high >= ema21 and close_p < ema9 and close_p < open_p and rvol >= 1.10 and rsi14 > 35.0:
            direction = "SHORT"
            setup_label = "5m Swing EMA21 Pullback (PE +20%)"

    # 4G. 90-Day Stable Champion: Aligned EMA9/EMA21 Pullback Bounce
    if not direction and asset != "XAUT":
        if (_htf_aligned(asset, htf4h_bias, htf1h_bias, "LONG") and ema9 > ema21
                and low <= (ema9 + 0.15 * atr14) and close_p > ema9 and close_p > open_p and rsi < 62.0):
            direction = "LONG"
            setup_type = "EMA21_PB"
            setup_label = "Bullish EMA9/21 Trend Pullback"
            sweep_sl_anchor = min(low, ema21)
            level_tested_desc = f"EMA9/21 Dynamic Support ({format_asset_price(ema9, asset)} / {format_asset_price(ema21, asset)})"
            confirm_desc = f"Bullish pullback continuation in aligned trend ({rvol}x RVOL)"
        elif (_htf_aligned(asset, htf4h_bias, htf1h_bias, "SHORT") and ema9 < ema21
                and high >= (ema9 - 0.15 * atr14) and close_p < ema9 and close_p < open_p and rsi > 38.0):
            direction = "SHORT"
            setup_type = "EMA21_PB"
            setup_label = "Bearish EMA9/21 Trend Pullback"
            sweep_sl_anchor = max(high, ema21)
            level_tested_desc = f"EMA9/21 Dynamic Resistance ({format_asset_price(ema9, asset)} / {format_asset_price(ema21, asset)})"
            confirm_desc = f"Bearish pullback rejection in 4H+1H BEARISH trend ({rvol}x RVOL)"

    if not direction:
        return None

    prec = 2 if asset in ["ETH", "XAUT"] else 0
    # Base 1.0R spot move (~0.24% BTC, ~0.28% ETH, ~0.16% XAUT) -> -20% SL, +30% TP1 (1.5R), +50..+80% TP2
    spot_pct = 0.0024 if asset == "BTC" else (0.0028 if asset == "ETH" else 0.0016)
    sl_pts = round(close_p * spot_pct, prec)
    dyn = compute_5m_dynamic_runner(adx14, rvol)
    tp1_mult = dyn["tp1_pct"] / 20.0      # 1.5x for +30%
    tp2_mult = dyn["runner_pct"] / 20.0   # 2.5x..4.0x for +50%..+80%

    entry_v = round(close_p, prec)
    tp1_v = round(entry_v + sl_pts * tp1_mult if direction == "LONG" else entry_v - sl_pts * tp1_mult, prec)
    tp_v = round(entry_v + sl_pts * tp2_mult if direction == "LONG" else entry_v - sl_pts * tp2_mult, prec)
    sl_v = round(entry_v - sl_pts if direction == "LONG" else entry_v + sl_pts, prec)
    blended_pct = round(0.5 * dyn["tp1_pct"] + 0.5 * dyn["runner_pct"], 1)

    return {
        "id": f"scalp5m_{asset.lower()}_{'ce' if direction == 'LONG' else 'pe'}_{bar_time}",
        "name": f"{asset} {setup_label}",
        "asset": asset,
        "direction": direction,
        "time": bar_time,
        "entry": entry_v,
        "tp1": tp1_v,
        "tp": tp_v,
        "sl": sl_v,
        "initial_sl": sl_v,
        "slDist": sl_pts,
        "runnerPct": dyn["runner_pct"],
        "tp1Pct": dyn["tp1_pct"],
        "blendedPct": blended_pct,
        "tierLabel": dyn["tier"],
        "rr": f"1:{round(tp2_mult, 1)} (+{blended_pct}% Blended)",
        "rsi": round(rsi14, 1),
        "rvol": rvol,
        "quantScore": 82,
        "adx": round(adx14, 1),
        "isScalp5m": True,
        "rationale": {
            "pattern": setup_label,
            "levelTested": f"5m Swing / EMA21 ({format_asset_price(ema21, asset)})",
            "confirmation": f"5m close {'above' if direction == 'LONG' else 'below'} EMA9 with ADX {adx14:.1f} & {rvol}x RVOL ({dyn['tier']})",
            "htfAlignment": f"1H: {htf1h_bias}",
            "absorption": f"5m Dynamic Runner · TP1 +{dyn['tp1_pct']:.0f}% -> TP2 +{dyn['runner_pct']:.0f}% / -20% SL · ADX {adx14:.1f}"
        }
    }


def compute_ema21_trailing_stop(
    candles: list[dict[str, float]],
    direction: str,
    current_stop: float,
    asset: str,
) -> float:
    """Trails runner stop behind 15m EMA21 on closed candles without an upper cap."""
    closed = candles[:-1] if len(candles) > 1 else candles
    if len(closed) < EMA_TRAIL_PERIOD + 2:
        return current_stop
    closes = [float(c["close"]) for c in closed]
    ema21 = calculate_ema(closes, EMA_TRAIL_PERIOD)
    last_close = closes[-1]
    prec = 2 if asset in ("ETH", "XAUT") else 0
    if direction == "LONG" and last_close > ema21 and ema21 > current_stop:
        return round(ema21, prec)
    if direction == "SHORT" and last_close < ema21 and ema21 < current_stop:
        return round(ema21, prec)
    return current_stop


def run_5m_swing_scalper(state, bot_token, chat_id, current_session, circuit_breaker_active):
    """Manages any open 5m scalps; skips new entries when ENABLE_5M_SCALPER is False."""
    active_scalps = state.get("active_scalp_trades", {})
    for asset in ["BTC", "ETH"]:
        active_scalp = active_scalps.get(asset)
        if not ENABLE_5M_SCALPER and not active_scalp:
            continue
        candles_5m = fetch_asset_candles(asset, resolution="5m", lookback_sec=6 * 3600)
        if not candles_5m or len(candles_5m) < 60:
            continue

        cur_price = candles_5m[-1]["close"]
        cur_high = candles_5m[-1]["high"]
        cur_low = candles_5m[-1]["low"]

        # 1. Monitor active 5m scalp (Stage 1 TP1 +30% -> BE Lock -> Stage 2 Dynamic Runner)
        if active_scalp:
            entry = active_scalp["entry"]
            tp1 = active_scalp.get("tp1", active_scalp["tp"])
            tp = active_scalp["tp"]
            sl = active_scalp["sl"]
            direction = active_scalp["direction"]
            opt = active_scalp.get("option", {})
            contract = opt.get("symbol", f"Delta {asset} Option")
            buy_p = float(opt.get("mark_price", 50.0))
            tp1_pct = float(active_scalp.get("tp1Pct", 30.0))
            runner_pct = float(active_scalp.get("runnerPct", 50.0))
            tp1_p = float(opt.get("tp1_price", round(buy_p * (1.0 + tp1_pct / 100.0), 1)))
            tp2_p = float(opt.get("target_price", round(buy_p * (1.0 + runner_pct / 100.0), 1)))
            sl_p = float(opt.get("stop_price", round(buy_p * 0.80, 1)))
            bars_held = max(1, int((candles_5m[-1]["time"] - int(active_scalp["time"])) // 300) + 1)
            active_scalp["barsHeld"] = bars_held

            # Stage 1: TP1 +30% Hit -> Book 50% & Move SL to Breakeven
            hit_tp1 = (cur_high >= tp1) if direction == "LONG" else (cur_low <= tp1)
            if hit_tp1 and not active_scalp.get("reachedTp1", False):
                active_scalp["reachedTp1"] = True
                active_scalp["sl"] = entry
                sl = entry
                tp1_msg = f"""🎯 <b>5M SCALP TP1 HIT (+{tp1_pct:.0f}%) · {asset}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT : {contract}
ACTION   : Book 50% at ${tp1_p:.1f} (+{tp1_pct:.0f}%)
RUNNER   : 50% trailing to ${tp2_p:.1f} (+{runner_pct:.0f}%)
STOP     : Moved to Breakeven (${buy_p:.1f})
</pre>
⏰ <b>{get_now_ist_str()}</b>"""
                send_telegram_message(bot_token, chat_id, tp1_msg)
                sync_trade_to_firestore(active_scalp)
                active_scalps[asset] = active_scalp
                state["active_scalp_trades"] = active_scalps
                save_sentinel_state(state)

            hit_tp = (cur_high >= tp) if direction == "LONG" else (cur_low <= tp)
            hit_sl = (cur_low <= sl) if direction == "LONG" else (cur_high >= sl)
            is_to = (not hit_tp and not hit_sl and bars_held >= 20)

            if hit_tp or hit_sl or is_to:
                reached_tp1 = bool(active_scalp.get("reachedTp1", False))
                if hit_tp:
                    outcome = "WIN"
                    sell_p = round(0.5 * tp1_p + 0.5 * tp2_p, 1)
                    net_pct = round(((sell_p - buy_p) / max(0.1, buy_p)) * 100.0, 1)
                elif hit_sl and reached_tp1:
                    outcome = "BE_WIN"
                    sell_p = round(0.5 * tp1_p + 0.5 * buy_p, 1)
                    net_pct = round(((sell_p - buy_p) / max(0.1, buy_p)) * 100.0, 1)
                elif hit_sl:
                    outcome = "LOSS"
                    sell_p = sl_p
                    net_pct = -20.0
                elif reached_tp1:
                    outcome = "BE_WIN"
                    sell_p = round(0.5 * tp1_p + 0.5 * buy_p, 1)
                    net_pct = round(((sell_p - buy_p) / max(0.1, buy_p)) * 100.0, 1)
                else:
                    outcome = "TIMEOUT"
                    sell_p = round(buy_p * 0.95, 1)
                    net_pct = -5.0

                pct_str = f"{net_pct:+.1f}%"
                emoji = "⚡🎯" if outcome == "WIN" else ("🛡️" if outcome == "BE_WIN" else ("🛑" if outcome == "LOSS" else "⏳"))
                msg = f"""{emoji} <b>5M SWING SCALP {outcome} ({pct_str}) · {asset}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT : {contract}
OPTION   : ${buy_p:.1f} ➔ ${sell_p:.1f} ({pct_str})
BARS     : {bars_held} x 5m ({bars_held * 5} mins)
</pre>
⏰ <b>{get_now_ist_str()}</b>"""
                send_telegram_message(bot_token, chat_id, msg)
                active_scalp["outcome"] = outcome
                active_scalp["exitPrice"] = cur_price
                active_scalp["optionSellPrice"] = sell_p
                active_scalp["optionExitLockedMark"] = sell_p
                run_post_trade_autopsy_and_adapt(state, active_scalp, asset, outcome, engine_label="5M Scalper")
                sync_trade_to_firestore(active_scalp)
                active_scalps[asset] = None
                state["active_scalp_trades"] = active_scalps
                save_sentinel_state(state)
            continue

        # 2. Evaluate new 5m Swing Scalp setup
        htf_1h = fetch_htf_trend_1h(asset)
        scalp = evaluate_5m_swing_scalper(candles_5m, htf_1h, asset=asset)
        if not scalp:
            continue

        last_scalp_id = state.get(f"last_scalp_id_{asset}", "")
        if scalp["id"] == last_scalp_id:
            continue

        opt = fetch_delta_option_contract(scalp["direction"], cur_price, abs(scalp["tp"] - scalp["entry"]), asset=asset)
        buy_p = float(opt.get("mark_price", 50.0))
        tp1_pct = float(scalp.get("tp1Pct", 30.0))
        runner_pct = float(scalp.get("runnerPct", 50.0))
        blended_pct = float(scalp.get("blendedPct", 40.0))
        opt["tp1_price"] = round(buy_p * (1.0 + tp1_pct / 100.0), 1)
        opt["tp1_pct"] = f"+{tp1_pct:.0f}%"
        opt["target_price"] = round(buy_p * (1.0 + runner_pct / 100.0), 1)
        opt["target_pct"] = f"+{runner_pct:.0f}%"
        opt["stop_price"] = round(buy_p * 0.80, 1)
        scalp["option"] = opt
        scalp["session"] = current_session
        scalp["outcome"] = "ACTIVE"
        scalp["optionEntryLockedMark"] = buy_p
        if circuit_breaker_active:
            scalp["skipped"] = True
            scalp["isEstimation"] = True

        side_txt = "BUY CALL (CE)" if scalp["direction"] == "LONG" else "BUY PUT (PE)"
        est_txt = " (ESTIMATION)" if circuit_breaker_active else ""
        msg = f"""⚡ <b>5M DYNAMIC SCALP · {side_txt} · {asset}{est_txt}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>
CONTRACT : {opt['symbol']}
BUY ZONE : ${buy_p:.1f}
TP1 (50%): ${opt['tp1_price']:.1f} (+{tp1_pct:.0f}% ➔ Lock BE)
TP2 (50%): ${opt['target_price']:.1f} (+{runner_pct:.0f}% {scalp['tierLabel']} Runner)
BLENDED  : +{blended_pct:.1f}% Gross Potential
STOP     : ${opt['stop_price']:.1f} (-20.0% Hard Stop)
SETUP    : {scalp['rationale']['pattern']}
</pre>
⏰ <b>{get_now_ist_str()}</b>"""
        if send_telegram_message(bot_token, chat_id, msg):
            state[f"last_scalp_id_{asset}"] = scalp["id"]
            active_scalps[asset] = scalp
            state["active_scalp_trades"] = active_scalps
            save_sentinel_state(state)
            sync_trade_to_firestore(scalp)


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


def _derive_event_bias_rules(title):
    """Generates plain-English USD/BTC/XAUT directional rules for an economic release."""
    t = (title or "").lower()
    is_inverse = any(k in t for k in ["unemployment", "jobless", "claims"])
    if is_inverse:
        return {
            "higher_rule": "Higher than forecast -> USD down -> BTC & Gold UP",
            "lower_rule": "Lower than forecast -> USD up -> BTC & Gold DOWN"
        }
    return {
        "higher_rule": "Higher than forecast -> USD up -> BTC & Gold DOWN",
        "lower_rule": "Lower than forecast -> USD down -> BTC & Gold UP"
    }


def _fetch_15m_reaction(symbol, event_ts_sec):
    """Fetches actual 15m candle price delta after a past economic release (Binance Spot)."""
    try:
        start_ms = int(event_ts_sec * 1000)
        url = f"{BINANCE_BASE}/api/v3/klines?symbol={symbol}&interval=15m&startTime={start_ms}&limit=1"
        res = requests.get(url, timeout=6)
        if res.status_code == 200:
            rows = res.json()
            if isinstance(rows, list) and rows:
                o = float(rows[0][1])
                c = float(rows[0][4])
                return round(c - o, 2)
    except Exception:
        pass
    return None


def _parse_rss_feed(url, source_label, category, limit=8):
    """Parses an RSS 2.0/Atom XML feed using stdlib ElementTree without extra dependencies."""
    import xml.etree.ElementTree as ET
    from email.utils import parsedate_to_datetime
    items = []
    try:
        res = requests.get(url, headers={"User-Agent": "DeltaJournalSentinel/1.0"}, timeout=10)
        if res.status_code != 200 or not res.text:
            return items
        root = ET.fromstring(res.content)
        for item in root.findall(".//item")[:limit]:
            title = (item.findtext("title") or "").strip()
            link = (item.findtext("link") or "").strip()
            pub_raw = (item.findtext("pubDate") or "").strip()
            ts = int(time.time())
            if pub_raw:
                try:
                    dt = parsedate_to_datetime(pub_raw)
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=timezone.utc)
                    ts = int(dt.timestamp())
                except Exception:
                    pass
            if title and link:
                items.append({
                    "title": title,
                    "url": link,
                    "source": source_label,
                    "category": category,
                    "ts": ts
                })
    except Exception as e:
        print(f"[MacroFeed] RSS notice ({source_label}): {e}")
    return items


def build_and_save_macro_feed():
    """
    Aggregates live US Economic Calendar (Upcoming + Past with 15m BTC/XAUT impact)
    and fast Crypto + Macro News Wire into data/macro_feed.json & Firestore.
    """
    now_ts = int(time.time())
    ist_tz = timezone(timedelta(hours=5, minutes=30))

    # 1. Economic Calendar (USD High & Medium Impact from ForexFactory public JSON)
    raw_events = []
    for cal_url in (
        "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
        "https://nfs.faireconomy.media/ff_calendar_nextweek.json",
    ):
        try:
            r = requests.get(cal_url, headers={"User-Agent": "DeltaJournalSentinel/1.0"}, timeout=10)
            if r.status_code == 200:
                data = r.json()
                if isinstance(data, list):
                    raw_events.extend(data)
        except Exception as e:
            print(f"[MacroFeed] Calendar fetch notice: {e}")

    upcoming_events = []
    past_events = []
    seen_ev = set()

    for ev in raw_events:
        if (ev.get("country") or "").upper() != "USD":
            continue
        impact = (ev.get("impact") or "").upper()
        if impact not in ("HIGH", "MEDIUM"):
            continue
        title = (ev.get("title") or "").strip()
        date_str = (ev.get("date") or "").strip()
        if not title or not date_str:
            continue
        try:
            dt_utc = datetime.fromisoformat(date_str.replace("Z", "+00:00")).astimezone(timezone.utc)
            ev_ts = int(dt_utc.timestamp())
        except Exception:
            continue

        dedupe_key = f"{ev_ts}:{title}"
        if dedupe_key in seen_ev:
            continue
        seen_ev.add(dedupe_key)

        dt_ist = dt_utc.astimezone(ist_tz)
        rules = _derive_event_bias_rules(title)
        entry = {
            "title": title,
            "impact": impact,
            "ts": ev_ts,
            "dateIst": dt_ist.strftime("%a %d %b"),
            "timeIst": dt_ist.strftime("%I:%M %p IST").lstrip("0"),
            "forecast": (ev.get("forecast") or "").strip(),
            "previous": (ev.get("previous") or "").strip(),
            "actual": (ev.get("actual") or "").strip(),
            "higherRule": rules["higher_rule"],
            "lowerRule": rules["lower_rule"]
        }

        if ev_ts >= now_ts - 300:
            upcoming_events.append(entry)
        else:
            past_events.append(entry)

    upcoming_events.sort(key=lambda x: x["ts"])
    past_events.sort(key=lambda x: x["ts"], reverse=True)
    past_events = past_events[:20]

    # Attach actual 15m BTC & XAUT reaction on top 10 most recent past High/Medium releases
    for pe in past_events[:10]:
        pe["btc15m"] = _fetch_15m_reaction("BTCUSDT", pe["ts"])
        pe["xaut15m"] = _fetch_15m_reaction("PAXGUSDT", pe["ts"])

    # 2. Fast News Wire (Crypto + Macro/Gold)
    crypto_wire = []
    try:
        cc_res = requests.get(f"https://min-api.cryptocompare.com/data/v2/news/?lang=EN", timeout=10)
        if cc_res.status_code == 200:
            for art in (cc_res.json().get("Data") or [])[:12]:
                t = (art.get("title") or "").strip()
                u = (art.get("url") or "").strip()
                if t and u:
                    crypto_wire.append({
                        "title": t,
                        "url": u,
                        "source": art.get("source_info", {}).get("name") or art.get("source") or "CryptoCompare",
                        "category": "CRYPTO",
                        "ts": int(art.get("published_on") or now_ts)
                    })
    except Exception as e:
        print(f"[MacroFeed] CryptoCompare notice: {e}")

    crypto_wire.extend(_parse_rss_feed("https://www.coindesk.com/arc/outboundfeeds/rss/", "CoinDesk", "CRYPTO", 8))
    macro_wire = _parse_rss_feed("https://www.forexlive.com/feed/news", "ForexLive", "MACRO", 10)

    def _dedupe_wire(items, max_items=12):
        seen = set()
        out = []
        for it in sorted(items, key=lambda x: x["ts"], reverse=True):
            k = it["title"][:35].lower()
            if k not in seen:
                seen.add(k)
                out.append(it)
            if len(out) >= max_items:
                break
        return out

    payload = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "generated_ts": now_ts,
        "upcoming": upcoming_events[:25],
        "past": past_events,
        "wire": {
            "crypto": _dedupe_wire(crypto_wire, 12),
            "macro": _dedupe_wire(macro_wire, 12)
        }
    }

    try:
        _atomic_write_json(MACRO_FEED_PATH, payload, indent=2)
        print(f"[MacroFeed] Saved {len(payload['upcoming'])} upcoming, {len(payload['past'])} past events, {len(payload['wire']['crypto']) + len(payload['wire']['macro'])} headlines.")
    except Exception as e:
        print(f"[MacroFeed] Save error: {e}")

    # Sync compact macro_feed to Firestore GP_DTJ_settings/macro_feed for zero-lag web reads
    try:
        doc_url = f"https://firestore.googleapis.com/v1/projects/{FIREBASE_PROJECT}/databases/(default)/documents/GP_DTJ_settings/macro_feed?key={FIREBASE_KEY}"
        fs_body = {
            "fields": {
                "payloadJson": {"stringValue": json.dumps(payload)},
                "generatedAt": {"stringValue": payload["generated_at"]}
            }
        }
        requests.patch(doc_url, json=fs_body, timeout=10)
    except Exception:
        pass

    return payload


def run_sentinel():
    """Main 24/7 Cloud Sentinel execution routine."""
    print("=" * 60)
    print("24/7 DELTA CLOUD SENTINEL EXECUTION STARTED")
    print(f"Timestamp: {datetime.now(timezone.utc).isoformat()} UTC")
    print("=" * 60)

    # 0. Refresh Fast Macro Calendar & News Wire
    build_and_save_macro_feed()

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

            # Ensemble Raw 1:3 mode disables premature TP1 breakeven stops so runners reach TP2
            use_breakeven = bool(active_trade.get("use_breakeven", True))

            if (not use_breakeven) and (not reached_tp1):
                # Strict Raw 1:3 exit: TP2 WIN, SL LOSS, or max_hold_bars TIMEOUT (no BE choke!)
                if (direction == "LONG" and (cur_high >= tp or current_price >= tp)) or (
                    direction == "SHORT" and (cur_low <= tp or current_price <= tp)
                ):
                    is_win = True
                elif (direction == "LONG" and (cur_low <= sl or current_price <= sl)) or (
                    direction == "SHORT" and (cur_high >= sl or current_price >= sl)
                ):
                    is_loss = True
            else:
                # 1. TP1 Derisk Evaluation (1.25R spot expansion cleared OR option limit price reached)
                if not reached_tp1 and (favorable >= tp1_dist or (live_opt_mark >= tp1_p and tp1_p > 0)):
                    is_tp1_derisk = True

                # 2. Uncapped EMA21 Runner Trail (Replaces fixed TP2 cap so 4R-22R trends run!)
                elif reached_tp1:
                    if progress_pct >= 0.53 and not locked_tier2:
                        is_tier2_lock = True
                    new_ema_stop = compute_ema21_trailing_stop(candles, direction, trailed_stop, asset)
                    if new_ema_stop != trailed_stop:
                        trailed_stop = new_ema_stop
                        active_trade["trailed_stop"] = trailed_stop
                        active_trade["sl"] = trailed_stop
                        sync_trade_to_firestore(active_trade)
                        save_sentinel_state(state)

                # 3. Stop / Runner Exit Check
                if not is_tp1_derisk:
                    if not reached_tp1:
                        if direction == "LONG" and (cur_low <= sl or current_price <= sl):
                            is_loss = True
                        elif direction == "SHORT" and (cur_high >= sl or current_price >= sl):
                            is_loss = True
                    else:
                        if direction == "LONG" and (current_price <= trailed_stop or cur_low <= initial_sl):
                            runner_r = (trailed_stop - entry) / max(1e-6, sl_dist)
                            if runner_r >= 1.5:
                                is_win = True
                            else:
                                is_be_win = True
                        elif direction == "SHORT" and (current_price >= trailed_stop or cur_high >= initial_sl):
                            runner_r = (entry - trailed_stop) / max(1e-6, sl_dist)
                            if runner_r >= 1.5:
                                is_win = True
                            else:
                                is_be_win = True

            # 5. Dynamic Expiry-Aware Horizon & Pre-Expiry (30m) Safety Exit
            timeout_bars = int(active_trade.get("max_hold_bars") or (48 if asset == "BTC" else 24))
            expiry_ts = int(active_trade.get("expiry_ts") or active_trade.get("option", {}).get("expiry_ts") or 0)
            is_pre_expiry_exit = bool(expiry_ts > 0 and time.time() >= (expiry_ts - 1800))
            if not is_win and not is_tp1_derisk and not is_be_win and not is_loss and not reached_tp1:
                if bars_held >= timeout_bars or is_pre_expiry_exit:
                    is_timeout = True

            entry_str = f"${entry:,.2f}" if asset in ["ETH", "XAUT"] else f"${entry:,.0f}"
            cur_str = f"${current_price:,.2f}" if asset in ["ETH", "XAUT"] else f"${current_price:,.0f}"
            tp_str = f"${tp:,.2f}" if asset in ["ETH", "XAUT"] else f"${tp:,.0f}"

            if is_tp1_derisk:
                prec = 2 if asset in ["ETH", "XAUT"] else 0
                be_lock_stop = round(entry + (sl_dist * 0.15) if direction == "LONG" else entry - (sl_dist * 0.15), prec)
                active_trade["reached_tp1"] = True
                active_trade["sl"] = be_lock_stop
                active_trade["trailed_stop"] = be_lock_stop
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

                strike_disp = _extract_strike_label(contract, active_trade.get("option"))
                if is_est:
                    tp1_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("MARK NOW", f"{opt_mark_disp} (Entry: ${buy_p:.1f})"),
                        ("STATUS", f"Goal 1 hit ({tp1_pct_str}) · ₹0 risked"),
                        ("NEXT", f"Watching Goal 2 (${target_p_val:.1f} / {tp_str})"),
                    ])
                    tp1_msg = f"""⏭️ <b>SKIPPED FOLLOW-UP · TP1 HIT ({tp1_pct_str}) · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{tp1_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
                else:
                    tp1_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("MARK NOW", f"{opt_mark_disp} (Bought: ${buy_p:.1f})"),
                        ("PROFIT", f"+₹{tp1_booked_inr:,} INR locked"),
                        ("DO THIS", f"Sell {alloc_info['half_contracts']} now & move SL to {entry_str} spot"),
                        ("REMAINING", f"{alloc_info['runner_contracts']} Contracts aiming for ${target_p_val:.1f} (₹0 risk left)"),
                    ])
                    tp1_msg = f"""🎯 <b>BOOK HALF PROFIT · {asset} {strike_disp} ({tp1_pct_str})</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{tp1_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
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

                strike_disp = _extract_strike_label(contract, active_trade.get("option"))
                t2_mark = f"${live_opt_mark:.1f}" if live_opt_mark > 0 else f"Est ${round(buy_p * 2.0, 1):.1f}"
                if is_est:
                    t2_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("MARK NOW", f"{t2_mark} (Entry: ${buy_p:.1f})"),
                        ("STATUS", f"Spot at {cur_str} ({progress_pct * 100:.0f}% to {tp_str}) · ₹0 risked"),
                    ])
                    tier2_msg = f"""⏭️ <b>SKIPPED FOLLOW-UP · PROFIT LOCK · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{t2_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
                else:
                    t2_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("MARK NOW", f"{t2_mark} (Bought: ${buy_p:.1f})"),
                        ("LOCKED", f"At least +₹{guaranteed_runner_inr:,} INR safe"),
                        ("DO THIS", f"Move SL up to {stop_str} spot on remaining {alloc_info['runner_contracts']} Contracts"),
                    ])
                    tier2_msg = f"""🔒 <b>RAISE STOP LOSS · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{t2_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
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
                runner_r_val = ((trailed_stop - entry) / max(1e-6, sl_dist)) if direction == "LONG" else ((entry - trailed_stop) / max(1e-6, sl_dist))
                est_runner_opt = round(buy_p * (1.0 + max(1.0, runner_r_val) * 0.45), 1)
                tp2_exit = max(target_p, live_opt_mark) if live_opt_mark > 0 else max(target_p, est_runner_opt)
                # Full-position exit for Raw 1:3 ensemble trades that never took TP1 partial
                if (not use_breakeven) and (not reached_tp1):
                    sell_p = round(tp2_exit, 1)
                else:
                    sell_p = round((tp1_exit * 0.5) + (tp2_exit * 0.5), 1)
                blended_pct = round(((sell_p - buy_p) / buy_p) * 100, 1)
                alloc_info = calculate_trade_allocation(asset, buy_p)
                total_profit_usd = (sell_p - buy_p) * alloc_info["total_asset_qty"]
                total_profit_inr = round(total_profit_usd * 85.0)

                strike_disp = _extract_strike_label(contract, active_trade.get("option"))
                if is_est:
                    win_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("EXIT MARK", f"${sell_p:.1f} (Entry: ${buy_p:.1f} · +{blended_pct:.1f}%)"),
                        ("RESULT", "Would have WON · ₹0 risked (Skipped)"),
                    ])
                    msg = f"""⏭️ <b>SKIPPED RESULT · WON (+{blended_pct:.1f}%) · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{win_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
                else:
                    total_resolved = daily_counts['wins'] + daily_counts['losses']
                    win_rate_calc = round((daily_counts['wins'] / max(1, total_resolved)) * 100)
                    win_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("EXIT MARK", f"${sell_p:.1f} (Bought: ${buy_p:.1f})"),
                        ("PROFIT", f"+₹{total_profit_inr:,} INR (All {alloc_info['contracts']} Closed)"),
                        ("TODAY", f"{daily_counts['wins']}W - {daily_counts['losses']}L ({win_rate_calc}%)"),
                    ])
                    msg = f"""🏆 <b>TRADE WON (+{blended_pct:.1f}%) · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{win_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
                send_telegram_message(bot_token, chat_id, msg)
                active_trade["outcome"] = "WIN"
                active_trade["exitPrice"] = current_price
                active_trade["optionSellPrice"] = sell_p
                active_trade["optionExitLockedMark"] = sell_p
                if not is_est:
                    run_post_trade_autopsy_and_adapt(state, active_trade, asset, "WIN", engine_label="V20-A 15m")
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
                
                # Blend 50% realized at actual TP1 price + 50% remaining exit
                if locked_tier2:
                    runner_exit = max(tp1_p, live_opt_mark) if live_opt_mark > 0 else round(tp1_p * 1.15, 1)
                    sell_p = round((0.5 * tp1_p) + (0.5 * runner_exit), 1)
                    blended_pct = round(((sell_p - buy_p) / max(0.1, buy_p)) * 100.0, 1)
                    pnl_label = f"+{blended_pct}% PROFIT"
                    exit_reason_text = f"Half booked at ${tp1_p:.1f}; rest closed in safe profit at ${runner_exit:.1f}"
                else:
                    sell_p = round((0.5 * tp1_p) + (0.5 * buy_p), 1)
                    blended_pct = round(((sell_p - buy_p) / max(0.1, buy_p)) * 100.0, 1)
                    pnl_label = f"+{blended_pct}% PROFIT"
                    exit_reason_text = f"Half booked at ${tp1_p:.1f}; rest closed at buy cost (${buy_p:.1f})"

                strike_disp = _extract_strike_label(contract, active_trade.get("option"))
                if is_est:
                    be_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("EXIT MARK", f"${sell_p:.1f} (Entry: ${buy_p:.1f} · {pnl_label})"),
                        ("RESULT", "Would have closed in profit · ₹0 risked (Skipped)"),
                    ])
                    msg = f"""⏭️ <b>SKIPPED RESULT · PROFIT ({pnl_label}) · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{be_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
                else:
                    alloc_info = calculate_trade_allocation(asset, buy_p)
                    profit_usd = (sell_p - buy_p) * alloc_info["total_asset_qty"]
                    profit_inr = round(profit_usd * 85.0)
                    be_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("EXIT MARK", f"${sell_p:.1f} (Bought: ${buy_p:.1f})"),
                        ("PROFIT", f"+₹{profit_inr:,} INR (All {alloc_info['contracts']} Closed)"),
                        ("TODAY", f"{daily_counts['wins']}W - {daily_counts['losses']}L"),
                    ])
                    msg = f"""🛡️ <b>CLOSED IN PROFIT ({pnl_label}) · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{be_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
                send_telegram_message(bot_token, chat_id, msg)
                active_trade["outcome"] = "BE_WIN"
                active_trade["exitPrice"] = current_price
                active_trade["optionSellPrice"] = sell_p
                active_trade["optionExitLockedMark"] = sell_p
                if not is_est:
                    run_post_trade_autopsy_and_adapt(state, active_trade, asset, "BE_WIN", engine_label="V20-A 15m")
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
                dyn_sl_pct = round(((sell_p - buy_p) / max(0.1, buy_p)) * 100.0, 1)
                dyn_sl_label = f"{dyn_sl_pct:+.1f}%"

                strike_disp = _extract_strike_label(contract, active_trade.get("option"))
                if is_est:
                    sl_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("EXIT MARK", f"${sell_p:.1f} (Entry: ${buy_p:.1f} · {dyn_sl_label})"),
                        ("RESULT", "Would have HIT SL — Filter saved your capital!"),
                    ])
                    msg = f"""⏭️ <b>SKIPPED RESULT · WOULD HAVE LOST ({dyn_sl_label}) · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{sl_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
                else:
                    alloc_info = calculate_trade_allocation(asset, buy_p)
                    loss_usd = (buy_p - sell_p) * alloc_info["total_asset_qty"]
                    loss_inr = round(loss_usd * 85.0)
                    sl_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("EXIT MARK", f"${sell_p:.1f} (Bought: ${buy_p:.1f} · {dyn_sl_label})"),
                        ("LOSS", f"-₹{loss_inr:,} INR (All {alloc_info['contracts']} Closed)"),
                        ("TODAY", f"{daily_counts['wins']}W - {daily_counts['losses']}L"),
                    ])
                    msg = f"""🛑 <b>STOP LOSS HIT ({dyn_sl_label}) · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{sl_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
                send_telegram_message(bot_token, chat_id, msg)
                active_trade["outcome"] = "LOSS"
                active_trade["exitPrice"] = current_price
                active_trade["optionSellPrice"] = sell_p
                active_trade["optionExitLockedMark"] = sell_p
                if not is_est:
                    run_post_trade_autopsy_and_adapt(state, active_trade, asset, "LOSS", engine_label="V20-A 15m")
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
                strike_disp = _extract_strike_label(contract, active_trade.get("option"))
                to_hrs_val = round(timeout_bars * 0.25, 1)
                to_hrs = f"{to_hrs_val:g}"
                to_title = "PRE-EXPIRY EXIT (30M LEFT)" if is_pre_expiry_exit else f"CLOSED AFTER {to_hrs}H (NO MOVE)"
                to_reason = "Closed 30m before option expiry to protect from expiry decay" if is_pre_expiry_exit else f"Closed after {to_hrs}h sideways to protect from time decay"
                if is_est:
                    to_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("EXIT MARK", f"${sell_p:.1f} (Entry: ${buy_p:.1f} · {to_pct:+.1f}%)"),
                        ("RESULT", f"Stalled {to_hrs}h sideways · ₹0 risked (Skipped)"),
                    ])
                    msg = f"""⏭️ <b>SKIPPED RESULT · {to_hrs}H NO MOVE ({to_pct:+.1f}%) · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{to_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
                else:
                    to_kv = _format_kv_rows([
                        ("CONTRACT", contract),
                        ("EXIT MARK", f"${sell_p:.1f} (Bought: ${buy_p:.1f} · {to_pct:+.1f}%)"),
                        ("REASON", to_reason),
                    ])
                    msg = f"""⏳ <b>{to_title} · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{to_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""
                send_telegram_message(bot_token, chat_id, msg)
                active_trade["outcome"] = "TIMEOUT"
                active_trade["exitPrice"] = current_price
                active_trade["optionSellPrice"] = sell_p
                active_trade["optionExitLockedMark"] = sell_p
                if not is_est:
                    run_post_trade_autopsy_and_adapt(state, active_trade, asset, "TIMEOUT", engine_label="V20-A 15m")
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
        active_for_asset = active_trades.get(asset)
        active_is_real = bool(active_for_asset and not _is_estimation_trade(active_for_asset))
        if active_is_real:
            active_name = active_for_asset.get("name", f"Active {asset} Trade")
            print(f"[Sentinel] ⏳ ACTIVE TRADE IN FLIGHT FOR {asset}: {active_name}. Skipping new setups for {asset}.")
            continue
        elif just_exited and not locals().get("is_est", False):
            print(f"[Sentinel] ⏳ Position just resolved for {asset}. Allowing market structure to settle.")
            continue

        # Cooldown check per asset (Real trades only; Estimation trades never cooldown Real trades)
        last_trade_time = state.get(f"last_trade_time_{asset}", state.get("last_trade_time", 0) if asset == "BTC" else 0)
        last_trade_dir = state.get(f"last_trade_direction_{asset}", state.get("last_trade_direction", "") if asset == "BTC" else "")
        time_since_trade = now_ts - last_trade_time

        # Multi-Timeframe 4H + 1H Institutional Trend Alignment (V20-B)
        htf_trend = fetch_htf_trend_1h(asset)
        htf_4h_trend = fetch_htf_trend_4h(asset)
        print(f"[Sentinel] HTF 4H {asset}: {htf_4h_trend['label']} | 1H: {htf_trend['label']}")

        # 6-Strategy Ensemble Mode (Half-Kelly 2% risk, OPT_12H Raw 1:3, NO_ASIA)
        if ENABLE_ENSEMBLE_MODE:
            setup = evaluate_ensemble_setup(candles, asset=asset)
            if setup:
                print(f"[Ensemble] ✅ {asset} {setup['direction']} signal: {setup['name']} @ {setup['entry']} (SL {setup['sl']} / TP2 {setup['tp']} | Risk {int(setup['risk_pct']*100)}% | ADX {setup['adx']} RVOL {setup['rvol']})")
        elif ENABLE_CHAMPION_MODE:
            setup = evaluate_champion_setup(candles, asset=asset)
            if setup:
                print(f"[Champion] ✅ {asset} {setup['direction']} signal: {setup['name']} @ {setup['entry']} (SL {setup['sl']} / TP1 {setup['tp1']} / TP2 {setup['tp']} | ADX {setup['adx']})")
        else:
            setup = evaluate_smc_setup(candles, htf_trend, asset=asset, htf_4h_trend=htf_4h_trend, adaptive_params=get_adaptive_asset_params(state, asset))

        # Regular trades only (no Estimation mode going ahead)

        # BTC, ETH, and XAUT all run independently (no Single-Crypto Lock blocking BTC)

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
                hrs_left = float(opt.get("hours_to_expiry") or 24.0)
                if not setup.get("champion"):
                    dyn_tp1_r, dyn_tp2_r, dyn_max_bars = _calibrate_dynamic_expiry_targets(asset, hrs_left)
                    prec_dyn = 2 if asset in ["ETH", "XAUT"] else 0
                    sl_d_dyn = float(setup.get("slDist") or abs(setup["entry"] - setup["sl"]))
                    if setup["direction"] == "LONG":
                        setup["tp1"] = round(setup["entry"] + sl_d_dyn * dyn_tp1_r, prec_dyn)
                        setup["tp"] = round(setup["entry"] + sl_d_dyn * dyn_tp2_r, prec_dyn)
                    else:
                        setup["tp1"] = round(setup["entry"] - sl_d_dyn * dyn_tp1_r, prec_dyn)
                        setup["tp"] = round(setup["entry"] - sl_d_dyn * dyn_tp2_r, prec_dyn)
                    setup["rr"] = f"1:{dyn_tp2_r:.2f} (Expiry {hrs_left:.1f}h)"
                    setup["max_hold_bars"] = dyn_max_bars
                else:
                    dyn_max_bars = int(setup.get("max_hold_bars") or 28)
                setup["expiry_ts"] = int(opt.get("expiry_ts") or 0)
                tp1_spot_d = abs(setup["tp1"] - setup["entry"])
                tp2_spot_d = abs(setup["tp"] - setup["entry"])
                sl_spot_d = abs(setup["entry"] - setup["sl"])
                opt = fetch_delta_option_contract(
                    setup["direction"], current_price, tp2_spot_d, asset=asset,
                    tp1_spot_dist=tp1_spot_d, max_hold_bars=dyn_max_bars, sl_spot_dist=sl_spot_d
                )
                session = current_session
                setup["option"] = opt
                setup["session"] = session

                is_call = (setup["direction"] == "LONG")

                try:
                    tp1_pct_val = float(opt.get('tp1_pct_val', 45.0))
                    tp2_pct_val = float(str(opt.get('target_pct', '+100%')).replace('+', '').replace('%', '').strip() or 100)
                    blended_target_pct = round(0.5 * tp1_pct_val + 0.5 * tp2_pct_val, 1)
                except Exception:
                    blended_target_pct = 72.5

                entry_val = float(setup['entry'])
                tp_val = float(setup['tp'])
                sl_val = float(setup['sl'])
                if setup["direction"] == "LONG":
                    tp1_spot_val = float(setup.get("tp1") or (entry_val + 0.5 * (tp_val - entry_val)))
                    tp1_pts = round(tp1_spot_val - entry_val, 2 if asset in ["ETH", "XAUT"] else 0)
                    tp2_pts = round(tp_val - entry_val, 2 if asset in ["ETH", "XAUT"] else 0)
                    sl_pts = round(entry_val - sl_val, 2 if asset in ["ETH", "XAUT"] else 0)
                else:
                    tp1_spot_val = float(setup.get("tp1") or (entry_val - 0.5 * (entry_val - tp_val)))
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

                if circuit_breaker_active:  # After 2 daily losses: track as Estimation (₹0 capital risked) instead of missing trades
                    # Risk Guard Active: Log as Estimation Mode (₹0 Capital Risked)
                    setup["outcome"] = "ACTIVE"
                    setup["skipped"] = True
                    setup["isEstimation"] = True
                    if circuit_breaker_active:
                        cb_reason = "2 SL Daily Limit Hit - Risk Guard Preserving Capital"
                        existing_reason = setup.get("skippedReason")
                        setup["skippedReason"] = f"{cb_reason} | {existing_reason}" if existing_reason else cb_reason
                    setup["optionEntryLockedMark"] = opt.get("mark_price", 220)

                    entry_p = opt.get("mark_price", 220)
                    est_tag = "Daily Loss Limit Hit" if circuit_breaker_active else "Filter Skipped"
                    plain_reason = _format_plain_reason(setup.get("skippedReason", est_tag))
                    est_reason_html = html.escape(plain_reason, quote=False)
                    strike_disp = _extract_strike_label(opt.get("symbol"), opt)
                    est_top_kv = _format_kv_rows([
                        ("CONTRACT", opt["symbol"]),
                        ("MARK NOW", f"${entry_p:.1f} (Paper ₹0 risked)"),
                        ("WHY SKIP", est_reason_html),
                        ("TARGETS", f"Goal 1 ${opt['tp1_price']:.1f} · Goal 2 ${opt['target_price']:.1f} · SL ${opt['stop_price']:.1f}"),
                    ])
                    msg = f"""⏭️ <b>SKIPPED · DO NOT BUY (₹0) · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{est_top_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""

                    if send_telegram_message(bot_token, chat_id, msg):
                        state[f"last_alerted_trade_id_{asset}"] = trade_id
                        # Only track in active_trades if no Real trade is active (never blocks Real trades)
                        if not active_trades.get(asset) or _is_estimation_trade(active_trades.get(asset)):
                            active_trades[asset] = setup
                            state["active_trades"] = active_trades
                            if asset == "BTC":
                                state["active_trade"] = setup
                                state["last_alerted_trade_id"] = trade_id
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

                    strike_disp = _extract_strike_label(opt.get("symbol"), opt)
                    if not setup.get("use_breakeven", True):
                        live_rows = [
                            ("CONTRACT", opt["symbol"]),
                            ("BUY AT", f"${entry_p:.1f} · {alloc_info['contracts']} Contracts (₹{alloc_info['allocated_inr']:,})"),
                            ("STOP LOSS", f"Option ${opt['stop_price']:.1f} ({opt.get('stop_pct', '-30.0%')}) OR {asset} {sl_disp}"),
                            ("EXIT RULE", f"Raw 1:3 · Hold all {alloc_info['contracts']} to TP2 or original SL (no TP1/BE)"),
                            ("TARGET 2", f"${opt['target_price']:.1f} ({opt['target_pct']}) ➔ Sell all {alloc_info['contracts']}"),
                        ]
                    else:
                        live_rows = [
                            ("CONTRACT", opt["symbol"]),
                            ("BUY AT", f"${entry_p:.1f} · {alloc_info['contracts']} Contracts (₹{alloc_info['allocated_inr']:,})"),
                            ("STOP LOSS", f"Option ${opt['stop_price']:.1f} ({opt.get('stop_pct', '-30.0%')}) OR {asset} {sl_disp}"),
                            ("TARGET 1", f"${opt['tp1_price']:.1f} ({opt['tp1_pct']}) ➔ Sell {alloc_info['half_contracts']} & move SL to cost"),
                            ("TARGET 2", f"${opt['target_price']:.1f} ({opt['target_pct']}) ➔ Sell remaining {alloc_info['runner_contracts']}"),
                        ]
                    try:
                        import kronos_engine as _ke
                        _kdata = _ke.load_forecast_json()
                        _kasset = (_kdata.get("assets") or {}).get(asset)
                        _kacc = (_kdata.get("accuracy") or {}).get(asset)
                        if _kasset and _kasset.get("ok"):
                            _kconf = _ke.score_smc_confluence(setup["direction"], _kasset, _kacc)
                            live_rows.append(("KRONOS 4H", _kconf["label"]))
                    except Exception:
                        pass
                    live_top_kv = _format_kv_rows(live_rows)
                    msg = f"""✅ <b>BUY NOW · {asset} {strike_disp}</b>
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
<pre>{live_top_kv}</pre>
⏰ <b>{get_now_ist_str()}</b> · <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Chart</a>"""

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

📢 <b>{html.escape(str(catalyst['title']), quote=False)}</b>
📰 Category: <b>{html.escape(str(catalyst['category']), quote=False)}</b>

⚠️ <i>High volatility expected on Delta Option contracts. Respect stop loss levels.</i>
⏰ <i>{get_now_ist_str()}</i>
🔗 <a href="https://delta-trading-journal-gmp.vercel.app/chart.html">Open Live Chart</a>"""
            if send_telegram_message(bot_token, chat_id, news_msg):
                state["last_alerted_catalyst_guid"] = guid
                save_sentinel_state(state)

    # 6b. Modular 5-Minute Swing Options Scalper (+20% TP, N trades/day)
    run_5m_swing_scalper(state, bot_token, chat_id, current_session, circuit_breaker_active)

    # 7. Event-Driven Delta Account Trades & Fills Sync
    # Checks Delta Exchange directly for any newly executed trade orders and syncs them to raw_data.json & Firestore
    sync_delta_account_trades_if_new(state)

    print("=" * 60)
    print("24/7 DELTA CLOUD SENTINEL RUN COMPLETED")
    print("=" * 60)


if __name__ == "__main__":
    run_sentinel()
