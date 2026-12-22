/**
 * Institutional Supply & Demand Zone Engine (`frontend/lib/supplyDemandEngine.ts`).
 *
 * Implements objective, non-lagging zone mapping:
 *  1. 4 Patterns: Demand (DBR, RBR) & Supply (RBD, DBD) via Leg-In -> Base (1-6 candles) -> Leg-Out.
 *  2. Refined (Body-to-Wick) Proximal & Distal boundaries.
 *  3. Objective filters:
 *     - Explosive Departure (>= 1.5x-2.0x ATR(14) within 1-3 candles + FVG check)
 *     - Short Time at Base (1-6 candles)
 *     - Break of Structure (BOS) past prior minor swing high/low
 *     - Zone Width Check (|Proximal - Distal| <= 1.5 * ATR(14))
 *     - Freshness (0 touches = FRESH, 1 = TESTED, 2+ = WEAK) & Invalidation (candle close beyond Distal)
 */

export type ZoneSide = 'DEMAND' | 'SUPPLY';
export type ZonePattern = 'DBR' | 'RBR' | 'RBD' | 'DBD';
export type ZoneFreshness = 'FRESH' | 'TESTED_1X' | 'WEAK';

export interface SDBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

export interface SupplyDemandZone {
  id: string;
  side: ZoneSide;
  pattern: ZonePattern;
  proximal: number;
  distal: number;
  baseStartTime: number;
  baseEndTime: number;
  legOutTime: number;
  baseCount: number;
  impulseAtrMultiple: number;
  hasFvg: boolean;
  hasBos: boolean;
  touches: number;
  freshness: ZoneFreshness;
  strengthScore: number;
  priceInside: boolean;
}

export interface SupplyDemandResult {
  atr14: number;
  demandZones: SupplyDemandZone[];
  supplyZones: SupplyDemandZone[];
  allActiveZones: SupplyDemandZone[];
}

export function computeAtr14(bars: SDBar[]): number[] {
  const n = bars.length;
  const atr = new Array<number>(n).fill(0);
  if (n === 0) return atr;

  const tr = new Array<number>(n).fill(0);
  tr[0] = Math.max(0, bars[0].high - bars[0].low);
  for (let i = 1; i < n; i++) {
    const hl = bars[i].high - bars[i].low;
    const hc = Math.abs(bars[i].high - bars[i - 1].close);
    const lc = Math.abs(bars[i].low - bars[i - 1].close);
    tr[i] = Math.max(hl, hc, lc);
  }

  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += tr[i];
    if (i < 14) {
      atr[i] = sum / (i + 1);
    } else {
      sum -= tr[i - 14];
      atr[i] = sum / 14;
    }
  }
  return atr;
}

function isBaseCandle(b: SDBar, atrVal: number): boolean {
  const range = Math.max(1e-9, b.high - b.low);
  const body = Math.abs(b.close - b.open);
  return body <= 0.5 * range || (atrVal > 0 && range < 0.8 * atrVal);
}

export function detectSupplyDemandZones(bars: SDBar[]): SupplyDemandResult {
  if (!bars || bars.length < 20) {
    return { atr14: 0, demandZones: [], supplyZones: [], allActiveZones: [] };
  }

  const atrArr = computeAtr14(bars);
  const latestAtr = atrArr[bars.length - 1] || 0;
  const latestClose = bars[bars.length - 1].close;
  const candidates: SupplyDemandZone[] = [];

  // Scan from index 14 up to bars.length - 3 so there's room for Leg-In, Base, and Leg-Out
  for (let baseStart = 14; baseStart <= bars.length - 3; baseStart++) {
    const atrLocal = atrArr[baseStart] || latestAtr;
    if (atrLocal <= 0) continue;

    // Allow 1 to 5 base candles (max 6)
    for (let baseLen = 1; baseLen <= 5; baseLen++) {
      const baseEnd = baseStart + baseLen - 1;
      if (baseEnd >= bars.length - 2) break;

      // Verify base candle rule:
      // Single opposing candle before impulse OR small-body/indecision base candles
      let baseValid = true;
      if (baseLen > 1) {
        for (let k = baseStart; k <= baseEnd; k++) {
          if (!isBaseCandle(bars[k], atrArr[k] || atrLocal)) {
            baseValid = false;
            break;
          }
        }
      } else {
        // Single-candle base: either small indecision candle or opposing candle
        const b = bars[baseStart];
        const next = bars[baseStart + 1];
        const nextBull = next.close > next.open;
        const nextBear = next.close < next.open;
        const isOpposing =
          (nextBull && b.close <= b.open) || (nextBear && b.close >= b.open);
        if (!isBaseCandle(b, atrLocal) && !isOpposing) {
          baseValid = false;
        }
      }
      if (!baseValid) continue;

      // Check Leg-Out impulse over next 1..3 candles
      const legStart = baseEnd + 1;
      const maxLegEnd = Math.min(bars.length - 1, legStart + 2);

      let bullBodySum = 0;
      let bearBodySum = 0;
      let legEndIdx = legStart;
      let legDir: ZoneSide | null = null;

      for (let j = legStart; j <= maxLegEnd; j++) {
        const c = bars[j];
        const body = c.close - c.open;
        if (body > 0) bullBodySum += body;
        else bearBodySum += Math.abs(body);

        const bullMult = bullBodySum / atrLocal;
        const bearMult = bearBodySum / atrLocal;

        if (bullMult >= 1.5 && bullBodySum > bearBodySum * 2) {
          legDir = 'DEMAND';
          legEndIdx = j;
          break;
        }
        if (bearMult >= 1.5 && bearBodySum > bullBodySum * 2) {
          legDir = 'SUPPLY';
          legEndIdx = j;
          break;
        }
      }

      if (!legDir) continue;

      const impulseMult =
        legDir === 'DEMAND' ? bullBodySum / atrLocal : bearBodySum / atrLocal;

      // Refined (Body-to-Wick) Proximal & Distal boundaries across base candles
      let proximal = legDir === 'DEMAND' ? -Infinity : Infinity;
      let distal = legDir === 'DEMAND' ? Infinity : -Infinity;
      for (let k = baseStart; k <= baseEnd; k++) {
        const b = bars[k];
        if (legDir === 'DEMAND') {
          proximal = Math.max(proximal, b.open, b.close);
          distal = Math.min(distal, b.low);
        } else {
          proximal = Math.min(proximal, b.open, b.close);
          distal = Math.max(distal, b.high);
        }
      }

      const zoneWidth = Math.abs(proximal - distal);
      // Zone width check (Risk control): ignore abnormally wide zones (> 1.5 * ATR)
      if (zoneWidth <= 0 || zoneWidth > 1.5 * atrLocal) continue;

      // Determine Leg-In direction (3 candles prior to base) for DBR/RBR/RBD/DBD
      const legInStart = Math.max(0, baseStart - 3);
      const legInMove = bars[baseStart - 1].close - bars[legInStart].open;
      const pattern: ZonePattern =
        legDir === 'DEMAND'
          ? legInMove < 0
            ? 'DBR'
            : 'RBR'
          : legInMove > 0
            ? 'RBD'
            : 'DBD';

      // Fair Value Gap (FVG) check around leg-out
      let hasFvg = false;
      for (let j = Math.max(1, legStart - 1); j <= Math.min(bars.length - 3, legEndIdx); j++) {
        if (legDir === 'DEMAND' && bars[j].high < bars[j + 2].low) {
          hasFvg = true;
          break;
        }
        if (legDir === 'SUPPLY' && bars[j].low > bars[j + 2].high) {
          hasFvg = true;
          break;
        }
      }

      // Break of Structure (BOS) check against recent 10-bar minor swing prior to base
      const swingLookbackStart = Math.max(0, baseStart - 10);
      let priorSwingHigh = -Infinity;
      let priorSwingLow = Infinity;
      for (let k = swingLookbackStart; k < baseStart; k++) {
        priorSwingHigh = Math.max(priorSwingHigh, bars[k].high);
        priorSwingLow = Math.min(priorSwingLow, bars[k].low);
      }
      const legOutClose = bars[legEndIdx].close;
      const hasBos =
        legDir === 'DEMAND'
          ? legOutClose > priorSwingHigh
          : legOutClose < priorSwingLow;

      // Walk forward after leg-out to check Invalidation (close beyond distal) and Freshness (touches)
      let broken = false;
      let touches = 0;
      let insidePrev = false;

      for (let f = legEndIdx + 1; f < bars.length; f++) {
        const fb = bars[f];
        if (legDir === 'DEMAND') {
          if (fb.close < distal) {
            broken = true;
            break;
          }
          const touched = fb.low <= proximal && fb.high >= distal;
          if (touched && !insidePrev) touches += 1;
          insidePrev = touched;
        } else {
          if (fb.close > distal) {
            broken = true;
            break;
          }
          const touched = fb.high >= proximal && fb.low <= distal;
          if (touched && !insidePrev) touches += 1;
          insidePrev = touched;
        }
      }

      if (broken) continue;

      const freshness: ZoneFreshness =
        touches === 0 ? 'FRESH' : touches === 1 ? 'TESTED_1X' : 'WEAK';

      // Strength Score (0-100)
      let score = 55;
      if (impulseMult >= 2.0) score += 15;
      else score += 8;
      if (hasFvg) score += 10;
      if (hasBos) score += 10;
      if (baseLen <= 3) score += 5;
      if (freshness === 'FRESH') score += 5;
      else if (freshness === 'WEAK') score -= 15;
      score = Math.min(99, Math.max(40, score));

      const priceInside =
        legDir === 'DEMAND'
          ? latestClose <= proximal && latestClose >= distal
          : latestClose >= proximal && latestClose <= distal;

      candidates.push({
        id: `${pattern}_${bars[baseStart].time}`,
        side: legDir,
        pattern,
        proximal,
        distal,
        baseStartTime: bars[baseStart].time,
        baseEndTime: bars[baseEnd].time,
        legOutTime: bars[legStart].time,
        baseCount: baseLen,
        impulseAtrMultiple: Number(impulseMult.toFixed(2)),
        hasFvg,
        hasBos,
        touches,
        freshness,
        strengthScore: score,
        priceInside,
      });

      // Skip overlapping base lengths once a valid zone is found at baseStart
      break;
    }
  }

  // Deduplicate overlapping zones on the same side (keep highest score / freshest)
  const dedupe = (list: SupplyDemandZone[], side: ZoneSide) => {
    const filtered = list
      .filter((z) => z.side === side)
      .sort((a, b) => b.strengthScore - a.strengthScore || b.legOutTime - a.legOutTime);
    const kept: SupplyDemandZone[] = [];
    for (const z of filtered) {
      const overlaps = kept.some(
        (k) => Math.max(k.distal < k.proximal ? k.distal : k.proximal, z.distal < z.proximal ? z.distal : z.proximal) <=
               Math.min(k.distal > k.proximal ? k.distal : k.proximal, z.distal > z.proximal ? z.distal : z.proximal)
      );
      if (!overlaps) kept.push(z);
      if (kept.length >= 3) break;
    }
    return kept;
  };

  const demandZones = dedupe(candidates, 'DEMAND');
  const supplyZones = dedupe(candidates, 'SUPPLY');

  return {
    atr14: latestAtr,
    demandZones,
    supplyZones,
    allActiveZones: [...demandZones, ...supplyZones],
  };
}
