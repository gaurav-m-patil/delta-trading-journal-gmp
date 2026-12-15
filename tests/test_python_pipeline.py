import json
import os
import sys
import tempfile
import types
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "scripts"))

try:
    import requests  # noqa: F401
except ModuleNotFoundError:
    mock_requests = types.ModuleType("requests")
    mock_adapters = types.ModuleType("requests.adapters")
    mock_urllib3_retry = types.ModuleType("urllib3.util.retry")

    class _DummySession:
        def mount(self, *args, **kwargs):
            pass

    class _DummyAdapter:
        def __init__(self, *args, **kwargs):
            pass

    class _DummyRetry:
        def __init__(self, *args, **kwargs):
            pass

    mock_requests.Session = _DummySession
    mock_adapters.HTTPAdapter = _DummyAdapter
    mock_urllib3_retry.Retry = _DummyRetry
    sys.modules["requests"] = mock_requests
    sys.modules["requests.adapters"] = mock_adapters
    sys.modules["urllib3"] = types.ModuleType("urllib3")
    sys.modules["urllib3.util"] = types.ModuleType("urllib3.util")
    sys.modules["urllib3.util.retry"] = mock_urllib3_retry

import fetch_delta
import cloud_sentinel


class TestPipelineHardening(unittest.TestCase):
    def test_fetch_delta_get_ts_us_handles_invalid_values(self):
        self.assertGreater(fetch_delta.get_ts_us({"created_at": "invalid"}), 0)
        self.assertEqual(
            fetch_delta.get_ts_us({"created_at": "2026-12-01T00:00:00Z"}),
            1796083200000000,
        )

    def test_atomic_write_json_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "sample.json")
            payload = {"ok": True, "items": [1, 2, 3]}
            fetch_delta.atomic_write_json(target, payload)
            with open(target, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            self.assertEqual(loaded, payload)

    def test_cloud_sentinel_atomic_write_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "state.json")
            payload = {"active_trades": [], "count": 42}
            cloud_sentinel._atomic_write_json(target, payload)
            with open(target, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            self.assertEqual(loaded, payload)

    def test_cloud_sentinel_corrupt_raw_data_does_not_wipe_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            corrupt_path = os.path.join(tmp, "raw_data.json")
            with open(corrupt_path, "w", encoding="utf-8") as f:
                f.write("{CORRUPT_JSON")
            orig_path = cloud_sentinel.RAW_DATA_PATH
            orig_key = os.environ.get("DELTA_API_KEY")
            orig_sec = os.environ.get("DELTA_API_SECRET")
            try:
                cloud_sentinel.RAW_DATA_PATH = corrupt_path
                os.environ["DELTA_API_KEY"] = "test_key"
                os.environ["DELTA_API_SECRET"] = "test_secret"
                cloud_sentinel.sync_delta_account_trades_if_new({})
                with open(corrupt_path, "r", encoding="utf-8") as f:
                    self.assertEqual(f.read(), "{CORRUPT_JSON")
            finally:
                cloud_sentinel.RAW_DATA_PATH = orig_path
                if orig_key is None:
                    os.environ.pop("DELTA_API_KEY", None)
                else:
                    os.environ["DELTA_API_KEY"] = orig_key
                if orig_sec is None:
                    os.environ.pop("DELTA_API_SECRET", None)
                else:
                    os.environ["DELTA_API_SECRET"] = orig_sec


    def test_cloud_sentinel_bias_rules(self):
        cpi_rule = cloud_sentinel._derive_event_bias_rules("Core CPI m/m")
        self.assertIn("USD up", cpi_rule["higher_rule"])
        unemp_rule = cloud_sentinel._derive_event_bias_rules("Unemployment Rate")
        self.assertIn("USD down", unemp_rule["higher_rule"])

    def test_post_trade_autopsy_adapts_on_loss_and_win_within_bounds(self):
        with tempfile.TemporaryDirectory() as tmp:
            orig_ae_path = cloud_sentinel.ADAPTIVE_ENGINE_PATH
            cloud_sentinel.ADAPTIVE_ENGINE_PATH = os.path.join(tmp, "adaptive_engine.json")
            try:
                state = {}
                loss_trade = {"id": "t_loss", "adx": 22.5, "rvol": 1.4, "mc_win_odds": 35.0, "session": "London"}
                entry_loss = cloud_sentinel.run_post_trade_autopsy_and_adapt(state, loss_trade, "BTC", "LOSS")
                self.assertEqual(entry_loss["root_cause"], "CHOP_LOW_ADX")
                self.assertEqual(state["adaptive_engine"]["params"]["BTC"]["adx_min"], 18.75)

                win_trade = {"id": "t_win_1", "adx": 29.0, "rvol": 1.6, "mc_win_odds": 42.0, "session": "New York"}
                cloud_sentinel.run_post_trade_autopsy_and_adapt(state, win_trade, "BTC", "WIN")
                entry_win2 = cloud_sentinel.run_post_trade_autopsy_and_adapt(state, win_trade, "BTC", "WIN")
                self.assertEqual(entry_win2["root_cause"], "CLEAN_TREND_CAPTURE")
                self.assertEqual(state["adaptive_engine"]["params"]["BTC"]["adx_min"], 18.5)
                self.assertEqual(state["adaptive_engine"]["stats"]["total_reviewed"], 3)

                legacy_state = {"adaptive_engine": {"params": {"BTC": {"adx_min": 26.75}}}}
                migrated = cloud_sentinel.ensure_adaptive_engine_state(legacy_state)
                self.assertEqual(migrated["adx_band_version"], 3)
                self.assertEqual(migrated["params"]["BTC"]["adx_min"], 18.0)
            finally:
                cloud_sentinel.ADAPTIVE_ENGINE_PATH = orig_ae_path

    def test_5m_dynamic_runner_scales_with_adx_and_rvol(self):
        normal = cloud_sentinel.compute_5m_dynamic_runner(22.0, 1.0)
        self.assertEqual(normal["tp1_pct"], 30.0)
        self.assertEqual(normal["runner_pct"], 50.0)
        strong = cloud_sentinel.compute_5m_dynamic_runner(27.0, 1.1)
        self.assertEqual(strong["runner_pct"], 65.0)
        explosive = cloud_sentinel.compute_5m_dynamic_runner(35.0, 1.5)
        self.assertEqual(explosive["runner_pct"], 80.0)

    def test_ema21_trailing_stop_advances_only_in_trade_direction(self):
        self.assertFalse(cloud_sentinel.ENABLE_5M_SCALPER)
        self.assertEqual(cloud_sentinel.SL_BREATHING_MULT, 1.35)
        down_candles = [{"close": 50000 - i * 100} for i in range(30)]
        trailed_short = cloud_sentinel.compute_ema21_trailing_stop(down_candles, "SHORT", 49800.0, "BTC")
        self.assertLess(trailed_short, 49800.0)
        up_candles = [{"close": 45000 + i * 100} for i in range(30)]
        trailed_long = cloud_sentinel.compute_ema21_trailing_stop(up_candles, "LONG", 45200.0, "BTC")
        self.assertGreater(trailed_long, 45200.0)

    def test_v21_filters_and_clean_session_setup_classification(self):
        self.assertEqual(cloud_sentinel.ADX_EXHAUSTION_CAP, 45.0)
        self.assertEqual(cloud_sentinel.VWAP_Z_EXTREME_CAP, 2.2)
        with tempfile.TemporaryDirectory() as tmp:
            orig_ae_path = cloud_sentinel.ADAPTIVE_ENGINE_PATH
            cloud_sentinel.ADAPTIVE_ENGINE_PATH = os.path.join(tmp, "adaptive_engine.json")
            try:
                state = {}
                trade = {
                    "id": "cloud_eth_v20a_pb_short_1796470200",
                    "adx": 24.0,
                    "rvol": 1.3,
                    "mc_win_odds": 35.0,
                    "session": {"name": "London Session (13:30 - 19:00 IST)", "code": "LONDON"}
                }
                entry = cloud_sentinel.run_post_trade_autopsy_and_adapt(
                    state, trade, "ETH", "BE_WIN", engine_label="V20-A 15m"
                )
                self.assertEqual(entry["setup"], "EMA21_PB")
                self.assertEqual(entry["session"], "London Session (13:30 - 19:00 IST)")
                self.assertNotIn("{", entry["lesson"])
            finally:
                cloud_sentinel.ADAPTIVE_ENGINE_PATH = orig_ae_path

    def test_v22_fvg_mitigation_long_short_and_htf_rejection(self):
        atr14 = 100.0
        # Build 15 candles: index 10..12 form FVG (k=12 -> c0=10, c2=12), last=14
        base = [{"open": 1000.0, "high": 1010.0, "low": 990.0, "close": 1005.0} for _ in range(15)]
        # Bullish FVG: c0 high=1010, c2 low=1080 (gap = 70 >= 0.5 * 100)
        base[10] = {"open": 995.0, "high": 1010.0, "low": 990.0, "close": 1008.0}
        base[11] = {"open": 1008.0, "high": 1085.0, "low": 1005.0, "close": 1082.0}
        base[12] = {"open": 1082.0, "high": 1110.0, "low": 1080.0, "close": 1105.0}
        base[13] = {"open": 1105.0, "high": 1112.0, "low": 1085.0, "close": 1090.0}
        base[14] = {"open": 1050.0, "high": 1095.0, "low": 1045.0, "close": 1092.0}

        res_long = cloud_sentinel.detect_fvg_mitigation_setup(base, "BULLISH", "BULLISH", atr14, 52.0, "BTC")
        self.assertIsNotNone(res_long)
        self.assertEqual(res_long["direction"], "LONG")
        self.assertEqual(res_long["setup_type"], "FVG_MIT")
        self.assertEqual(res_long["sweep_sl_anchor"], 1010.0)

        # Misaligned HTF must reject
        self.assertIsNone(cloud_sentinel.detect_fvg_mitigation_setup(base, "BULLISH", "BEARISH", atr14, 52.0, "BTC"))

        # Bearish FVG: c0 low=1090, c2 high=1020 (gap = 70 >= 0.5 * 100)
        bear = [{"open": 1100.0, "high": 1110.0, "low": 1090.0, "close": 1095.0} for _ in range(15)]
        bear[10] = {"open": 1105.0, "high": 1110.0, "low": 1090.0, "close": 1092.0}
        bear[11] = {"open": 1092.0, "high": 1095.0, "low": 1015.0, "close": 1018.0}
        bear[12] = {"open": 1018.0, "high": 1020.0, "low": 990.0, "close": 995.0}
        bear[13] = {"open": 995.0, "high": 1015.0, "low": 988.0, "close": 1010.0}
        bear[14] = {"open": 1040.0, "high": 1045.0, "low": 1002.0, "close": 1005.0}

        res_short = cloud_sentinel.detect_fvg_mitigation_setup(bear, "BEARISH", "BEARISH", atr14, 48.0, "BTC")
        self.assertIsNotNone(res_short)
        self.assertEqual(res_short["direction"], "SHORT")
        self.assertEqual(res_short["setup_type"], "FVG_MIT")
        self.assertEqual(res_short["sweep_sl_anchor"], 1090.0)

    def test_v22_displacement_ob_long_short_and_weak_disp_rejection(self):
        atr14 = 100.0
        # Build 19 candles: k=12 -> ob=12, d1=13, d2=14; last=18
        bull = [{"open": 1000.0, "high": 1015.0, "low": 995.0, "close": 1005.0} for _ in range(19)]
        bull[12] = {"open": 1020.0, "high": 1025.0, "low": 990.0, "close": 1000.0}  # bearish OB (top=1020, bot=990)
        bull[13] = {"open": 1000.0, "high": 1090.0, "low": 998.0, "close": 1085.0}
        bull[14] = {"open": 1085.0, "high": 1165.0, "low": 1080.0, "close": 1160.0}  # disp = 160 >= 1.4 * 100
        bull[18] = {"open": 1005.0, "high": 1040.0, "low": 1002.0, "close": 1035.0}  # retests <= 1020, closes >= 990

        res_long = cloud_sentinel.detect_displacement_ob_setup(bull, "BULLISH", "BULLISH", atr14, 50.0, "BTC")
        self.assertIsNotNone(res_long)
        self.assertEqual(res_long["direction"], "LONG")
        self.assertEqual(res_long["setup_type"], "DISP_OB")
        self.assertEqual(res_long["sweep_sl_anchor"], 990.0)

        # Insufficient displacement (< 1.4x ATR) must reject
        weak = [dict(c) for c in bull]
        weak[14] = {"open": 1085.0, "high": 1125.0, "low": 1080.0, "close": 1120.0}  # disp = 120 < 140
        self.assertIsNone(cloud_sentinel.detect_displacement_ob_setup(weak, "BULLISH", "BULLISH", atr14, 50.0, "BTC"))

        # Bearish Displacement OB
        bear = [{"open": 1100.0, "high": 1110.0, "low": 1090.0, "close": 1095.0} for _ in range(19)]
        bear[12] = {"open": 1080.0, "high": 1110.0, "low": 1075.0, "close": 1100.0}  # bullish OB (top=1110, bot=1080)
        bear[13] = {"open": 1100.0, "high": 1102.0, "low": 1010.0, "close": 1015.0}
        bear[14] = {"open": 1015.0, "high": 1020.0, "low": 945.0, "close": 950.0}    # disp = 150 >= 140
        bear[18] = {"open": 1095.0, "high": 1098.0, "low": 1060.0, "close": 1065.0}  # retests >= 1080, closes <= 1110

        res_short = cloud_sentinel.detect_displacement_ob_setup(bear, "BEARISH", "BEARISH", atr14, 48.0, "BTC")
        self.assertIsNotNone(res_short)
        self.assertEqual(res_short["direction"], "SHORT")
        self.assertEqual(res_short["setup_type"], "DISP_OB")
        self.assertEqual(res_short["sweep_sl_anchor"], 1110.0)

    def test_v22_autopsy_setup_key_classification(self):
        with tempfile.TemporaryDirectory() as tmp:
            orig_ae_path = cloud_sentinel.ADAPTIVE_ENGINE_PATH
            cloud_sentinel.ADAPTIVE_ENGINE_PATH = os.path.join(tmp, "adaptive_engine.json")
            try:
                state = {}
                fvg_trade = {
                    "id": "cloud_btc_v22_fvg_long_1796500000",
                    "adx": 25.0,
                    "rvol": 1.2,
                    "mc_win_odds": 62.0,
                    "session": {"name": "NY Session", "code": "NY"}
                }
                e1 = cloud_sentinel.run_post_trade_autopsy_and_adapt(
                    state, fvg_trade, "BTC", "WIN", engine_label="V22 FVG_OB"
                )
                self.assertEqual(e1["setup"], "FVG_MIT")

                ob_trade = {
                    "id": "cloud_eth_v22_dispob_short_1796500900",
                    "adx": 26.0,
                    "rvol": 1.4,
                    "mc_win_odds": 60.0,
                    "session": {"name": "London Session", "code": "LONDON"}
                }
                e2 = cloud_sentinel.run_post_trade_autopsy_and_adapt(
                    state, ob_trade, "ETH", "BE_WIN", engine_label="V22 FVG_OB"
                )
                self.assertEqual(e2["setup"], "DISP_OB")

                sweep_trade = {
                    "id": "cloud_xaut_v23_liqsweep_long_1796501800",
                    "adx": 27.0,
                    "rvol": 1.3,
                    "mc_win_odds": 58.0,
                    "session": {"name": "NY Session", "code": "NY"}
                }
                e3 = cloud_sentinel.run_post_trade_autopsy_and_adapt(
                    state, sweep_trade, "XAUT", "WIN", engine_label="V23 FVG_OB+Sweep"
                )
                self.assertEqual(e3["setup"], "LIQ_SWEEP")
            finally:
                cloud_sentinel.ADAPTIVE_ENGINE_PATH = orig_ae_path

    def test_v23_liquidity_sweep_long_short_and_rejection(self):
        bull = [{"open": 1005.0, "high": 1015.0, "low": 995.0, "close": 1008.0} for _ in range(15)]
        # Sweep below 995 (low=985) and reclaim above 995 bullishly (close=1004 > open=992)
        bull[-1] = {"open": 992.0, "high": 1008.0, "low": 985.0, "close": 1004.0}
        res_long = cloud_sentinel.detect_liquidity_sweep_setup(bull, "BULLISH", "BULLISH", 52.0, "BTC")
        self.assertIsNotNone(res_long)
        self.assertEqual(res_long["direction"], "LONG")
        self.assertEqual(res_long["setup_type"], "LIQ_SWEEP")
        self.assertEqual(res_long["sweep_sl_anchor"], 985.0)
        self.assertIsNone(cloud_sentinel.detect_liquidity_sweep_setup(bull, "BULLISH", "BEARISH", 52.0, "BTC"))

        bear = [{"open": 1005.0, "high": 1015.0, "low": 995.0, "close": 1000.0} for _ in range(15)]
        # Sweep above 1015 (high=1025) and reclaim below 1015 bearishly (close=1006 < open=1018)
        bear[-1] = {"open": 1018.0, "high": 1025.0, "low": 1002.0, "close": 1006.0}
        res_short = cloud_sentinel.detect_liquidity_sweep_setup(bear, "BEARISH", "BEARISH", 48.0, "ETH")
        self.assertIsNotNone(res_short)
        self.assertEqual(res_short["direction"], "SHORT")
        self.assertEqual(res_short["setup_type"], "LIQ_SWEEP")
        self.assertEqual(res_short["sweep_sl_anchor"], 1025.0)

    def test_option_strike_never_picks_far_otm(self):
        from datetime import datetime, timezone, timedelta
        from unittest.mock import patch

        exp_dt = datetime.now(timezone.utc) + timedelta(hours=12)
        exp_str = exp_dt.strftime("%d%m%y")
        mock_tickers = [
            # Exact ATM Call (46800, delta 0.52)
            {"symbol": f"C-BTC-46800-{exp_str}", "mark_price": 420.0, "greeks": {"delta": 0.52, "theta": 120.0}, "quotes": {"best_bid": 418.0, "best_ask": 422.0}},
            # 1st OTM Call (47000, delta 0.44)
            {"symbol": f"C-BTC-47000-{exp_str}", "mark_price": 310.0, "greeks": {"delta": 0.44, "theta": 110.0}, "quotes": {"best_bid": 308.0, "best_ask": 312.0}},
            # Far OTM Call (47800, delta 0.38 — must NEVER be picked!)
            {"symbol": f"C-BTC-47800-{exp_str}", "mark_price": 120.0, "greeks": {"delta": 0.38, "theta": 80.0}, "quotes": {"best_bid": 118.0, "best_ask": 122.0}},
        ]

        class _MockResp:
            status_code = 200
            def json(self):
                return {"result": mock_tickers}

        with patch.object(cloud_sentinel.requests, "get", return_value=_MockResp()):
            opt = cloud_sentinel.fetch_delta_option_contract("LONG", 46855.0, spot_dist=500.0, asset="BTC")
        self.assertIn(opt["strike"], (46800.0, 47000.0))
        self.assertNotEqual(opt["strike"], 47800.0)

    def test_v24_sr_bounce_trendline_and_anti_headwind(self):
        atr14 = 100.0
        struct = {
            "sup": [{"price": 1000.0, "touches": 3.0}],
            "res": [{"price": 1200.0, "touches": 2.0}],
            "up_tl_now": 1050.0,
            "down_tl_now": 1150.0,
        }
        # Major S/R Bounce LONG
        c_sr = [{"open": 1010.0, "high": 1030.0, "low": 996.0, "close": 1022.0}]
        sr_res = cloud_sentinel.detect_sr_bounce_setup(c_sr, struct, "BULLISH", "BULLISH", atr14, 52.0, "BTC")
        self.assertIsNotNone(sr_res)
        self.assertEqual(sr_res["setup_type"], "SR_BOUNCE")
        self.assertEqual(sr_res["direction"], "LONG")

        # Trendline Bounce SHORT
        c_tl = [{"open": 1142.0, "high": 1154.0, "low": 1128.0, "close": 1130.0}]
        tl_res = cloud_sentinel.detect_trendline_bounce_setup(c_tl, struct, "BEARISH", "BEARISH", atr14, 48.0, "ETH")
        self.assertIsNotNone(tl_res)
        self.assertEqual(tl_res["setup_type"], "TL_BOUNCE")
        self.assertEqual(tl_res["direction"], "SHORT")

        # Anti-headwind block: LONG within 0.45*ATR of 1200 resistance must block
        self.assertTrue(cloud_sentinel.has_opposing_sr_headwind("LONG", 1175.0, struct, atr14))
        self.assertFalse(cloud_sentinel.has_opposing_sr_headwind("LONG", 1100.0, struct, atr14))
        self.assertTrue(cloud_sentinel.has_opposing_sr_headwind("SHORT", 1020.0, struct, atr14))

    def test_v24_python_js_1_to_1_parity(self):
        import json, math, shutil, subprocess
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node not available")
        candles = []
        for i in range(121):
            base = 46000.0 + i * 8.0 + math.sin(i * 0.4) * 120.0
            candles.append({
                "time": 1700000000 + i * 900,
                "open": base - 15.0,
                "high": base + 45.0,
                "low": base - 45.0,
                "close": base + 15.0,
                "volume": 100.0,
            })
        closed = candles[:-1]
        atr14 = sum(
            max(
                closed[k]["high"] - closed[k]["low"],
                abs(closed[k]["high"] - closed[k - 1]["close"]),
                abs(closed[k]["low"] - closed[k - 1]["close"]),
            )
            for k in range(len(closed) - 14, len(closed))
        ) / 14.0
        py_res = cloud_sentinel.compute_sr_and_trendlines(closed, atr14)

        js_runner = (
            "const fs = require('fs'), vm = require('vm');"
            "const ctx = { console, window: {}, DeltaMacroSentinel: { getLatestCatalyst: () => null }, __c: JSON.parse(fs.readFileSync(0, 'utf8')) };"
            "vm.createContext(ctx);"
            "const code = fs.readFileSync('js/smc-strategy.js', 'utf8') + '; window.__r = (typeof DeltaSMCStrategy !== \"undefined\" ? DeltaSMCStrategy : window.DeltaSMCStrategy).computeChartStructure(__c);';"
            "vm.runInContext(code, ctx);"
            "process.stdout.write(JSON.stringify(ctx.window.__r));"
        )
        js_out = subprocess.check_output([node_bin, "-e", js_runner], input=json.dumps(candles), text=True)
        js_res = json.loads(js_out)

        py_r = sorted(round(c["price"], 4) for c in py_res["res"])
        js_r = sorted(round(c["price"], 4) for c in js_res["srLevels"] if c["type"] == "R")
        py_s = sorted(round(c["price"], 4) for c in py_res["sup"])
        js_s = sorted(round(c["price"], 4) for c in js_res["srLevels"] if c["type"] == "S")
        js_up = next((t["p2"] for t in js_res["trendlines"] if t["type"] == "UP"), None)
        js_dn = next((t["p2"] for t in js_res["trendlines"] if t["type"] == "DOWN"), None)

        self.assertEqual(py_r, js_r)
        self.assertEqual(py_s, js_s)
        if py_res["up_tl_now"] is not None or js_up is not None:
            self.assertAlmostEqual(py_res["up_tl_now"], js_up, places=6)
        if py_res["down_tl_now"] is not None or js_dn is not None:
            self.assertAlmostEqual(py_res["down_tl_now"], js_dn, places=6)

    def test_v24_filtered_setup_tags_as_estimation_zero_capital(self):
        # 2026-12-07 20:00 UTC == 2026-12-08 01:30 IST (inside 00:00-05:30 IST window)
        base_ts = 1796673600
        candles = []
        for i in range(70):
            t = base_ts - (69 - i) * 900
            if i < 50:
                o, c, h, l = (48600.0, 48620.0, 48630.0, 48580.0) if i % 2 == 0 else (48620.0, 48595.0, 48630.0, 48585.0)
            else:
                o, c, h, l = (48520.0, 48490.0, 48530.0, 48475.0) if i % 2 == 0 else (48490.0, 48510.0, 48525.0, 48475.0)
            candles.append({"time": t, "open": o, "high": h, "low": l, "close": c, "volume": 1200.0})

        # Create a bullish FVG at k=66 (c0=64 high=48470, c2=66 low=48530) mitigated at k=68 while RSI stays ~53
        candles[62] = {"time": candles[62]["time"], "open": 48520.0, "high": 48530.0, "low": 48450.0, "close": 48460.0, "volume": 1200.0}
        candles[63] = {"time": candles[63]["time"], "open": 48460.0, "high": 48480.0, "low": 48440.0, "close": 48455.0, "volume": 1200.0}
        candles[64] = {"time": candles[64]["time"], "open": 48455.0, "high": 48470.0, "low": 48445.0, "close": 48465.0, "volume": 1200.0}
        candles[65] = {"time": candles[65]["time"], "open": 48465.0, "high": 48535.0, "low": 48460.0, "close": 48530.0, "volume": 1500.0}
        candles[66] = {"time": candles[66]["time"], "open": 48530.0, "high": 48560.0, "low": 48530.0, "close": 48550.0, "volume": 1200.0}
        candles[67] = {"time": candles[67]["time"], "open": 48550.0, "high": 48565.0, "low": 48535.0, "close": 48540.0, "volume": 1100.0}
        candles[68] = {"time": candles[68]["time"], "open": 48495.0, "high": 48545.0, "low": 48490.0, "close": 48540.0, "volume": 1300.0}
        candles[69] = {"time": candles[69]["time"], "open": 48540.0, "high": 48555.0, "low": 48530.0, "close": 48545.0, "volume": 500.0}

        htf_bull = {"trend": "BULLISH", "ema21": 46500.0, "ema50": 46000.0, "price": 48700.0, "rsi": 58.0}
        htf_neut = {"trend": "NEUTRAL", "ema21": 46500.0, "ema50": 46000.0, "price": 48700.0, "rsi": 50.0}
        # BTC skips 00:00-05:30 IST post-midnight chop cleanly
        btc_midnight = cloud_sentinel.evaluate_smc_setup(
            candles, htf_trend=htf_bull, asset="BTC", htf_4h_trend=htf_bull
        )
        self.assertIsNone(btc_midnight)

        # ETH with exhausted ADX=64.0 > 45.0 is cleanly skipped
        eth_exhausted = cloud_sentinel.evaluate_smc_setup(
            candles, htf_trend=htf_bull, asset="ETH", htf_4h_trend=htf_neut
        )
        self.assertIsNone(eth_exhausted)

        # ETH with healthy ADX in [18, 45], 24/7 & 4H non-opposing (1H=BULLISH, 4H=NEUTRAL) fires 1:6.00
        candles_ok = []
        for idx in range(70):
            ts = candles[idx]["time"]
            base_p = 1500.0 + idx * 0.7 + (2.5 if idx % 4 < 2 else -1.5)
            candles_ok.append({"time": ts, "open": base_p - 0.8, "high": base_p + 1.5, "low": base_p - 1.5, "close": base_p + 0.5, "volume": 500.0})
        candles_ok[64] = {"time": candles_ok[64]["time"], "open": 1546.0, "high": 1546.5, "low": 1542.0, "close": 1542.5, "volume": 500.0}
        candles_ok[65] = {"time": candles_ok[65]["time"], "open": 1542.5, "high": 1543.0, "low": 1539.5, "close": 1540.0, "volume": 500.0}
        candles_ok[66] = {"time": candles_ok[66]["time"], "open": 1540.0, "high": 1541.0, "low": 1538.0, "close": 1538.5, "volume": 500.0}
        candles_ok[67] = {"time": candles_ok[67]["time"], "open": 1538.5, "high": 1539.5, "low": 1537.0, "close": 1537.5, "volume": 600.0}
        candles_ok[68] = {"time": candles_ok[68]["time"], "open": 1537.5, "high": 1544.0, "low": 1536.5, "close": 1543.5, "volume": 1300.0}
        candles_ok[69] = {"time": candles_ok[69]["time"], "open": 1543.5, "high": 1544.5, "low": 1542.5, "close": 1544.0, "volume": 500.0}
        res = cloud_sentinel.evaluate_smc_setup(
            candles_ok, htf_trend=htf_bull, asset="ETH", htf_4h_trend=htf_neut
        )
        self.assertIsNotNone(res)
        self.assertFalse(bool(res.get("isEstimation")))
        self.assertFalse(bool(res.get("skipped")))
        self.assertEqual(res.get("rr"), "1:6.00 (High-R:R Runner)")

        # Conflicting HTF bias -> returns None
        htf_bear = {"trend": "BEARISH", "ema21": 49000.0, "ema50": 49500.0, "price": 48700.0, "rsi": 42.0}
        no_setup = cloud_sentinel.evaluate_smc_setup(
            candles, htf_trend=htf_bear, asset="ETH", htf_4h_trend=htf_bull
        )
        self.assertIsNone(no_setup)

        # Regular-only policy: newly generated setups are never marked Estimation
        self.assertFalse(cloud_sentinel._is_estimation_trade(res))
        self.assertFalse(cloud_sentinel._is_estimation_trade({"id": "real_1", "outcome": "ACTIVE"}))
        self.assertFalse(cloud_sentinel._is_estimation_trade(None))

    def test_telegram_html_escape_and_plaintext_fallback(self):
        class FakeResp:
            def __init__(self, code, text=""):
                self.status_code = code
                self.text = text

        calls = []
        def fake_post(url, json=None, timeout=15):
            calls.append(json)
            if len(calls) == 1:
                return FakeResp(400, "Bad Request: can't parse entities: Unsupported start tag")
            return FakeResp(200, '{"ok": true}')

        orig_post = cloud_sentinel.requests.post
        cloud_sentinel.requests.post = fake_post
        try:
            ok = cloud_sentinel.send_telegram_message("tok", "123", "<b>ADX=18.2 < 22.0</b>")
            self.assertTrue(ok)
            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0].get("parse_mode"), "HTML")
            self.assertNotIn("parse_mode", calls[1])
            self.assertEqual(calls[1]["text"], "ADX=18.2 < 22.0")
        finally:
            cloud_sentinel.requests.post = orig_post

    def test_v24_directional_rsi_momentum_guard(self):
        self.assertEqual(cloud_sentinel.LONG_RSI_MOMENTUM_MIN, 40.0)
        self.assertEqual(cloud_sentinel.LONG_RSI_MOMENTUM_MAX, 58.0)
        self.assertEqual(cloud_sentinel.SHORT_RSI_MOMENTUM_MIN, 44.0)
        self.assertEqual(cloud_sentinel.SHORT_RSI_MOMENTUM_MAX, 60.0)
        # Overnight ETH scenario: SHORT at RSI 64.4 -> caught as upward-surge Estimation
        short_reason = cloud_sentinel.has_counter_momentum_rsi("SHORT", 64.4)
        self.assertIsNotNone(short_reason)
        self.assertIn("64.4 > 60.0", short_reason)
        # Morning ETH scenario: SHORT at RSI 40.1 -> caught as oversold-bottom Estimation
        short_bot = cloud_sentinel.has_counter_momentum_rsi("SHORT", 40.1)
        self.assertIsNotNone(short_bot)
        self.assertIn("40.1 < 44.0", short_bot)
        # Falling-knife LONG at RSI 36.5 -> caught as Estimation
        long_reason = cloud_sentinel.has_counter_momentum_rsi("LONG", 36.5)
        self.assertIsNotNone(long_reason)
        self.assertIn("36.5 < 40.0", long_reason)
        # Overbought-top LONG at RSI 61.5 -> caught as Estimation
        long_top = cloud_sentinel.has_counter_momentum_rsi("LONG", 61.5)
        self.assertIsNotNone(long_top)
        self.assertIn("61.5 > 58.0", long_top)
        # Healthy pullback momentum passes for Real execution
        self.assertIsNone(cloud_sentinel.has_counter_momentum_rsi("SHORT", 52.0))
        self.assertIsNone(cloud_sentinel.has_counter_momentum_rsi("LONG", 52.0))

    def test_telegram_alignment_strike_and_plain_reasons(self):
        block = cloud_sentinel._format_kv_rows([
            ("ENTRY", "$47,600"),
            ("FINAL GOAL", "$48,400"),
            ("SPOT SL", "$47,200"),
        ])
        colon_cols = {line.index(":") for line in block.splitlines()}
        self.assertEqual(colon_cols, {11})

        self.assertEqual(cloud_sentinel._extract_strike_label("P-ETH-1430-091226", {"strike": 1430.0}), "$1,430 PUT")
        self.assertEqual(cloud_sentinel._extract_strike_label("C-BTC-47600-091226"), "$47,600 CALL")
        plain = cloud_sentinel._format_plain_reason("RSI=64.4 > 60.0 (Upward-surge SHORT guard)")
        self.assertIn("rising fast", plain)
        self.assertNotIn("guard", plain.lower())

    def test_v25_90d_stable_autopsy_guard_and_adx_v3_reset(self):
        state = {"adaptive_engine": {"adx_band_version": 2, "params": {"BTC": {"adx_min": 22.25}, "ETH": {"adx_min": 24.5}}}}
        ae = cloud_sentinel.ensure_adaptive_engine_state(state)
        self.assertEqual(ae["adx_band_version"], 3)
        self.assertEqual(ae["params"]["BTC"]["adx_min"], 18.0)
        self.assertEqual(ae["params"]["ETH"]["adx_min"], 18.0)
        est_trade = {"id": "est_1", "isEstimation": True, "adx": 12.0, "rvol": 0.4, "mc_win_odds": 10.0}
        res = cloud_sentinel.run_post_trade_autopsy_and_adapt(state, est_trade, "BTC", "LOSS")
        self.assertIsNone(res)
        self.assertEqual(state["adaptive_engine"]["params"]["BTC"]["adx_min"], 18.0)

    def test_xaut_gold_bollinger_mean_reversion_setup(self):
        from datetime import datetime, timezone
        # Mon Dec 14 2026 16:00 IST = 10:30 UTC (London/NY active Gold session)
        base_ts = int(datetime(2026, 12, 14, 10, 30, tzinfo=timezone.utc).timestamp())
        candles = []
        # Oscillating range around 3700 (low ADX <= 32), then 9-bar pullback & bullish bounce at lower BB
        for i in range(60):
            ts = base_ts - (60 - i) * 900
            if i < 50:
                c = 3700.0 + (1.5 if i % 2 == 0 else -1.5)
                o = c - 0.5 if i % 2 == 0 else c + 0.5
            elif i < 59:
                c = 3700.0 - (i - 50) * 1.2
                o = c + 0.5
            else:
                o = 3688.0
                c = 3689.5
            h = max(o, c) + 0.8
            l = min(o, c) - (2.0 if i == 59 else 0.8)
            candles.append({"time": ts, "open": o, "high": h, "low": l, "close": c, "volume": 100.0})
        candles.append({"time": base_ts, "open": 3691.5, "high": 3692.0, "low": 3691.0, "close": 3691.5, "volume": 50.0})
        sig = cloud_sentinel.evaluate_smc_setup(
            candles,
            htf_trend={"trend": "NEUTRAL"},
            asset="XAUT",
            htf_4h_trend={"trend": "NEUTRAL"},
            adaptive_params={"adx_min": 18.0, "rvol_max": 3.2, "mc_min_odds": 25.0},
        )
        self.assertIsNotNone(sig)
        self.assertEqual(sig["direction"], "LONG")
        self.assertIn("Gold Bollinger Mean-Reversion", sig["name"])

    def test_dynamic_expiry_target_scaling_btc_eth_xaut(self):
        # >= 8h remaining -> full High-R:R runner
        self.assertEqual(cloud_sentinel._calibrate_dynamic_expiry_targets("BTC", 18.0), (1.0, 6.0, 48))
        self.assertEqual(cloud_sentinel._calibrate_dynamic_expiry_targets("ETH", 12.0), (1.0, 6.0, 24))
        self.assertEqual(cloud_sentinel._calibrate_dynamic_expiry_targets("XAUT", 10.0), (1.0, 1.6, 24))
        # 4h - 8h remaining -> medium 3R runner, capped at expiry - 30m
        self.assertEqual(cloud_sentinel._calibrate_dynamic_expiry_targets("BTC", 5.5), (0.9, 3.0, 20))
        self.assertEqual(cloud_sentinel._calibrate_dynamic_expiry_targets("ETH", 5.5), (0.9, 3.0, 20))
        self.assertEqual(cloud_sentinel._calibrate_dynamic_expiry_targets("XAUT", 5.5), (0.9, 1.6, 20))
        # < 4h remaining -> fast scalp 2R, capped at expiry - 30m
        self.assertEqual(cloud_sentinel._calibrate_dynamic_expiry_targets("BTC", 2.5), (0.8, 2.0, 8))
        self.assertEqual(cloud_sentinel._calibrate_dynamic_expiry_targets("XAUT", 2.5), (0.8, 1.4, 8))


if __name__ == "__main__":
    unittest.main()
