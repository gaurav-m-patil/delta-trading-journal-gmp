import os
import sys
import json
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "scripts"))
import cloud_sentinel as cs


def _make_candle(t, o, h, l, c, v=100.0):
    return {"time": int(t), "open": float(o), "high": float(h), "low": float(l), "close": float(c), "volume": float(v)}


class TestSmcConfluenceScalp(unittest.TestCase):
    def test_configs_match_verified_90m_smc_scalp_specs(self):
        self.assertTrue(cs.ENABLE_CHAMPION_MODE)
        for asset in ("BTC", "ETH", "XAUT"):
            cfg = cs.ASSET_CHAMPION_CONFIGS[asset]
            self.assertEqual(cfg["tf"], "15m")
            self.assertEqual(cfg["hrs_exp"], 12.0)
            self.assertTrue(cfg["smc_required"])
        self.assertEqual(cs.ASSET_CHAMPION_CONFIGS["BTC"]["kind"], "RSI_MA_STOCH")
        self.assertEqual(cs.ASSET_CHAMPION_CONFIGS["BTC"]["max_bars"], 16)  # 4h max
        self.assertEqual(cs.ASSET_CHAMPION_CONFIGS["BTC"]["adx_min"], 0.0)
        self.assertEqual(cs.ASSET_CHAMPION_CONFIGS["BTC"]["rvol_min"], 0.0)
        self.assertEqual(cs.ASSET_CHAMPION_CONFIGS["ETH"]["kind"], "KELT_1.5")
        self.assertEqual(cs.ASSET_CHAMPION_CONFIGS["ETH"]["max_bars"], 6)   # 90m max
        self.assertTrue(cs.ASSET_CHAMPION_CONFIGS["ETH"]["ema50_200"])
        self.assertTrue(cs.ASSET_CHAMPION_CONFIGS["ETH"]["clean_candle"])
        self.assertEqual(cs.ASSET_CHAMPION_CONFIGS["XAUT"]["kind"], "MACD")
        self.assertEqual(cs.ASSET_CHAMPION_CONFIGS["XAUT"]["max_bars"], 6)  # 90m max
        self.assertTrue(cs.ASSET_CHAMPION_CONFIGS["XAUT"]["ema50_only"])

    def test_ensemble_configs_and_no_asia_guard(self):
        self.assertTrue(cs.ENABLE_ENSEMBLE_MODE)
        self.assertEqual(cs.ENSEMBLE_RISK_PCT, 0.02)
        self.assertEqual(cs.ENSEMBLE_MAX_ALLOC_PCT, 0.30)
        for asset in ("BTC", "ETH", "XAUT"):
            cfgs = cs.ASSET_ENSEMBLE_CONFIGS[asset]
            self.assertEqual(len(cfgs), 2)
            for c in cfgs:
                self.assertEqual(c["session"], "NO_ASIA")
                self.assertEqual(c["hrs_exp"], 12.0)
        # 2026-12-20 04:00 UTC = 09:30 IST (inside Asia chop 05:30-13:30 IST) -> blocked
        self.assertTrue(cs._is_in_no_asia_window(1797739200))
        # 2026-12-20 10:00 UTC = 15:30 IST (London session) -> allowed
        self.assertFalse(cs._is_in_no_asia_window(1797760800))

    def test_evaluate_ensemble_setup_rejects_short_history(self):
        short_candles = [_make_candle(1700000000 + i * 900, 100, 101, 99, 100) for i in range(50)]
        for asset in ("BTC", "ETH", "XAUT"):
            self.assertIsNone(cs.evaluate_ensemble_setup(short_candles, asset=asset))

    def test_real_90d_cache_emits_valid_ensemble_signals(self):
        cache_path = os.path.join(
            os.path.expanduser("~"), ".gemini", "antigravity", "brain",
            "ad023c37-7882-4930-9379-248fd58321ed", "scratch", "candles_90d_cache.json"
        )
        if not os.path.exists(cache_path):
            self.skipTest("90d scratch cache not present")
        with open(cache_path, "r") as f:
            raw = json.load(f)
        for asset in ("BTC", "ETH", "XAUT"):
            arr = raw[asset]
            candles = [_make_candle(r[0], r[1], r[2], r[3], r[4], r[5]) for r in arr[:2500]]
            found = 0
            for i in range(220, len(candles) - 2):
                setup = cs.evaluate_ensemble_setup(candles[i - 220:i + 2], asset=asset)
                if setup:
                    self.assertTrue(setup["ensemble"])
                    self.assertEqual(setup["risk_pct"], 0.02)
                    self.assertFalse(setup["use_breakeven"])
                    self.assertFalse(cs._is_in_no_asia_window(setup["time"]))
                    found += 1
                    break
            self.assertGreaterEqual(found, 1, f"Expected at least 1 valid ensemble signal for {asset}")

    def test_is_clean_candle_long_and_short(self):
        # Clean bullish body, small upper wick
        self.assertTrue(cs._is_clean_candle(100, 106, 99, 105, "LONG"))
        # Rejected bullish candle (huge upper wick >= 50% of range)
        self.assertFalse(cs._is_clean_candle(100, 120, 99, 101, "LONG"))
        # Wrong color candle for LONG
        self.assertFalse(cs._is_clean_candle(105, 106, 99, 100, "LONG"))
        # Clean bearish body, small lower wick
        self.assertTrue(cs._is_clean_candle(105, 106, 99, 100, "SHORT"))
        # Rejected bearish candle (huge lower wick >= 50% of range)
        self.assertFalse(cs._is_clean_candle(105, 106, 80, 104, "SHORT"))
        # Wrong color candle for SHORT
        self.assertFalse(cs._is_clean_candle(100, 106, 99, 105, "SHORT"))

    def test_detect_smc_footprint_fvg_ob_sweep_bos(self):
        n = 50
        opens = [100.0] * n
        highs = [101.0] * n
        lows = [99.0] * n
        closes = [100.0] * n
        atrs = [1.0] * n

        # Flat market -> no SMC footprint
        ok, tags = cs._detect_smc_footprint(opens, highs, lows, closes, atrs, "LONG")
        self.assertFalse(ok)
        self.assertEqual(tags, [])

        # Inject a bullish BOS + Liquidity Sweep near the end
        highs[30] = 108.0; closes[30] = 106.0; opens[30] = 104.0
        # Sweep below 20-bar low (99.0) and reclaim above at i = n - 2
        lows[n - 2] = 96.0; closes[n - 2] = 100.5; opens[n - 2] = 99.5; highs[n - 2] = 101.0
        # BOS close above swing high 108.0 at i = n - 1
        opens[n - 1] = 107.0; highs[n - 1] = 110.0; lows[n - 1] = 106.5; closes[n - 1] = 109.5
        ok2, tags2 = cs._detect_smc_footprint(opens, highs, lows, closes, atrs, "LONG")
        self.assertTrue(ok2)
        self.assertIn("LIQ_SWEEP", tags2)
        self.assertIn("BOS", tags2)

        # Inject a bullish FVG created at n-5 and mitigated at n-2
        opens_f = [100.0] * n; highs_f = [100.5] * n; lows_f = [99.5] * n; closes_f = [100.0] * n
        highs_f[n - 7] = 100.5
        opens_f[n - 6] = 100.5; closes_f[n - 6] = 103.5; highs_f[n - 6] = 104.0; lows_f[n - 6] = 100.4
        opens_f[n - 5] = 103.5; closes_f[n - 5] = 105.0; highs_f[n - 5] = 105.5; lows_f[n - 5] = 103.0  # gap 100.5..103.0
        opens_f[n - 4] = 105.0; closes_f[n - 4] = 104.8; highs_f[n - 4] = 105.2; lows_f[n - 4] = 104.2
        opens_f[n - 3] = 104.8; closes_f[n - 3] = 104.5; highs_f[n - 3] = 105.0; lows_f[n - 3] = 104.0
        opens_f[n - 2] = 104.5; closes_f[n - 2] = 103.2; highs_f[n - 2] = 104.6; lows_f[n - 2] = 102.0  # taps FVG
        ok3, tags3 = cs._detect_smc_footprint(opens_f, highs_f, lows_f, closes_f, [1.0] * n, "LONG")
        self.assertTrue(ok3)
        self.assertIn("FVG_MIT", tags3)

        # Inject a bullish Order Block (opposite red candle followed by >1.2*ATR green displacement) retested at n-2
        opens_o = [100.0] * n; highs_o = [100.5] * n; lows_o = [99.5] * n; closes_o = [100.0] * n
        opens_o[n - 7] = 101.0; closes_o[n - 7] = 99.5; highs_o[n - 7] = 101.2; lows_o[n - 7] = 99.0  # red OB candle
        opens_o[n - 6] = 99.6; closes_o[n - 6] = 104.0; highs_o[n - 6] = 104.5; lows_o[n - 6] = 99.5  # displacement >1.2*ATR
        opens_o[n - 5] = 104.0; closes_o[n - 5] = 104.5; highs_o[n - 5] = 105.0; lows_o[n - 5] = 103.5
        opens_o[n - 2] = 100.0; closes_o[n - 2] = 101.8; highs_o[n - 2] = 102.0; lows_o[n - 2] = 99.8  # bullish retest in OB
        ok4, tags4 = cs._detect_smc_footprint(opens_o, highs_o, lows_o, closes_o, [1.0] * n, "LONG")
        self.assertTrue(ok4)
        self.assertIn("OB_RETEST", tags4)

    def test_evaluate_champion_setup_rejects_short_history(self):
        short_candles = [_make_candle(1700000000 + i * 900, 100, 101, 99, 100) for i in range(50)]
        for asset in ("BTC", "ETH", "XAUT"):
            self.assertIsNone(cs.evaluate_champion_setup(short_candles, asset=asset))

    def test_uncapped_bs_option_target_and_stop(self):
        # Large spot move must NOT be artificially capped at 125%
        tp_price, tp_pct = cs._project_option_target_price(
            mark=100.0, spot_price=50000.0, strike=50000.0, spot_dist=2500.0,
            hold_hrs=1.0, hours_to_exp=12.0, is_call=True,
            live_delta_val=0.5, live_theta=-10.0, live_gamma=0.0002, mark_iv_raw=0.50
        )
        self.assertGreater(tp_pct, 125.0)
        self.assertGreater(tp_price, 225.0)

        # Dynamic stop must scale with spot distance (NOT hardcoded -30%)
        sl_small, pct_small = cs._project_option_stop_price(
            mark=100.0, spot_price=50000.0, strike=50000.0, sl_spot_dist=150.0,
            hold_hrs=1.0, hours_to_exp=12.0, is_call=True,
            live_delta_val=0.5, live_theta=-5.0, live_gamma=0.0002, mark_iv_raw=0.50
        )
        sl_large, pct_large = cs._project_option_stop_price(
            mark=100.0, spot_price=50000.0, strike=50000.0, sl_spot_dist=600.0,
            hold_hrs=1.0, hours_to_exp=12.0, is_call=True,
            live_delta_val=0.5, live_theta=-5.0, live_gamma=0.0002, mark_iv_raw=0.50
        )
        self.assertLess(sl_large, sl_small)
        self.assertLess(pct_large, pct_small)

    def test_real_90d_cache_emits_valid_smc_scalp_signals(self):
        cache_path = os.path.join(
            os.path.expanduser("~"), ".gemini", "antigravity", "brain",
            "ad023c37-7882-4930-9379-248fd58321ed", "scratch", "candles_90d_cache.json"
        )
        if not os.path.exists(cache_path):
            self.skipTest("90d scratch cache not present")
        with open(cache_path, "r") as f:
            raw = json.load(f)

        for asset in ("BTC", "ETH", "XAUT"):
            arr = raw[asset]
            candles = [_make_candle(r[0], r[1], r[2], r[3], r[4], r[5]) for r in arr[:2500]]
            found = None
            for i in range(220, len(candles) - 2):
                setup = cs.evaluate_champion_setup(candles[i - 220:i + 2], asset=asset)
                if setup:
                    found = setup
                    break
            self.assertIsNotNone(found, f"Expected at least one SMC scalp signal for {asset}")
            expected_max = 16 if asset == "BTC" else 6
            self.assertEqual(found["max_hold_bars"], expected_max)
            self.assertTrue(found["champion"])
            self.assertFalse(found["isEstimation"])
            self.assertTrue(len(found["smc_tags"]) >= 1)
            if found["direction"] == "LONG":
                self.assertLess(found["sl"], found["entry"])
                self.assertGreater(found["tp1"], found["entry"])
                self.assertGreater(found["tp"], found["tp1"])
            else:
                self.assertGreater(found["sl"], found["entry"])
                self.assertLess(found["tp1"], found["entry"])
                self.assertLess(found["tp"], found["tp1"])


if __name__ == "__main__":
    unittest.main()
