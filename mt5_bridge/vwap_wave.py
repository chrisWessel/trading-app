"""
Session VWAP Wave Engine (`mt5_bridge/vwap_wave.py`).

Evaluates strictly on CLOSED candles (zero lookahead / no intrabar repainting):
- Incremental + deterministic Session VWAP and ±1σ bands with clean session reset.
- Market State: BALANCE vs PRICE_DISCOVERY (N consecutive closed candles outside ±1σ or ATR extension).
- Chop & Friction detection (narrow band width relative to ATR, excessive VWAP crosses).
- Setup detectors: FVAE (Mode A), RTV (Mode A), PDC (Mode B), VWB (Mode B).
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Deque, Dict, List, Optional, Tuple


class MarketRegime(str, Enum):
    BALANCE = "BALANCE"
    PRICE_DISCOVERY = "PRICE_DISCOVERY"


class SetupTag(str, Enum):
    FVAE = "FVAE"
    RTV = "RTV"
    PDC = "PDC"
    VWB = "VWB"
    SD_ZONE = "SD_ZONE"


@dataclass(frozen=True)
class Candle:
    timestamp: float  # Unix epoch seconds
    open: float
    high: float
    low: float
    close: float
    volume: float = 1.0
    is_closed: bool = True

    @property
    def typical_price(self) -> float:
        return (self.high + self.low + self.close) / 3.0

    @property
    def true_range_self(self) -> float:
        return max(0.0, self.high - self.low)


@dataclass
class VWAPWaveConfig:
    session_reset_utc_hour: int = 0
    atr_period: int = 14
    discovery_consec_bars: int = 2
    discovery_atr_ext_mult: float = 1.25
    chop_min_band_atr_mult: float = 0.60
    chop_window_bars: int = 20
    chop_max_vwap_crosses: int = 5
    vwap_touch_atr_tol: float = 0.25
    band_touch_atr_tol: float = 0.25
    enable_fvae: bool = True
    enable_rtv: bool = True
    enable_pdc: bool = True
    enable_vwb: bool = True


@dataclass
class VWAPSnapshot:
    timestamp: float
    vwap: float
    upper_1s: float
    lower_1s: float
    band_width: float
    atr_14: float
    regime: MarketRegime
    discovery_dir: Optional[str]  # "BUY" | "SELL" | None
    is_chop: bool
    chop_reason: Optional[str]
    vwap_crosses: int
    session_key: str


@dataclass
class SetupSignal:
    setup_tag: SetupTag
    mode: str  # "A" | "B"
    side: str  # "BUY" | "SELL"
    entry_price: float
    target_price: float
    invalidation_price: float
    regime: MarketRegime
    confidence: float
    reason: str
    zone_id: Optional[str] = None
    zone_tests: int = 0


def _session_key_for_ts(ts: float, reset_utc_hour: int) -> str:
    dt = datetime.fromtimestamp(ts, tz=timezone.utc)
    if dt.hour < reset_utc_hour:
        # Belongs to previous UTC calendar day's session
        prev = datetime.fromtimestamp(ts - 86400, tz=timezone.utc)
        return prev.strftime("%Y-%m-%d")
    return dt.strftime("%Y-%m-%d")


class SessionVWAPWaveEngine:
    """
    Deterministic, non-repainting Session VWAP + ±1σ Wave engine.
    Only processes candles with `is_closed=True`.
    """

    def __init__(self, config: Optional[VWAPWaveConfig] = None) -> None:
        self.cfg = config or VWAPWaveConfig()
        self.reset()

    def reset(self) -> None:
        self._session_key: str = ""
        self._cum_vol: float = 0.0
        self._cum_pv: float = 0.0
        self._cum_pv2: float = 0.0
        self._bar_count_session: int = 0
        self._consec_above_1s: int = 0
        self._consec_below_1s: int = 0
        self._was_outside_above: bool = False
        self._was_outside_below: bool = False
        self._prev_close: Optional[float] = None
        self._tr_window: Deque[float] = deque(maxlen=self.cfg.atr_period)
        self._cross_window: Deque[int] = deque(maxlen=self.cfg.chop_window_bars)
        self._prev_side_of_vwap: Optional[int] = None
        self.candles: List[Candle] = []
        self.snapshots: List[VWAPSnapshot] = []

    def _reset_session_accumulators(self, new_key: str) -> None:
        self._session_key = new_key
        self._cum_vol = 0.0
        self._cum_pv = 0.0
        self._cum_pv2 = 0.0
        self._bar_count_session = 0
        self._consec_above_1s = 0
        self._consec_below_1s = 0
        self._was_outside_above = False
        self._was_outside_below = False
        self._cross_window.clear()
        self._prev_side_of_vwap = None

    def recalculate(self, closed_candles: List[Candle]) -> Optional[VWAPSnapshot]:
        """Full deterministic recalculation over a sequence of closed candles."""
        self.reset()
        last: Optional[VWAPSnapshot] = None
        for c in closed_candles:
            if c.is_closed:
                last = self.update_closed_candle(c)
        return last

    def update_closed_candle(self, candle: Candle) -> VWAPSnapshot:
        """
        Incrementally process one CLOSED candle.
        Raises ValueError if given an unclosed/intrabar candle.
        """
        if not candle.is_closed:
            raise ValueError("VWAPWaveEngine only accepts closed candles (is_closed=True).")

        skey = _session_key_for_ts(candle.timestamp, self.cfg.session_reset_utc_hour)
        if skey != self._session_key:
            self._reset_session_accumulators(skey)

        # True Range / ATR(14)
        if self._prev_close is None:
            tr = max(0.0, candle.high - candle.low)
        else:
            tr = max(
                candle.high - candle.low,
                abs(candle.high - self._prev_close),
                abs(candle.low - self._prev_close),
            )
        self._tr_window.append(tr)
        atr_14 = sum(self._tr_window) / len(self._tr_window)
        self._prev_close = candle.close

        # Session VWAP & ±1σ
        vol = max(1e-6, float(candle.volume))
        tp = candle.typical_price
        self._cum_vol += vol
        self._cum_pv += tp * vol
        self._cum_pv2 += (tp * tp) * vol
        self._bar_count_session += 1

        vwap = self._cum_pv / self._cum_vol
        variance = max(0.0, (self._cum_pv2 / self._cum_vol) - (vwap * vwap))
        # Ensure minimal non-zero sigma on first bar of session using ATR fraction
        sigma = max(variance ** 0.5, atr_14 * 0.25)
        upper_1s = vwap + sigma
        lower_1s = vwap - sigma
        band_width = upper_1s - lower_1s

        # Consecutive acceptance outside ±1σ
        if candle.close > upper_1s:
            self._consec_above_1s += 1
            self._consec_below_1s = 0
            self._was_outside_above = True
        elif candle.close < lower_1s:
            self._consec_below_1s += 1
            self._consec_above_1s = 0
            self._was_outside_below = True
        else:
            self._consec_above_1s = 0
            self._consec_below_1s = 0

        # VWAP cross tracking
        side_now = 1 if candle.close >= vwap else -1
        crossed = 1 if (self._prev_side_of_vwap is not None and side_now != self._prev_side_of_vwap) else 0
        self._cross_window.append(crossed)
        self._prev_side_of_vwap = side_now
        vwap_crosses = sum(self._cross_window)

        # Market Regime: BALANCE vs PRICE_DISCOVERY
        ext_above = (candle.close - upper_1s) >= (self.cfg.discovery_atr_ext_mult * atr_14) if atr_14 > 0 else False
        ext_below = (lower_1s - candle.close) >= (self.cfg.discovery_atr_ext_mult * atr_14) if atr_14 > 0 else False

        discovery_dir: Optional[str] = None
        if self._consec_above_1s >= self.cfg.discovery_consec_bars or ext_above:
            regime = MarketRegime.PRICE_DISCOVERY
            discovery_dir = "BUY"
        elif self._consec_below_1s >= self.cfg.discovery_consec_bars or ext_below:
            regime = MarketRegime.PRICE_DISCOVERY
            discovery_dir = "SELL"
        else:
            regime = MarketRegime.BALANCE

        # Chop & Friction gates
        is_chop = False
        chop_reason: Optional[str] = None
        if self._bar_count_session >= 5 and atr_14 > 0 and band_width < self.cfg.chop_min_band_atr_mult * atr_14:
            is_chop = True
            chop_reason = f"band_width={band_width:.2f} < {self.cfg.chop_min_band_atr_mult}*ATR({atr_14:.2f})"
        elif len(self._cross_window) >= 10 and vwap_crosses > self.cfg.chop_max_vwap_crosses:
            is_chop = True
            chop_reason = f"vwap_crosses={vwap_crosses} > max={self.cfg.chop_max_vwap_crosses}"

        snap = VWAPSnapshot(
            timestamp=candle.timestamp,
            vwap=vwap,
            upper_1s=upper_1s,
            lower_1s=lower_1s,
            band_width=band_width,
            atr_14=atr_14,
            regime=regime,
            discovery_dir=discovery_dir,
            is_chop=is_chop,
            chop_reason=chop_reason,
            vwap_crosses=vwap_crosses,
            session_key=skey,
        )
        self.candles.append(candle)
        self.snapshots.append(snap)
        return snap

    def detect_setups(self) -> List[SetupSignal]:
        """
        Evaluate Mode A (FVAE, RTV) and Mode B (PDC, VWB) setups strictly on the latest CLOSED candle.
        Zero lookahead.
        """
        if len(self.candles) < 3 or len(self.snapshots) < 3:
            return []

        snap = self.snapshots[-1]
        prev_snap = self.snapshots[-2]
        c = self.candles[-1]
        prev_c = self.candles[-2]
        atr = max(snap.atr_14, 1e-6)
        signals: List[SetupSignal] = []

        if snap.is_chop:
            return []

        band_tol = self.cfg.band_touch_atr_tol * atr
        vwap_tol = self.cfg.vwap_touch_atr_tol * atr

        # ------------------------------------------------------------------
        # MODE A: FVAE (Failed Value Area Extension -> Balance Mean Reversion)
        # ------------------------------------------------------------------
        if self.cfg.enable_fvae and snap.regime == MarketRegime.BALANCE:
            # Upper rejection wick/close back inside +1σ targeting VWAP
            if c.high >= snap.upper_1s - band_tol and c.close < snap.upper_1s and c.close < c.open and c.close > snap.vwap:
                signals.append(
                    SetupSignal(
                        setup_tag=SetupTag.FVAE,
                        mode="A",
                        side="SELL",
                        entry_price=c.close,
                        target_price=snap.vwap,
                        invalidation_price=max(c.high, snap.upper_1s) + 0.35 * atr,
                        regime=snap.regime,
                        confidence=0.82,
                        reason="FVAE: Rejection from +1σ back inside balance targeting VWAP",
                    )
                )
            # Lower rejection wick/close back inside -1σ targeting VWAP
            if c.low <= snap.lower_1s + band_tol and c.close > snap.lower_1s and c.close > c.open and c.close < snap.vwap:
                signals.append(
                    SetupSignal(
                        setup_tag=SetupTag.FVAE,
                        mode="A",
                        side="BUY",
                        entry_price=c.close,
                        target_price=snap.vwap,
                        invalidation_price=min(c.low, snap.lower_1s) - 0.35 * atr,
                        regime=snap.regime,
                        confidence=0.82,
                        reason="FVAE: Rejection from -1σ back inside balance targeting VWAP",
                    )
                )

        # ------------------------------------------------------------------
        # MODE A (Gated): RTV (Return to Value)
        # Extended move outside ±1σ closes back inside and retests band from inside
        # ------------------------------------------------------------------
        if self.cfg.enable_rtv and snap.regime == MarketRegime.BALANCE:
            if (
                prev_c.close < prev_snap.upper_1s
                and self._was_outside_above
                and c.high >= snap.upper_1s - band_tol
                and c.close < snap.upper_1s
                and c.close < c.open
                and c.close > snap.vwap
            ):
                signals.append(
                    SetupSignal(
                        setup_tag=SetupTag.RTV,
                        mode="A",
                        side="SELL",
                        entry_price=c.close,
                        target_price=snap.vwap,
                        invalidation_price=max(c.high, snap.upper_1s) + 0.4 * atr,
                        regime=snap.regime,
                        confidence=0.78,
                        reason="RTV: Retest of +1σ from inside after return to value targeting VWAP",
                    )
                )
            if (
                prev_c.close > prev_snap.lower_1s
                and self._was_outside_below
                and c.low <= snap.lower_1s + band_tol
                and c.close > snap.lower_1s
                and c.close > c.open
                and c.close < snap.vwap
            ):
                signals.append(
                    SetupSignal(
                        setup_tag=SetupTag.RTV,
                        mode="A",
                        side="BUY",
                        entry_price=c.close,
                        target_price=snap.vwap,
                        invalidation_price=min(c.low, snap.lower_1s) - 0.4 * atr,
                        regime=snap.regime,
                        confidence=0.78,
                        reason="RTV: Retest of -1σ from inside after return to value targeting VWAP",
                    )
                )

        # ------------------------------------------------------------------
        # MODE B: PDC (Price Discovery Continuation)
        # Confirmed acceptance outside ±1σ; pullback retests broken band from outside and holds
        # ------------------------------------------------------------------
        if self.cfg.enable_pdc and snap.regime == MarketRegime.PRICE_DISCOVERY:
            if snap.discovery_dir == "BUY" and c.low <= snap.upper_1s + band_tol and c.close > snap.upper_1s and c.close > c.open:
                signals.append(
                    SetupSignal(
                        setup_tag=SetupTag.PDC,
                        mode="B",
                        side="BUY",
                        entry_price=c.close,
                        target_price=c.close + 2.0 * atr,
                        invalidation_price=min(c.low, snap.vwap) - 0.3 * atr,
                        regime=snap.regime,
                        confidence=0.88,
                        reason="PDC: Bullish acceptance above +1σ; pullback held +1σ from outside",
                    )
                )
            if snap.discovery_dir == "SELL" and c.high >= snap.lower_1s - band_tol and c.close < snap.lower_1s and c.close < c.open:
                signals.append(
                    SetupSignal(
                        setup_tag=SetupTag.PDC,
                        mode="B",
                        side="SELL",
                        entry_price=c.close,
                        target_price=c.close - 2.0 * atr,
                        invalidation_price=max(c.high, snap.vwap) + 0.3 * atr,
                        regime=snap.regime,
                        confidence=0.88,
                        reason="PDC: Bearish acceptance below -1σ; pullback held -1σ from outside",
                    )
                )

        # ------------------------------------------------------------------
        # MODE B: VWB (VWAP Wave Bounce)
        # Directional pullback to VWAP with rejection in prevailing trend direction
        # ------------------------------------------------------------------
        if self.cfg.enable_vwb and len(self.candles) >= 5 and prev_c.close != snap.vwap:
            # Determine prevailing trend from recent 5 closed candles vs VWAP
            recent_above = sum(1 for k in range(-5, 0) if self.candles[k].close > self.snapshots[k].vwap)
            recent_below = sum(1 for k in range(-5, 0) if self.candles[k].close < self.snapshots[k].vwap)
            if recent_above >= 4 and c.low <= snap.vwap + vwap_tol and c.close > snap.vwap and c.close > c.open:
                signals.append(
                    SetupSignal(
                        setup_tag=SetupTag.VWB,
                        mode="B",
                        side="BUY",
                        entry_price=c.close,
                        target_price=max(snap.upper_1s, c.close + 1.8 * atr),
                        invalidation_price=min(c.low, snap.lower_1s) - 0.3 * atr,
                        regime=snap.regime,
                        confidence=0.85,
                        reason="VWB: Bullish trend pullback bounced off Session VWAP",
                    )
                )
            elif recent_below >= 4 and c.high >= snap.vwap - vwap_tol and c.close < snap.vwap and c.close < c.open:
                signals.append(
                    SetupSignal(
                        setup_tag=SetupTag.VWB,
                        mode="B",
                        side="SELL",
                        entry_price=c.close,
                        target_price=min(snap.lower_1s, c.close - 1.8 * atr),
                        invalidation_price=max(c.high, snap.upper_1s) + 0.3 * atr,
                        regime=snap.regime,
                        confidence=0.85,
                        reason="VWB: Bearish trend pullback rejected off Session VWAP",
                    )
                )

        return signals
