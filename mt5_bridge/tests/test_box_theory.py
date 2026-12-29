"""
Unit tests for `box_theory.py` and its integration into `bot_engine.py`.
Run: `python -m unittest discover -s mt5_bridge/tests -v`
"""

import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

BRIDGE_DIR = Path(__file__).resolve().parents[1]
if str(BRIDGE_DIR) not in sys.path:
    sys.path.insert(0, str(BRIDGE_DIR))

from bot_engine import BotRiskConfig, BrokerAccountSnapshot, GoldTradingBot
from box_theory import BoxTheoryConfig, BoxTheoryEngine
from journal_db import JournalDatabase
from vwap_wave import Candle


def _ts(day: int, hour: int, minute: int = 0) -> float:
    return datetime(2026, 12, day, hour, minute, tzinfo=timezone.utc).timestamp()


class TestBoxTheory(unittest.TestCase):
    def test_session_rollover_computes_pdh_pdl_midline(self) -> None:
        eng = BoxTheoryEngine()
        # Day 21: range 3600..3640
        eng.update_closed_candle(Candle(_ts(21, 9, 0), 3610, 3640, 3605, 3630, 100))
        eng.update_closed_candle(Candle(_ts(21, 14, 0), 3630, 3635, 3600, 3615, 100))
        self.assertIsNone(eng.levels)

        # Rollover to Day 22 -> computes PDH=3640, PDL=3600, Midline=3620
        levels = eng.update_closed_candle(Candle(_ts(22, 8, 0), 3620, 3622, 3618, 3621, 100))
        assert levels is not None
        self.assertEqual(levels.pdh, 3640.0)
        self.assertEqual(levels.pdl, 3600.0)
        self.assertEqual(levels.midline, 3620.0)
        self.assertEqual(levels.box_height, 40.0)

    def test_pdh_sweep_rejection_and_midline_deadzone_block(self) -> None:
        eng = BoxTheoryEngine(BoxTheoryConfig(min_wick_ratio=0.50))
        eng.update_closed_candle(Candle(_ts(21, 9, 0), 3610, 3640, 3600, 3620, 100))
        eng.update_closed_candle(Candle(_ts(22, 8, 0), 3620, 3622, 3618, 3620, 100))

        # Midline deadzone candle must be blocked
        sig_mid, reason_mid = eng.evaluate_closed_candle(
            Candle(_ts(22, 8, 30), 3620, 3622, 3618, 3621, 100), atr_14=3.0
        )
        self.assertIsNone(sig_mid)
        self.assertIn("NO_TRADE (MIDLINE)", reason_mid)

        # PDH sweep with strong upper John Wick closing back inside box (< 3640)
        # Range = 3643 - 3636 = 7.0; upper wick = 3643 - 3637.5 = 5.5 (78.6% wick ratio)
        sig_sell, _ = eng.evaluate_closed_candle(
            Candle(_ts(22, 9, 0), 3637.5, 3643.0, 3636.0, 3636.5, 150), atr_14=3.0
        )
        assert sig_sell is not None
        self.assertEqual(sig_sell.setup_tag, "BOX_SELL_PDH")
        self.assertEqual(sig_sell.side, "SELL")
        self.assertEqual(sig_sell.tp1_midline, 3620.0)
        self.assertEqual(sig_sell.tp2_opposite_edge, 3600.0)

    def test_pdl_sweep_rejection_buy_signal(self) -> None:
        eng = BoxTheoryEngine(BoxTheoryConfig(min_wick_ratio=0.50))
        eng.update_closed_candle(Candle(_ts(21, 9, 0), 3610, 3640, 3600, 3620, 100))
        eng.update_closed_candle(Candle(_ts(22, 8, 0), 3620, 3622, 3618, 3620, 100))

        # PDL sweep with strong lower John Wick closing back inside box (> 3600)
        sig_buy, _ = eng.evaluate_closed_candle(
            Candle(_ts(22, 9, 15), 3602.0, 3604.0, 3597.0, 3603.5, 160), atr_14=3.0
        )
        assert sig_buy is not None
        self.assertEqual(sig_buy.setup_tag, "BOX_BUY_PDL")
        self.assertEqual(sig_buy.side, "BUY")
        self.assertEqual(sig_buy.tp1_midline, 3620.0)
        self.assertEqual(sig_buy.tp2_opposite_edge, 3640.0)

    def test_bot_engine_executes_box_theory_with_hard_sl_and_logging(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db = JournalDatabase(Path(tmp) / "box.db")
            cfg = BotRiskConfig(
                allow_asian_entries=False,
                session_open_buffer_min=15,
                max_risk_pct=0.02,
                log_dir=Path(tmp) / "logs",
            )
            bot = GoldTradingBot(risk_cfg=cfg, box_cfg=BoxTheoryConfig(enabled=True, mode_route="A"), journal_db=db)

            # Day 21 sets PDH=3640, PDL=3600
            ts21 = _ts(21, 10, 0)
            bot.on_closed_candle(
                Candle(ts21, 3610, 3640, 3600, 3620, 100),
                BrokerAccountSnapshot(ts21, 2000.0, 1800.0, 3620.0, 3620.2),
                now_ts=ts21,
            )

            # Warmup in Day 22 London so band_width >= chop threshold & session buffer cleared
            for i in range(6):
                t = _ts(22, 8, i * 5)
                bot.on_closed_candle(
                    Candle(t, 3620, 3626, 3614, 3622 if i % 2 == 0 else 3618, 120),
                    BrokerAccountSnapshot(t, 2000.0, 1800.0, 3620.0, 3620.2),
                    now_ts=t,
                )

            # Day 22 09:30 -> PDL sweep John Wick
            t_sig = _ts(22, 9, 30)
            res = bot.on_closed_candle(
                Candle(t_sig, 3602.0, 3604.0, 3596.0, 3603.5, 200),
                BrokerAccountSnapshot(t_sig, 2000.0, 1800.0, 3603.5, 3603.7),
                now_ts=t_sig,
            )
            self.assertEqual(res["status"], "OPENED")
            self.assertEqual(res["strategy_panel"], "BOX_THEORY")
            self.assertEqual(res["setup"], "BOX_BUY_PDL")
            self.assertEqual(len(bot.open_positions), 1)
            pos = next(iter(bot.open_positions.values()))
            self.assertIsNotNone(pos.hard_sl)
            self.assertEqual(pos.pdh, 3640.0)
            self.assertEqual(pos.pdl, 3600.0)
            self.assertEqual(pos.midline, 3620.0)


if __name__ == "__main__":
    unittest.main()
