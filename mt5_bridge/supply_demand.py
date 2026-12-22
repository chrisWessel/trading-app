"""
Institutional Supply & Demand Engine (`mt5_bridge/supply_demand.py`).

Evaluates strictly on CLOSED candles (zero lookahead):
- 4 Patterns: Demand (DBR, RBR) & Supply (RBD, DBD)
- Refined (Body-to-Wick) Proximal & Distal bounds
- ATR(14) imbalance filter (>= 1.5x ATR leg-out) & zone width cap (<= 1.5x ATR)
- Freshness tracking (zone_id, zone_tests, invalidation on close beyond distal)
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import List, Optional

from vwap_wave import Candle


@dataclass
class SupplyDemandConfig:
    max_base_candles: int = 5
    min_impulse_atr_mult: float = 1.5
    max_zone_width_atr_mult: float = 1.5
    max_allowed_tests: int = 1  # Fresh (0) or 1x tested; 2+ is stale/blocked


@dataclass
class SDZone:
    zone_id: str
    side: str  # "DEMAND" | "SUPPLY"
    pattern: str  # "DBR" | "RBR" | "RBD" | "DBD"
    proximal: float
    distal: float
    created_at: float
    leg_out_time: float
    imbalance_atr_score: float
    has_fvg: bool
    has_bos: bool
    zone_tests: int
    is_broken: bool

    @property
    def is_fresh(self) -> bool:
        return not self.is_broken and self.zone_tests == 0

    def contains_price(self, price: float, tolerance: float = 0.0) -> bool:
        lo = min(self.proximal, self.distal) - tolerance
        hi = max(self.proximal, self.distal) + tolerance
        return lo <= price <= hi


def compute_atr_series(candles: List[Candle], period: int = 14) -> List[float]:
    n = len(candles)
    atr = [0.0] * n
    if n == 0:
        return atr
    trs = [0.0] * n
    trs[0] = max(0.0, candles[0].high - candles[0].low)
    for i in range(1, n):
        trs[i] = max(
            candles[i].high - candles[i].low,
            abs(candles[i].high - candles[i - 1].close),
            abs(candles[i].low - candles[i - 1].close),
        )
    running = 0.0
    for i in range(n):
        running += trs[i]
        if i < period:
            atr[i] = running / (i + 1)
        else:
            running -= trs[i - period]
            atr[i] = running / period
    return atr


def _is_base_candle(c: Candle, atr_val: float) -> bool:
    rng = max(1e-9, c.high - c.low)
    body = abs(c.close - c.open)
    return body <= 0.5 * rng or (atr_val > 0 and rng < 0.8 * atr_val)


class SupplyDemandEngine:
    """Deterministic closed-candle Supply & Demand detector."""

    def __init__(self, config: Optional[SupplyDemandConfig] = None) -> None:
        self.cfg = config or SupplyDemandConfig()

    def detect_zones(self, closed_candles: List[Candle]) -> List[SDZone]:
        candles = [c for c in closed_candles if c.is_closed]
        if len(candles) < 20:
            return []

        atr_series = compute_atr_series(candles, 14)
        zones: List[SDZone] = []

        for base_start in range(14, len(candles) - 2):
            atr_local = atr_series[base_start]
            if atr_local <= 0:
                continue

            for base_len in range(1, self.cfg.max_base_candles + 1):
                base_end = base_start + base_len - 1
                if base_end >= len(candles) - 1:
                    break

                if base_len > 1:
                    if not all(_is_base_candle(candles[k], atr_series[k] or atr_local) for k in range(base_start, base_end + 1)):
                        continue
                else:
                    b = candles[base_start]
                    nxt = candles[base_start + 1]
                    is_opposing = (nxt.close > nxt.open and b.close <= b.open) or (nxt.close < nxt.open and b.close >= b.open)
                    if not _is_base_candle(b, atr_local) and not is_opposing:
                        continue

                leg_start = base_end + 1
                max_leg_end = min(len(candles) - 1, leg_start + 2)
                bull_sum = 0.0
                bear_sum = 0.0
                leg_dir: Optional[str] = None
                leg_end = leg_start

                for j in range(leg_start, max_leg_end + 1):
                    body = candles[j].close - candles[j].open
                    if body > 0:
                        bull_sum += body
                    else:
                        bear_sum += abs(body)

                    if bull_sum / atr_local >= self.cfg.min_impulse_atr_mult and bull_sum > bear_sum * 2:
                        leg_dir = "DEMAND"
                        leg_end = j
                        break
                    if bear_sum / atr_local >= self.cfg.min_impulse_atr_mult and bear_sum > bull_sum * 2:
                        leg_dir = "SUPPLY"
                        leg_end = j
                        break

                if not leg_dir:
                    continue

                impulse_score = (bull_sum if leg_dir == "DEMAND" else bear_sum) / atr_local

                if leg_dir == "DEMAND":
                    proximal = max(max(candles[k].open, candles[k].close) for k in range(base_start, base_end + 1))
                    distal = min(candles[k].low for k in range(base_start, base_end + 1))
                else:
                    proximal = min(min(candles[k].open, candles[k].close) for k in range(base_start, base_end + 1))
                    distal = max(candles[k].high for k in range(base_start, base_end + 1))

                width = abs(proximal - distal)
                if width <= 0 or width > self.cfg.max_zone_width_atr_mult * atr_local:
                    continue

                leg_in_start = max(0, base_start - 3)
                leg_in_move = candles[base_start - 1].close - candles[leg_in_start].open
                if leg_dir == "DEMAND":
                    pattern = "DBR" if leg_in_move < 0 else "RBR"
                else:
                    pattern = "RBD" if leg_in_move > 0 else "DBD"

                # FVG check
                has_fvg = False
                for j in range(max(1, leg_start - 1), min(len(candles) - 2, leg_end + 1)):
                    if leg_dir == "DEMAND" and candles[j].high < candles[j + 2].low:
                        has_fvg = True
                        break
                    if leg_dir == "SUPPLY" and candles[j].low > candles[j + 2].high:
                        has_fvg = True
                        break

                # BOS check
                swing_lb = max(0, base_start - 10)
                prior_hi = max(candles[k].high for k in range(swing_lb, base_start))
                prior_lo = min(candles[k].low for k in range(swing_lb, base_start))
                has_bos = (
                    candles[leg_end].close > prior_hi
                    if leg_dir == "DEMAND"
                    else candles[leg_end].close < prior_lo
                )

                # Forward walk for freshness & invalidation (closed candles only)
                broken = False
                tests = 0
                inside_prev = False
                for f in range(leg_end + 1, len(candles)):
                    fb = candles[f]
                    if leg_dir == "DEMAND":
                        if fb.close < distal:
                            broken = True
                            break
                        touched = fb.low <= proximal and fb.high >= distal
                    else:
                        if fb.close > distal:
                            broken = True
                            break
                        touched = fb.high >= proximal and fb.low <= distal
                    if touched and not inside_prev:
                        tests += 1
                    inside_prev = touched

                if broken:
                    continue

                zones.append(
                    SDZone(
                        zone_id=f"{pattern}_{int(candles[base_start].timestamp)}",
                        side=leg_dir,
                        pattern=pattern,
                        proximal=round(proximal, 2),
                        distal=round(distal, 2),
                        created_at=candles[base_start].timestamp,
                        leg_out_time=candles[leg_start].timestamp,
                        imbalance_atr_score=round(impulse_score, 2),
                        has_fvg=has_fvg,
                        has_bos=has_bos,
                        zone_tests=tests,
                        is_broken=broken,
                    )
                )
                break

        return zones

    def filter_fresh_zones(self, zones: List[SDZone]) -> List[SDZone]:
        return [z for z in zones if not z.is_broken and z.zone_tests <= self.cfg.max_allowed_tests]
