"""
Single XAU/USD Two-Mode Trading Bot & Risk Manager (`mt5_bridge/bot_engine.py`).

HARD CONSTRAINTS:
- Single bot with TWO modes only: Mode A (Scalp / Mean Reversion) and Mode B (Trend / Continuation).
- Zero hardcoded account balances or fixed lot sizes: all sizing reads live broker equity & free margin.
- Closed-candle evaluation only (no intrabar repainting).
- State machine: FLAT -> ARMED -> IN_POSITION -> COOLDOWN -> HALTED.
- Preserves broker wrapper idempotency via deterministic `client_order_id`.
"""

from __future__ import annotations

import csv
import json
import math
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from box_theory import BoxTheoryConfig, BoxTheoryEngine
from journal_db import JournalDatabase
from supply_demand import SDZone, SupplyDemandConfig, SupplyDemandEngine
from vwap_wave import (
    Candle,
    MarketRegime,
    SessionVWAPWaveEngine,
    SetupSignal,
    SetupTag,
    VWAPSnapshot,
    VWAPWaveConfig,
)


class BotFSM(str, Enum):
    FLAT = "FLAT"
    ARMED = "ARMED"
    IN_POSITION = "IN_POSITION"
    COOLDOWN = "COOLDOWN"
    HALTED = "HALTED"


@dataclass
class BrokerAccountSnapshot:
    timestamp: float
    live_equity: float
    free_margin: float
    bid: float
    ask: float
    lot_step: float = 0.01
    min_lot: float = 0.01
    max_lot: float = 10.0
    usd_per_point_per_lot: float = 100.0  # XAU/USD = $100 per $1.00 move per 1.00 lot
    margin_per_lot: float = 360.0  # Runtime margin requirement per 1.00 lot from broker


@dataclass
class OpenPositionState:
    ticket: str
    basket_id: str
    client_order_id: str
    mode: str  # "A" | "B"
    setup_tag: str
    side: str  # "BUY" | "SELL"
    lots: float
    entry_price: float
    hard_sl: float
    tp_price: float
    invalidation_price: float
    opened_at: float
    regime: str
    session_tag: str
    zone_id: Optional[str] = None
    zone_tests: int = 0
    bars_in_trade: int = 0
    consec_past_invalidation: int = 0
    mae_usd: float = 0.0
    unrealized_pnl_usd: float = 0.0
    strategy_panel: str = "VWAP_WAVE"
    pdh: Optional[float] = None
    pdl: Optional[float] = None
    midline: Optional[float] = None
    wick_ratio: Optional[float] = None
    box_zone: Optional[str] = None


@dataclass
class BotRiskConfig:
    symbol: str = "XAUUSD"
    # Session & News Gates
    allow_asian_entries: bool = False
    session_open_buffer_min: int = 15
    news_windows_utc: List[Tuple[int, int]] = field(default_factory=list)  # [(start_ts, end_ts), ...]
    max_spread_price: float = 0.35

    # Dynamic Equity Sizing & SL
    max_account_staleness_sec: float = 10.0
    max_risk_pct: float = 0.02
    min_atr_sl_mult: float = 1.25
    max_margin_pct: float = 0.40
    soft_invalidation_bars: int = 2
    max_bars_in_trade: int = 24

    # Mode A Asymmetric Cooldowns
    mode_a_target_cooldown_sec: float = 3.0
    mode_a_loss_cooldown_sec: float = 120.0
    mode_b_loss_cooldown_sec: float = 180.0
    max_burst_trades: int = 5

    # Basket & Daily Session Guardrails
    max_concurrent_positions: int = 1
    max_total_exposure_lots: float = 1.0
    max_daily_dd_pct: float = 0.08
    account_equity_floor: float = 0.0  # Configurable; <= 0 disables floor unless set
    daily_target_min: float = 0.0  # Disables Mode A once reached (0 = disabled)
    daily_target_max: float = 0.0  # Halts all entries once reached (0 = disabled)
    commission_per_lot_usd: float = 0.0
    estimated_slippage_per_lot_usd: float = 0.0
    persist_skipped_setups: bool = True

    # Logging
    log_dir: Path = field(default_factory=lambda: Path(__file__).resolve().parent / "logs")


def classify_session_tag(ts: float) -> Tuple[str, int]:
    """Returns (session_tag, minutes_since_session_open) in UTC."""
    dt = datetime.fromtimestamp(ts, tz=timezone.utc)
    hm = dt.hour * 60 + dt.minute
    if 0 <= hm < 7 * 60:
        return "ASIA", hm
    if 7 * 60 <= hm < 12 * 60:
        return "LONDON", hm - 7 * 60
    if 12 * 60 <= hm < 16 * 60:
        return "OVERLAP", hm - 12 * 60
    if 16 * 60 <= hm < 21 * 60:
        return "NY", hm - 16 * 60
    return "OFF_HOURS", hm - 21 * 60


class GoldTradingBot:
    """
    Unified XAU/USD Two-Mode Bot (Mode A: Scalp/Balance, Mode B: Trend/Continuation).
    """

    def __init__(
        self,
        risk_cfg: Optional[BotRiskConfig] = None,
        vwap_cfg: Optional[VWAPWaveConfig] = None,
        sd_cfg: Optional[SupplyDemandConfig] = None,
        box_cfg: Optional[BoxTheoryConfig] = None,
        journal_db: Optional[JournalDatabase] = None,
        place_order_fn: Optional[Callable[[Dict[str, Any]], Dict[str, Any]]] = None,
        close_order_fn: Optional[Callable[[str, float, str], Dict[str, Any]]] = None,
    ) -> None:
        self.cfg = risk_cfg or BotRiskConfig()
        self.vwap_engine = SessionVWAPWaveEngine(vwap_cfg)
        self.sd_engine = SupplyDemandEngine(sd_cfg)
        self.box_engine = BoxTheoryEngine(box_cfg)
        self.db = journal_db or JournalDatabase()
        self.place_order_fn = place_order_fn
        self.close_order_fn = close_order_fn

        self.fsm: BotFSM = BotFSM.FLAT
        self.session_key: str = ""
        self.session_start_equity: Optional[float] = None
        self.session_peak_equity: Optional[float] = None
        self.realized_pnl_today: float = 0.0
        self.asian_high: Optional[float] = None
        self.asian_low: Optional[float] = None

        self.open_positions: Dict[str, OpenPositionState] = {}
        self.seen_order_ids: set[str] = set()
        self.cooldown_until: float = 0.0
        self.rolling_harvest_count: int = 0
        self.mode_b_stopped_out: bool = False
        self.mode_b_stopped_side: Optional[str] = None
        self.mode_b_reversal_used: bool = False

        self.cfg.log_dir.mkdir(parents=True, exist_ok=True)
        self._csv_path = self.cfg.log_dir / "trades.csv"
        self._jsonl_path = self.cfg.log_dir / "events.jsonl"

    @property
    def open_positions_count(self) -> int:
        return len(self.open_positions)

    @property
    def total_open_lots(self) -> float:
        return round(sum(p.lots for p in self.open_positions.values()), 4)

    @property
    def basket_unrealized_pnl(self) -> float:
        return round(sum(p.unrealized_pnl_usd for p in self.open_positions.values()), 2)

    def _log_event(self, event_type: str, payload: Dict[str, Any]) -> None:
        entry = {"ts": datetime.now(timezone.utc).isoformat(), "event": event_type, **payload}
        with open(self._jsonl_path, "a", encoding="utf-8") as f:
            f.write(json.dumps(entry) + "\n")

    def _append_trade_csv(self, row: Dict[str, Any]) -> None:
        write_header = not self._csv_path.exists()
        cols = [
            "basket_id", "client_order_id", "strategy_panel", "mode", "setup_tag", "regime",
            "session_tag", "side", "live_equity", "computed_lot", "entry_price",
            "exit_price", "hard_sl", "basket_mae", "fees_usd", "pdh", "pdl", "midline",
            "wick_ratio", "box_zone", "exit_reason", "net_pnl_usd",
        ]
        with open(self._csv_path, "a", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=cols)
            if write_header:
                w.writeheader()
            w.writerow({k: row.get(k, "") for k in cols})

    def compute_dynamic_lot(
        self, acct: BrokerAccountSnapshot, stop_distance: float
    ) -> Tuple[float, Optional[str]]:
        if stop_distance <= 0:
            return 0.0, "invalid_stop_distance"
        risk_dollars = acct.live_equity * self.cfg.max_risk_pct
        raw_lot = risk_dollars / (stop_distance * acct.usd_per_point_per_lot)
        stepped = math.floor(raw_lot / acct.lot_step) * acct.lot_step
        lot = round(min(stepped, acct.max_lot), 4)
        if lot < acct.min_lot:
            return 0.0, f"equity_floor_skip: raw_lot={raw_lot:.4f} < min_lot={acct.min_lot}"
        req_margin = lot * acct.margin_per_lot
        if req_margin > acct.free_margin * self.cfg.max_margin_pct:
            return 0.0, f"equity_floor_skip: margin={req_margin:.2f} > allowed={acct.free_margin * self.cfg.max_margin_pct:.2f}"
        return lot, None

    def _check_session_and_news(self, ts: float, acct: BrokerAccountSnapshot) -> Tuple[bool, str, str]:
        session_tag, mins_in = classify_session_tag(ts)
        if session_tag == "ASIA" and not self.cfg.allow_asian_entries:
            return False, session_tag, "SKIPPED: Asian entries disabled"
        if mins_in < self.cfg.session_open_buffer_min:
            return False, session_tag, f"SKIPPED: session open buffer ({mins_in}m < {self.cfg.session_open_buffer_min}m)"
        for start_ts, end_ts in self.cfg.news_windows_utc:
            if start_ts <= ts <= end_ts:
                return False, session_tag, "SKIPPED: high-impact macro news window"
        spread = round(acct.ask - acct.bid, 5)
        if spread > self.cfg.max_spread_price:
            return False, session_tag, f"SKIPPED: spread={spread:.2f} > max={self.cfg.max_spread_price:.2f}"
        return True, session_tag, "OK"

    def _update_open_positions_on_candle(self, c: Candle, snap: VWAPSnapshot, session_tag: str) -> None:
        to_close: List[Tuple[str, float, str]] = []
        for ticket, pos in self.open_positions.items():
            pos.bars_in_trade += 1
            if pos.side == "BUY":
                adverse_pts = max(0.0, pos.entry_price - c.low)
                unrealized = (c.close - pos.entry_price) * pos.lots * 100.0
            else:
                adverse_pts = max(0.0, c.high - pos.entry_price)
                unrealized = (pos.entry_price - c.close) * pos.lots * 100.0
            pos.mae_usd = max(pos.mae_usd, round(adverse_pts * pos.lots * 100.0, 2))
            pos.unrealized_pnl_usd = round(unrealized, 2)

            # 1. Hard SL check
            if (pos.side == "BUY" and c.low <= pos.hard_sl) or (pos.side == "SELL" and c.high >= pos.hard_sl):
                to_close.append((ticket, pos.hard_sl, "hard_sl"))
                continue
            # 2. Target check
            if (pos.side == "BUY" and c.high >= pos.tp_price) or (pos.side == "SELL" and c.low <= pos.tp_price):
                to_close.append((ticket, pos.tp_price, "target"))
                continue
            # 3. Soft invalidation (N consecutive closed candles past invalidation)
            past_inv = (pos.side == "BUY" and c.close < pos.invalidation_price) or (
                pos.side == "SELL" and c.close > pos.invalidation_price
            )
            pos.consec_past_invalidation = pos.consec_past_invalidation + 1 if past_inv else 0
            if pos.consec_past_invalidation >= self.cfg.soft_invalidation_bars:
                to_close.append((ticket, c.close, "soft_invalidation"))
                continue
            # 4. Time exit
            if pos.bars_in_trade >= self.cfg.max_bars_in_trade:
                to_close.append((ticket, c.close, "time_exit"))

        for ticket, exit_px, reason in to_close:
            self._close_position(ticket, exit_px, reason, c.timestamp, snap, session_tag)

    def _close_position(
        self,
        ticket: str,
        exit_price: float,
        exit_reason: str,
        now_ts: float,
        snap: VWAPSnapshot,
        session_tag: str,
        swap_usd: float = 0.0,
    ) -> None:
        pos = self.open_positions.pop(ticket, None)
        if not pos:
            return
        close_resp: Dict[str, Any] = {}
        if self.close_order_fn:
            close_resp = self.close_order_fn(ticket, exit_price, exit_reason) or {}

        raw_pnl = (
            (exit_price - pos.entry_price) if pos.side == "BUY" else (pos.entry_price - exit_price)
        ) * pos.lots * 100.0
        fees_usd = float(close_resp.get("fees_usd", pos.lots * self.cfg.commission_per_lot_usd))
        slippage_usd = float(close_resp.get("slippage_usd", pos.lots * self.cfg.estimated_slippage_per_lot_usd))
        swap_val = float(close_resp.get("swap_usd", swap_usd))
        net_pnl = round(raw_pnl - fees_usd - slippage_usd + swap_val, 2)
        basket_mae = round(max(pos.mae_usd, *(p.mae_usd for p in self.open_positions.values())) if self.open_positions else pos.mae_usd, 2)
        self.realized_pnl_today = round(self.realized_pnl_today + net_pnl, 2)

        row = {
            "basket_id": pos.basket_id,
            "client_order_id": pos.client_order_id,
            "strategy_panel": pos.strategy_panel,
            "mode": pos.mode,
            "setup_tag": pos.setup_tag,
            "regime": pos.regime,
            "session_tag": pos.session_tag or session_tag,
            "side": pos.side,
            "live_equity": round(self.session_start_equity or 0.0, 2),
            "computed_lot": pos.lots,
            "entry_price": pos.entry_price,
            "exit_price": exit_price,
            "hard_sl": pos.hard_sl,
            "basket_mae": basket_mae,
            "fees_usd": round(fees_usd + slippage_usd, 2),
            "pdh": pos.pdh if pos.pdh is not None else "",
            "pdl": pos.pdl if pos.pdl is not None else "",
            "midline": pos.midline if pos.midline is not None else "",
            "wick_ratio": pos.wick_ratio if pos.wick_ratio is not None else "",
            "box_zone": pos.box_zone if pos.box_zone is not None else "",
            "exit_reason": exit_reason,
            "net_pnl_usd": net_pnl,
        }
        self._append_trade_csv(row)
        self._log_event("TRADE_CLOSED", row)
        self.db.insert_trade_snapshot(
            {
                "id": pos.client_order_id,
                "basket_id": pos.basket_id,
                "client_order_id": pos.client_order_id,
                "symbol": self.cfg.symbol,
                "mode": pos.mode,
                "setup_tag": pos.setup_tag,
                "regime": pos.regime,
                "session_tag": pos.session_tag,
                "side": pos.side,
                "status": "CLOSED",
                "entry_price": pos.entry_price,
                "exit_price": exit_price,
                "sl_price": pos.hard_sl,
                "tp_price": pos.tp_price,
                "computed_lot": pos.lots,
                "live_equity": self.session_start_equity or 0.0,
                "mae_usd": pos.mae_usd,
                "net_pnl_usd": net_pnl,
                "exit_reason": exit_reason,
                "zone_id": pos.zone_id,
                "zone_tests": pos.zone_tests,
                "opened_at": datetime.fromtimestamp(pos.opened_at, tz=timezone.utc).isoformat(),
                "closed_at": datetime.fromtimestamp(now_ts, tz=timezone.utc).isoformat(),
                "candles": [c.__dict__ for c in self.vwap_engine.candles[-40:]],
                "vwap_series": [
                    {"time": s.timestamp, "vwap": s.vwap, "upper": s.upper_1s, "lower": s.lower_1s}
                    for s in self.vwap_engine.snapshots[-40:]
                ],
                "sd_zones": [z.__dict__ for z in self.sd_engine.detect_zones(self.vwap_engine.candles)[:4]],
            }
        )

        # Asymmetric Mode A / Mode B Cooldowns
        if pos.mode == "A":
            if exit_reason == "target":
                self.rolling_harvest_count += 1
                self.cooldown_until = now_ts + self.cfg.mode_a_target_cooldown_sec
            else:
                self.rolling_harvest_count = 0
                self.cooldown_until = now_ts + self.cfg.mode_a_loss_cooldown_sec
        else:
            if net_pnl < 0:
                self.mode_b_stopped_out = True
                self.mode_b_stopped_side = pos.side
                self.cooldown_until = now_ts + self.cfg.mode_b_loss_cooldown_sec

        self.fsm = BotFSM.FLAT if not self.open_positions else BotFSM.IN_POSITION
        if self.cooldown_until > now_ts and not self.open_positions:
            self.fsm = BotFSM.COOLDOWN

    def on_closed_candle(self, candle: Candle, acct: BrokerAccountSnapshot, now_ts: Optional[float] = None) -> Dict[str, Any]:
        """
        Main deterministic step evaluated strictly on a CLOSED candle.
        Fail-closed if live equity snapshot is stale.
        """
        now_ts = now_ts or candle.timestamp
        if not candle.is_closed:
            return {"status": "NO_TRADE", "reason": "unclosed_candle_ignored"}

        # Staleness check -> fail closed
        if (now_ts - acct.timestamp) > self.cfg.max_account_staleness_sec or acct.live_equity <= 0:
            self._log_event("NO_TRADE", {"reason": "stale_or_invalid_account_snapshot"})
            return {"status": "NO_TRADE", "reason": "stale_account_snapshot"}

        snap = self.vwap_engine.update_closed_candle(candle)
        self.box_engine.update_closed_candle(candle)
        if snap.session_key != self.session_key:
            self.session_key = snap.session_key
            self.session_start_equity = acct.live_equity
            self.session_peak_equity = acct.live_equity
            self.realized_pnl_today = 0.0
            self.asian_high = None
            self.asian_low = None
            self.rolling_harvest_count = 0
            self.mode_b_stopped_out = False
            self.mode_b_reversal_used = False
            if self.fsm == BotFSM.HALTED:
                self.fsm = BotFSM.FLAT

        if self.session_peak_equity is not None:
            self.session_peak_equity = max(self.session_peak_equity, acct.live_equity)

        session_tag, _ = classify_session_tag(candle.timestamp)
        if session_tag == "ASIA":
            self.asian_high = candle.high if self.asian_high is None else max(self.asian_high, candle.high)
            self.asian_low = candle.low if self.asian_low is None else min(self.asian_low, candle.low)

        # Update open positions & check exits
        self._update_open_positions_on_candle(candle, snap, session_tag)

        # Daily Kill Switch & Equity Floor
        if self.session_start_equity and (
            self.realized_pnl_today + self.basket_unrealized_pnl
        ) <= -(self.session_start_equity * self.cfg.max_daily_dd_pct):
            for t in list(self.open_positions.keys()):
                self._close_position(t, candle.close, "daily_kill_switch", now_ts, snap, session_tag)
            self.fsm = BotFSM.HALTED
            self._log_event("HALTED", {"reason": "daily_kill_switch"})
            return {"status": "HALTED", "reason": "daily_kill_switch"}

        if self.cfg.account_equity_floor > 0 and acct.live_equity <= self.cfg.account_equity_floor:
            self.fsm = BotFSM.HALTED
            return {"status": "HALTED", "reason": "account_equity_floor"}

        if self.cfg.daily_target_max > 0 and self.realized_pnl_today >= self.cfg.daily_target_max:
            self.fsm = BotFSM.HALTED
            return {"status": "HALTED", "reason": "daily_target_max_reached"}

        if self.fsm == BotFSM.HALTED:
            return {"status": "HALTED", "reason": "halted_for_session"}

        if self.fsm == BotFSM.COOLDOWN:
            if now_ts < self.cooldown_until:
                return {"status": "COOLDOWN", "remaining_sec": round(self.cooldown_until - now_ts, 1)}
            self.fsm = BotFSM.FLAT

        if self.open_positions_count >= self.cfg.max_concurrent_positions:
            self.fsm = BotFSM.IN_POSITION
            return {"status": "IN_POSITION", "reason": "max_concurrent_positions_reached"}

        # Session, news, chop & spread gates
        ok_gate, session_tag, gate_reason = self._check_session_and_news(candle.timestamp, acct)
        if not ok_gate:
            return {"status": "NO_TRADE", "reason": gate_reason, "session_tag": session_tag}
        if snap.is_chop:
            return {"status": "NO_TRADE", "reason": f"chop_gate: {snap.chop_reason}", "session_tag": session_tag}

        # Detect setups (VWAP Wave + Box Theory) + S&D confluence
        signals: List[Any] = list(self.vwap_engine.detect_setups())
        box_sig, box_status = self.box_engine.evaluate_closed_candle(candle, snap.atr_14, snap.discovery_dir)
        if box_sig is not None:
            signals.append(box_sig)
        if not signals:
            return {"status": "FLAT", "reason": box_status if "MIDLINE" in box_status else "no_setup_triggered"}

        fresh_zones = self.sd_engine.filter_fresh_zones(self.sd_engine.detect_zones(self.vwap_engine.candles))
        chosen: Optional[Any] = None
        for sig in signals:
            sig_tag_str = sig.setup_tag.value if hasattr(sig.setup_tag, "value") else str(sig.setup_tag)
            sig_regime_str = sig.regime.value if hasattr(sig, "regime") else snap.regime.value
            # Daily profit lock: disable Mode A once daily_target_min is reached
            if sig.mode == "A" and self.cfg.daily_target_min > 0 and self.realized_pnl_today >= self.cfg.daily_target_min:
                continue
            if sig.mode == "A" and self.rolling_harvest_count >= self.cfg.max_burst_trades:
                continue
            # Mode B post-SL guard: prevent unconfirmed reversal
            if sig.mode == "B" and self.mode_b_stopped_out and sig.side != self.mode_b_stopped_side:
                if self.mode_b_reversal_used:
                    continue
                # Require S&D zone confluence for reversal
                matching_zone = next(
                    (z for z in fresh_zones if ((sig.side == "BUY" and z.side == "DEMAND") or (sig.side == "SELL" and z.side == "SUPPLY")) and z.contains_price(candle.close, snap.atr_14 * 0.35)),
                    None,
                )
                if not matching_zone:
                    continue
                if hasattr(sig, "zone_id"):
                    sig.zone_id = matching_zone.zone_id
                    sig.zone_tests = matching_zone.zone_tests
                self.mode_b_reversal_used = True
            else:
                # Attach S&D confluence if present
                matching_zone = next(
                    (z for z in fresh_zones if ((sig.side == "BUY" and z.side == "DEMAND") or (sig.side == "SELL" and z.side == "SUPPLY")) and z.contains_price(candle.close, snap.atr_14 * 0.35)),
                    None,
                )
                if matching_zone and hasattr(sig, "zone_id"):
                    sig.zone_id = matching_zone.zone_id
                    sig.zone_tests = matching_zone.zone_tests
            chosen = sig
            break

        if not chosen:
            return {"status": "NO_TRADE", "reason": "signals_filtered_by_mode_guard"}

        # Conflict guard: never open contradictory position in same basket
        for pos in self.open_positions.values():
            if pos.side != chosen.side:
                return {"status": "NO_TRADE", "reason": "conflict_guard_contradictory_mode"}

        chosen_tag = chosen.setup_tag.value if hasattr(chosen.setup_tag, "value") else str(chosen.setup_tag)
        chosen_tp = chosen.tp1_midline if hasattr(chosen, "tp1_midline") else chosen.target_price
        chosen_regime = chosen.regime.value if hasattr(chosen, "regime") else snap.regime.value
        chosen_panel = getattr(chosen, "strategy_panel", "VWAP_WAVE")

        # Mandatory hard SL & dynamic sizing
        struct_dist = abs(chosen.entry_price - chosen.invalidation_price)
        stop_dist = max(struct_dist, self.cfg.min_atr_sl_mult * snap.atr_14)
        hard_sl = round(
            chosen.entry_price - stop_dist if chosen.side == "BUY" else chosen.entry_price + stop_dist,
            2,
        )
        lot, skip_reason = self.compute_dynamic_lot(acct, stop_dist)
        if skip_reason or lot <= 0:
            self._log_event("SKIPPED_ENTRY", {"reason": skip_reason, "setup": chosen_tag, "strategy_panel": chosen_panel})
            if self.cfg.persist_skipped_setups:
                self.db.insert_trade_snapshot(
                    {
                        "id": f"SKIP_{chosen_tag}_{int(candle.timestamp)}",
                        "basket_id": f"BKT_{snap.session_key}_{chosen.mode}",
                        "client_order_id": f"SKIP_{int(candle.timestamp)}",
                        "symbol": self.cfg.symbol,
                        "mode": chosen.mode,
                        "setup_tag": chosen_tag,
                        "regime": chosen_regime,
                        "session_tag": session_tag,
                        "side": chosen.side,
                        "status": "SKIPPED",
                        "entry_price": chosen.entry_price,
                        "sl_price": hard_sl,
                        "tp_price": round(chosen_tp, 2),
                        "computed_lot": 0.0,
                        "live_equity": acct.live_equity,
                        "mae_usd": 0.0,
                        "net_pnl_usd": 0.0,
                        "exit_reason": skip_reason,
                        "zone_id": getattr(chosen, "zone_id", None),
                        "zone_tests": getattr(chosen, "zone_tests", 0),
                        "opened_at": datetime.fromtimestamp(now_ts, tz=timezone.utc).isoformat(),
                        "candles": [c.__dict__ for c in self.vwap_engine.candles[-40:]],
                        "vwap_series": [
                            {"time": s.timestamp, "vwap": s.vwap, "upper": s.upper_1s, "lower": s.lower_1s}
                            for s in self.vwap_engine.snapshots[-40:]
                        ],
                        "sd_zones": [z.__dict__ for z in fresh_zones[:4]],
                    }
                )
            return {"status": "NO_TRADE", "reason": skip_reason}

        if self.total_open_lots + lot > self.cfg.max_total_exposure_lots:
            return {"status": "NO_TRADE", "reason": "max_total_exposure_lots_exceeded"}

        basket_id = f"BKT_{snap.session_key}_{chosen.mode}"
        client_order_id = f"{basket_id}_{chosen_tag}_{int(candle.timestamp)}"
        if client_order_id in self.seen_order_ids:
            return {"status": "NO_TRADE", "reason": "duplicate_client_order_id"}
        self.seen_order_ids.add(client_order_id)

        self.fsm = BotFSM.ARMED
        ticket = f"SIM-{uuid.uuid4().hex[:8]}"
        if self.place_order_fn:
            resp = self.place_order_fn(
                {
                    "symbol": self.cfg.symbol,
                    "side": chosen.side,
                    "lots": lot,
                    "sl": hard_sl,
                    "tp": round(chosen_tp, 2),
                    "client_order_id": client_order_id,
                }
            )
            ticket = str(resp.get("ticket", ticket))

        self.open_positions[ticket] = OpenPositionState(
            ticket=ticket,
            basket_id=basket_id,
            client_order_id=client_order_id,
            mode=chosen.mode,
            setup_tag=chosen_tag,
            side=chosen.side,
            lots=lot,
            entry_price=chosen.entry_price,
            hard_sl=hard_sl,
            tp_price=round(chosen_tp, 2),
            invalidation_price=round(chosen.invalidation_price, 2),
            opened_at=now_ts,
            regime=chosen_regime,
            session_tag=session_tag,
            zone_id=getattr(chosen, "zone_id", None),
            zone_tests=getattr(chosen, "zone_tests", 0),
            strategy_panel=chosen_panel,
            pdh=getattr(chosen, "pdh", None),
            pdl=getattr(chosen, "pdl", None),
            midline=getattr(chosen, "midline", None),
            wick_ratio=getattr(chosen, "wick_ratio", None),
            box_zone=getattr(chosen, "box_zone", None),
        )
        self.fsm = BotFSM.IN_POSITION
        self._log_event(
            "ORDER_OPENED",
            {
                "ticket": ticket,
                "basket_id": basket_id,
                "strategy_panel": chosen_panel,
                "mode": chosen.mode,
                "setup_tag": chosen_tag,
                "side": chosen.side,
                "lots": lot,
                "hard_sl": hard_sl,
                "tp": round(chosen_tp, 2),
                "pdh": getattr(chosen, "pdh", None),
                "pdl": getattr(chosen, "pdl", None),
                "midline": getattr(chosen, "midline", None),
                "wick_ratio": getattr(chosen, "wick_ratio", None),
                "box_zone": getattr(chosen, "box_zone", None),
                "zone_id": getattr(chosen, "zone_id", None),
                "zone_tests": getattr(chosen, "zone_tests", 0),
            },
        )
        return {
            "status": "OPENED",
            "ticket": ticket,
            "strategy_panel": chosen_panel,
            "mode": chosen.mode,
            "setup": chosen_tag,
            "lots": lot,
        }

    def get_runtime_status(self) -> Dict[str, Any]:
        """Read-only snapshot for decoupled UI observability."""
        return {
            "fsm": self.fsm.value,
            "session_key": self.session_key,
            "session_start_equity": self.session_start_equity,
            "session_peak_equity": self.session_peak_equity,
            "realized_pnl_today": self.realized_pnl_today,
            "open_positions_count": self.open_positions_count,
            "total_open_lots": self.total_open_lots,
            "basket_unrealized_pnl": self.basket_unrealized_pnl,
            "asian_high": self.asian_high,
            "asian_low": self.asian_low,
            "rolling_harvest_count": self.rolling_harvest_count,
            "box_levels": self.box_engine.levels.__dict__ if self.box_engine.levels else None,
        }
