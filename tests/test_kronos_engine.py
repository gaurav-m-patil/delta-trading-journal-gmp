import os
import sys
import json
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
import kronos_engine


class TestKronosEngine(unittest.TestCase):
    def test_availability_check_returns_bool_and_reason(self):
        ok, reason = kronos_engine.is_kronos_available()
        self.assertIsInstance(ok, bool)
        if not ok:
            self.assertIn("Missing packages:", reason)

    def test_score_smc_confluence_long_and_short(self):
        bull_fc = {"ok": True, "bias": "BULLISH", "projected_move_pct": 1.25}
        bear_fc = {"ok": True, "bias": "BEARISH", "projected_move_pct": -1.10}
        neut_fc = {"ok": True, "bias": "NEUTRAL", "projected_move_pct": 0.10}
        acc = {"total_evaluated": 10, "direction_accuracy_pct": 70.0}

        res_bull = kronos_engine.score_smc_confluence("LONG", bull_fc, acc)
        self.assertTrue(res_bull["aligned"])
        self.assertIn("70% acc", res_bull["label"])
        self.assertFalse(kronos_engine.score_smc_confluence("LONG", bear_fc)["aligned"])
        self.assertIsNone(kronos_engine.score_smc_confluence("LONG", neut_fc)["aligned"])

        self.assertTrue(kronos_engine.score_smc_confluence("SHORT", bear_fc)["aligned"])
        self.assertFalse(kronos_engine.score_smc_confluence("SHORT", bull_fc)["aligned"])
        self.assertIsNone(kronos_engine.score_smc_confluence("SHORT", None)["aligned"])

    def test_evaluate_pending_forecasts_grades_hit_and_miss(self):
        history = [
            {
                "origin_time": 1000,
                "target_time": 2000,
                "last_close": 45000.0,
                "projected_close": 45450.0,
                "projected_high": 45600.0,
                "projected_low": 44900.0,
                "projected_move_pct": 1.0,
                "bias": "BULLISH",
                "status": "PENDING",
            },
            {
                "origin_time": 2000,
                "target_time": 3000,
                "last_close": 45500.0,
                "projected_close": 45000.0,
                "projected_high": 45600.0,
                "projected_low": 44800.0,
                "projected_move_pct": -1.1,
                "bias": "BEARISH",
                "status": "PENDING",
            },
        ]
        actual_candles = [
            {"time": 1500, "open": 45000, "high": 45550, "low": 44950, "close": 45300},
            {"time": 2000, "open": 45300, "high": 45500, "low": 45200, "close": 45400},
            {"time": 3000, "open": 45400, "high": 45800, "low": 45350, "close": 45700},
        ]
        updated, acc = kronos_engine.evaluate_pending_forecasts(history, actual_candles, asset="BTC")
        self.assertEqual(updated[0]["verdict"], "HIT")
        self.assertTrue(updated[0]["range_hit"])
        self.assertEqual(updated[1]["verdict"], "MISS")
        self.assertFalse(updated[1]["range_hit"])
        self.assertEqual(acc["total_evaluated"], 2)
        self.assertEqual(acc["direction_hits"], 1)
        self.assertEqual(acc["direction_accuracy_pct"], 50.0)
        self.assertEqual(acc["range_accuracy_pct"], 50.0)

    def test_save_forecast_json_atomic_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = os.path.join(tmp, "kronos_forecast.json")
            sample = {"BTC": {"ok": True, "bias": "BULLISH", "projected_move_pct": 0.85}}
            hist = {"BTC": [{"origin_time": 1000, "status": "PENDING"}]}
            acc = {"BTC": {"total_evaluated": 0, "direction_accuracy_pct": 0.0}}
            kronos_engine.save_forecast_json(sample, hist, acc, out_path=out)
            loaded = kronos_engine.load_forecast_json(out)
            self.assertIn("updated_at", loaded)
            self.assertEqual(loaded["assets"]["BTC"]["bias"], "BULLISH")
            self.assertEqual(len(loaded["history"]["BTC"]), 1)

    def test_neutral_forecast_never_inflates_directional_accuracy(self):
        history = [
            {
                "origin_time": 1000,
                "target_time": 2000,
                "last_close": 3630.0,
                "projected_close": 3633.0,
                "projected_high": 3635.0,
                "projected_low": 3629.0,
                "projected_move_pct": 0.08,
                "bias": "NEUTRAL",
                "status": "PENDING",
            },
            {
                "origin_time": 2000,
                "target_time": 3000,
                "last_close": 3633.0,
                "projected_close": 3650.0,
                "projected_high": 3655.0,
                "projected_low": 3630.0,
                "projected_move_pct": 0.47,
                "bias": "BULLISH",
                "status": "PENDING",
            },
        ]
        actual_candles = [
            {"time": 2000, "open": 3630, "high": 3635, "low": 3625, "close": 3628},
            {"time": 3000, "open": 3628, "high": 3630, "low": 3610, "close": 3615},
        ]
        updated, acc = kronos_engine.evaluate_pending_forecasts(history, actual_candles, asset="XAUT")
        self.assertEqual(updated[0]["verdict"], "NEUTRAL")
        self.assertIsNone(updated[0]["direction_hit"])
        self.assertEqual(updated[1]["verdict"], "MISS")
        self.assertEqual(acc["total_evaluated"], 2)
        self.assertEqual(acc["directional_total"], 1)
        self.assertEqual(acc["neutral_count"], 1)
        self.assertEqual(acc["direction_hits"], 0)
        self.assertEqual(acc["direction_accuracy_pct"], 0.0)
        self.assertEqual(acc["neutral_rate_pct"], 50.0)


if __name__ == "__main__":
    unittest.main()
