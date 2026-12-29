"""
Unit tests for `vwap_wave.py`, `supply_demand.py`, `journal_db.py`, and `bot_engine.py`.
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

from bot_engine import BotFSM, BotRiskConfig, BrokerAccountSnapshot, GoldTradingBot
from journal_db import JournalDatabase
from supply_demand import SupplyDemandConfig, SupplyDemandEngine
from vwap_wave import Candle, MarketRegime, SessionVWAPWaveEngine, VWAPWaveConfig


def _ts(hour: int, minute: int = 0, day: int = 22) -> float:
    return datetime(2026, 12, day, hour, minute, tzinfo=timezone.utc).timestamp()


class TestVWAPWaveAndSD(unittest.TestCase):
    def test_unclosed_candle_rejected_zero_lookahead(self) -> None:
        eng = SessionVWAPWaveEngine()
        with self.assertRaises(ValueError):
            eng.update_closed_candle(Candle(_ts(8, 0), 3600, 3602, 3599, 3601, 100, is_closed=False))

    def test_session_reset_and_price_discovery(self) -> None:
        eng = SessionVWAPWaveEngine(VWAPWaveConfig(discovery_consec_bars=2))
        # Build balance in London session day 22
        base_ts = _ts(8, 0, day=22)
        for i in range(10):
            c = Candle(base_ts + i * 300, 3600, 3601, 3599, 3600 + (0.2 if i % 2 == 0 else -0.2), 100)
            eng.update_closed_candle(c)

        # Breakout 2 consecutive closed candles above +1sigma
        s1 = eng.update_closed_candle(Candle(base_ts + 10 * 300, 3601, 3608, 3601, 3607, 150))
        s2 = eng.update_closed_candle(Candle(base_ts + 11 * 300, 3607, 3614, 3607, 3613, 180))
        self.assertEqual(s2.regime, MarketRegime.PRICE_DISCOVERY)
        self.assertEqual(s2.discovery_dir, "BUY")

        # Next day UTC session resets VWAP cleanly to new session price
        next_day = eng.update_closed_candle(Candle(_ts(8, 0, day=23), 3700, 3702, 3699, 3701, 100))
        self.assertAlmostEqual(next_day.vwap, (3702 + 3699 + 3701) / 3.0, places=2)
        self.assertEqual(next_day.session_key, "2026-12-23")

    def test_chop_detection_excessive_crosses(self) -> None:
        eng = SessionVWAPWaveEngine(VWAPWaveConfig(chop_max_vwap_crosses=3, chop_window_bars=12))
        base = _ts(8, 0)
        last = None
        for i in range(12):
            px = 3602.0 if i % 2 == 0 else 3598.0
            last = eng.update_closed_candle(Candle(base + i * 300, 3600, px + 1, px - 1, px, 100))
        assert last is not None
        self.assertTrue(last.is_chop)

    def test_supply_demand_freshness_and_invalidation(self) -> None:
        sd = SupplyDemandEngine(SupplyDemandConfig(max_allowed_tests=1))
        base = _ts(8, 0)
        candles = []
        # 17 warmup candles (>= 20 total required)
        for i in range(17):
            candles.append(Candle(base + i * 300, 3600, 3601.5, 3598.5, 3600.2, 100))
        # Base candle (idx 17)
        candles.append(Candle(base + 17 * 300, 3600.0, 3600.8, 3599.2, 3599.8, 80))
        # Explosive leg-out (>= 2x ATR)
        candles.append(Candle(base + 18 * 300, 3599.8, 3608.0, 3599.7, 3607.5, 250))
        candles.append(Candle(base + 19 * 300, 3607.5, 3610.0, 3606.5, 3609.0, 200))

        zones = sd.detect_zones(candles)
        self.assertTrue(any(z.side == "DEMAND" and z.is_fresh for z in zones))

        # Break zone by closing cleanly below distal (3599.2)
        candles.append(Candle(base + 20 * 300, 3605.0, 3605.5, 3597.0, 3597.5, 300))
        zones_after = sd.detect_zones(candles)
        self.assertEqual(len([z for z in zones_after if z.created_at == candles[17].timestamp]), 0)


class TestBotRiskAndGates(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db = JournalDatabase(Path(self.tmp.name) / "test.db")
        self.cfg = BotRiskConfig(
            allow_asian_entries=False,
            session_open_buffer_min=15,
            news_windows_utc=[(int(_ts(13, 25)), int(_ts(13, 35)))],
            max_daily_dd_pct=0.05,
            log_dir=Path(self.tmp.name) / "logs",
        )
        self.bot = GoldTradingBot(risk_cfg=self.cfg, journal_db=self.db)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_stale_account_fails_closed(self) -> None:
        ts = _ts(9, 30)
        acct = BrokerAccountSnapshot(timestamp=ts - 30, live_equity=500.0, free_margin=450.0, bid=3600.0, ask=3600.2)
        res = self.bot.on_closed_candle(Candle(ts, 3600, 3601, 3599, 3600.5, 100), acct, now_ts=ts)
        self.assertEqual(res["status"], "NO_TRADE")
        self.assertEqual(res["reason"], "stale_account_snapshot")

    def test_asian_session_tracks_range_but_blocks_entry(self) -> None:
        ts = _ts(3, 0)
        acct = BrokerAccountSnapshot(timestamp=ts, live_equity=250.0, free_margin=200.0, bid=3600.0, ask=3600.2)
        res = self.bot.on_closed_candle(Candle(ts, 3600, 3605, 3595, 3602, 100), acct, now_ts=ts)
        self.assertEqual(res["status"], "NO_TRADE")
        self.assertEqual(self.bot.asian_high, 3605)
        self.assertEqual(self.bot.asian_low, 3595)

    def test_news_spike_blocked(self) -> None:
        ts = _ts(13, 30)
        acct = BrokerAccountSnapshot(timestamp=ts, live_equity=250.0, free_margin=200.0, bid=3600.0, ask=3600.2)
        res = self.bot.on_closed_candle(Candle(ts, 3600, 3604, 3596, 3601, 100), acct, now_ts=ts)
        self.assertEqual(res["status"], "NO_TRADE")
        self.assertIn("news", res["reason"])

    def test_dynamic_sizing_zero_hardcoded_lots(self) -> None:
        acct_small = BrokerAccountSnapshot(timestamp=_ts(9, 30), live_equity=20.0, free_margin=15.0, bid=3600, ask=3600.2)
        lot_small, reason = self.bot.compute_dynamic_lot(acct_small, stop_distance=5.0)
        self.assertEqual(lot_small, 0.0)
        self.assertIn("equity_floor_skip", reason or "")

        acct_big = BrokerAccountSnapshot(timestamp=_ts(9, 30), live_equity=5000.0, free_margin=4500.0, bid=3600, ask=3600.2)
        lot_big, reason2 = self.bot.compute_dynamic_lot(acct_big, stop_distance=5.0)
        self.assertIsNone(reason2)
        self.assertEqual(lot_big, 0.2)  # (5000 * 0.02) / (5 * 100) = 0.20

    def test_daily_kill_switch_halts_bot(self) -> None:
        ts = _ts(9, 30)
        acct = BrokerAccountSnapshot(timestamp=ts, live_equity=1000.0, free_margin=900.0, bid=3600, ask=3600.2)
        self.bot.session_key = "2026-12-22"
        self.bot.session_start_equity = 1000.0
        self.bot.realized_pnl_today = -55.0  # Exceeds 5% DD ($50)
        res = self.bot.on_closed_candle(Candle(ts, 3600, 3601, 3599, 3600, 100), acct, now_ts=ts)
        self.assertEqual(res["status"], "HALTED")
        self.assertEqual(self.bot.fsm, BotFSM.HALTED)

    def test_seeded_lessons_exist(self) -> None:
        lessons = self.db.list_lessons()
        self.assertGreaterEqual(len(lessons), 7)

    def test_deterministic_recalculate_matches_incremental(self) -> None:
        eng_inc = SessionVWAPWaveEngine()
        eng_det = SessionVWAPWaveEngine()
        base = _ts(8, 0)
        bars = [Candle(base + i * 300, 3600 + i * 0.2, 3602 + i * 0.2, 3599 + i * 0.2, 3601 + i * 0.2, 120) for i in range(12)]
        snap_inc = None
        for b in bars:
            snap_inc = eng_inc.update_closed_candle(b)
        snap_det = eng_det.recalculate(bars)
        assert snap_inc is not None and snap_det is not None
        self.assertAlmostEqual(snap_inc.vwap, snap_det.vwap, places=6)
        self.assertAlmostEqual(snap_inc.upper_1s, snap_det.upper_1s, places=6)

    def test_fee_slippage_and_asymmetric_cooldown(self) -> None:
        from bot_engine import OpenPositionState
        self.bot.cfg.commission_per_lot_usd = 7.0
        self.bot.cfg.estimated_slippage_per_lot_usd = 3.0
        self.bot.cfg.mode_a_target_cooldown_sec = 3.0
        self.bot.session_key = "2026-12-22"
        self.bot.session_start_equity = 1000.0
        ts = _ts(9, 30)
        snap = self.bot.vwap_engine.update_closed_candle(Candle(ts, 3600, 3602, 3599, 3601, 100))
        self.bot.open_positions["T1"] = OpenPositionState(
            ticket="T1",
            basket_id="BKT_2026-12-22_A",
            client_order_id="CID_1",
            mode="A",
            setup_tag="FVAE",
            side="BUY",
            lots=0.10,
            entry_price=3600.0,
            hard_sl=3595.0,
            tp_price=3605.0,
            invalidation_price=3596.0,
            opened_at=ts,
            regime="BALANCE",
            session_tag="LONDON",
        )
        self.bot._close_position("T1", 3605.0, "target", ts + 60, snap, "LONDON")
        # Raw PnL = (3605 - 3600) * 0.10 * 100 = $50.00; fees+slippage = 0.10 * (7 + 3) = $1.00 -> $49.00
        self.assertEqual(self.bot.realized_pnl_today, 49.0)
        self.assertEqual(self.bot.rolling_harvest_count, 1)
        self.assertEqual(self.bot.fsm, BotFSM.COOLDOWN)
        self.assertAlmostEqual(self.bot.cooldown_until, ts + 63.0, places=2)


if __name__ == "__main__":
    unittest.main()
