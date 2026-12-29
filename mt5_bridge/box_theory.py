"""
Box Theory Strategy Module (`mt5_bridge/box_theory.py`).

Closed-candle-only daily box & "John Wick" rejection detector:
- Computes Previous Day High (`pdh`), Previous Day Low (`pdl`), `midline = (pdh + pdl) / 2`,
  and `box_height = pdh - pdl` from completed prior UTC session bars.
- Classifies `box_zone` into `TOP`, `MID_DEADZONE`, or `BOTTOM`.
- Detects `BOX_SELL_PDH` (sweep/test of PDH + strong upper wick closing back inside box)
  and `BOX_BUY_PDL` (sweep/test of PDL + strong lower wick closing back inside box).
- Blocks entries inside the `mid_deadzone_pct` band around `midline`.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Dict, List, Optional

from vwap_wave import Candle, MarketRegime, _session_key_for_ts


@dataclass
class BoxTheoryConfig:
    enabled: bool = True
    mode_route: str = "A"  # "A" (Scalp/Mean Reversion) or "B" (Trend/Continuation)
    session_reset_utc_hour: int = 0
    edge_band_pct: float = 0.22
    mid_deadzone_pct: float = 0.18
    min_wick_ratio: float = 0.50  # Dominant wick / total candle range
    sweep_atr_tol: float = 0.35
    sl_atr_buffer: float = 0.35


@dataclass
class DailyBoxLevels:
    session_key: str
    pdh: float
    pdl: float
    midline: float
    box_height: float
    top_edge_low: float
    bottom_edge_high: float
    deadzone_high: float
    deadzone_low: float


@dataclass
class BoxSignal:
    strategy_panel: str  # "BOX_THEORY"
    setup_tag: str  # "BOX_BUY_PDL" | "BOX_SELL_PDH"
    mode: str  # "A" | "B"
    side: str  # "BUY" | "SELL"
    entry_price: float
    tp1_midline: float
    tp2_opposite_edge: float
    invalidation_price: float
    pdh: float
    pdl: float
    midline: float
    wick_ratio: float
    box_zone: str  # "TOP" | "MID_DEADZONE" | "BOTTOM"
    confidence: float
    reason: str


class BoxTheoryEngine:
    """Deterministic closed-candle Box Theory detector."""

    def __init__(self, config: Optional[BoxTheoryConfig] = None) -> None:
        self.cfg = config or BoxTheoryConfig()
        self._current_session: str = ""
        self._curr_high: Optional[float] = None
        self._curr_low: Optional[float] = None
        self._prev_high: Optional[float] = None
        self._prev_low: Optional[float] = None
        self.levels: Optional[DailyBoxLevels] = None

    def update_closed_candle(self, candle: Candle) -> Optional[DailyBoxLevels]:
        if not candle.is_closed:
            raise ValueError("BoxTheoryEngine only accepts closed candles (is_closed=True).")

        skey = _session_key_for_ts(candle.timestamp, self.cfg.session_reset_utc_hour)
        if skey != self._current_session:
            if self._current_session and self._curr_high is not None and self._curr_low is not None:
                self._prev_high = self._curr_high
                self._prev_low = self._curr_low
                pdh = self._prev_high
                pdl = self._prev_low
                height = max(1e-6, pdh - pdl)
                mid = (pdh + pdl) / 2.0
                self.levels = DailyBoxLevels(
                    session_key=skey,
                    pdh=round(pdh, 2),
                    pdl=round(pdl, 2),
                    midline=round(mid, 2),
                    box_height=round(height, 2),
                    top_edge_low=round(pdh - height * self.cfg.edge_band_pct, 2),
                    bottom_edge_high=round(pdl + height * self.cfg.edge_band_pct, 2),
                    deadzone_high=round(mid + height * self.cfg.mid_deadzone_pct, 2),
                    deadzone_low=round(mid - height * self.cfg.mid_deadzone_pct, 2),
                )
            self._current_session = skey
            self._curr_high = candle.high
            self._curr_low = candle.low
        else:
            self._curr_high = candle.high if self._curr_high is None else max(self._curr_high, candle.high)
            self._curr_low = candle.low if self._curr_low is None else min(self._curr_low, candle.low)

        return self.levels

    def classify_box_zone(self, price: float) -> str:
        if not self.levels:
            return "UNKNOWN"
        if self.levels.deadzone_low <= price <= self.levels.deadzone_high:
            return "MID_DEADZONE"
        if price >= self.levels.top_edge_low:
            return "TOP"
        if price <= self.levels.bottom_edge_high:
            return "BOTTOM"
        return "MID_DEADZONE"

    def evaluate_closed_candle(
        self, candle: Candle, atr_14: float, htf_bias: Optional[str] = None
    ) -> tuple[Optional[BoxSignal], str]:
        """
        Evaluates strictly on a closed candle.
        Returns (BoxSignal | None, status_reason).
        """
        if not self.cfg.enabled:
            return None, "SKIPPED [BOX_THEORY]: disabled"
        if not candle.is_closed:
            return None, "SKIPPED [BOX_THEORY]: unclosed candle"
        if not self.levels:
            return None, "SKIPPED [BOX_THEORY]: awaiting previous day PDH/PDL rollover"

        lv = self.levels
        zone = self.classify_box_zone(candle.close)
        if zone == "MID_DEADZONE":
            return None, f"NO_TRADE (MIDLINE): close={candle.close:.2f} inside deadzone [{lv.deadzone_low:.2f}, {lv.deadzone_high:.2f}]"

        rng = max(1e-9, candle.high - candle.low)
        upper_wick = candle.high - max(candle.open, candle.close)
        lower_wick = min(candle.open, candle.close) - candle.low
        upper_ratio = round(upper_wick / rng, 3)
        lower_ratio = round(lower_wick / rng, 3)
        tol = max(0.25, self.cfg.sweep_atr_tol * max(atr_14, 0.0))
        sl_buf = max(0.35, self.cfg.sl_atr_buffer * max(atr_14, 0.0))

        mode_route = self.cfg.mode_route
        if htf_bias and mode_route == "A":
            # Route to Mode B automatically if HTF aligns and user prefers trend continuation
            pass

        # SELL trigger: sweep/test PDH + John Wick upper rejection closing back inside box
        if (
            zone == "TOP"
            and candle.high >= lv.pdh - tol
            and candle.close < lv.pdh
            and upper_ratio >= self.cfg.min_wick_ratio
            and candle.close <= candle.open
        ):
            return (
                BoxSignal(
                    strategy_panel="BOX_THEORY",
                    setup_tag="BOX_SELL_PDH",
                    mode=mode_route,
                    side="SELL",
                    entry_price=candle.close,
                    tp1_midline=lv.midline,
                    tp2_opposite_edge=lv.pdl,
                    invalidation_price=round(candle.high + sl_buf, 2),
                    pdh=lv.pdh,
                    pdl=lv.pdl,
                    midline=lv.midline,
                    wick_ratio=upper_ratio,
                    box_zone=zone,
                    confidence=min(0.95, 0.72 + upper_ratio * 0.25),
                    reason=f"BOX_SELL_PDH: Swept PDH {lv.pdh:.2f} with {upper_ratio:.0%} upper John Wick, closed inside at {candle.close:.2f}",
                ),
                "ALLOWED [BOX_SELL_PDH]",
            )

        # BUY trigger: sweep/test PDL + John Wick lower rejection closing back inside box
        if (
            zone == "BOTTOM"
            and candle.low <= lv.pdl + tol
            and candle.close > lv.pdl
            and lower_ratio >= self.cfg.min_wick_ratio
            and candle.close >= candle.open
        ):
            return (
                BoxSignal(
                    strategy_panel="BOX_THEORY",
                    setup_tag="BOX_BUY_PDL",
                    mode=mode_route,
                    side="BUY",
                    entry_price=candle.close,
                    tp1_midline=lv.midline,
                    tp2_opposite_edge=lv.pdh,
                    invalidation_price=round(candle.low - sl_buf, 2),
                    pdh=lv.pdh,
                    pdl=lv.pdl,
                    midline=lv.midline,
                    wick_ratio=lower_ratio,
                    box_zone=zone,
                    confidence=min(0.95, 0.72 + lower_ratio * 0.25),
                    reason=f"BOX_BUY_PDL: Swept PDL {lv.pdl:.2f} with {lower_ratio:.0%} lower John Wick, closed inside at {candle.close:.2f}",
                ),
                "ALLOWED [BOX_BUY_PDL]",
            )

        return None, f"FLAT [BOX_THEORY]: zone={zone}, upper_wick={upper_ratio:.2f}, lower_wick={lower_ratio:.2f}"
