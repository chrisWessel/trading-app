/**
 * State-Aware Scalp, Trend & Reversal Guardrails (`frontend/lib/botStateGuard.ts`).
 * Non-blocking timestamp & structure checks for XAUUSD and Forex.
 */

export type BotMode = 'SCALP' | 'TREND' | 'REVERSAL';

export interface BotGuardConfig {
  scalpTpUsd: number;
  scalpSlUsd: number;
  scalpWinCooldownSec: number;
  scalpLossCooldownSec: number;
  maxSpreadGold: number;
  maxSpreadForex: number;
  reversalPauseSec: number;
  maxReversalsPerTrendSl: number;
}

export const DEFAULT_BOT_GUARD_CONFIG: BotGuardConfig = {
  scalpTpUsd: 3.0,
  scalpSlUsd: 1.75,
  scalpWinCooldownSec: 30,
  scalpLossCooldownSec: 180,
  maxSpreadGold: 0.35, // $0.35 max spread on XAUUSD
  maxSpreadForex: 0.00035, // 3.5 pips max spread on Forex
  reversalPauseSec: 60,
  maxReversalsPerTrendSl: 1,
};

export interface BotGuardState {
  lastScalpCloseMs: number;
  lastScalpWasWin: boolean | null;
  lastScalpSide: 'BUY' | 'SELL' | null;
  lastScalpBarTs: number | null;
  lastScalpSwingRef: number | null;

  lastTrendSlMs: number;
  lastTrendSlSide: 'BUY' | 'SELL' | null;
  reversalAttemptsUsed: number;
  awaitingNewStructureReset: boolean;
}

export function createInitialBotGuardState(): BotGuardState {
  return {
    lastScalpCloseMs: 0,
    lastScalpWasWin: null,
    lastScalpSide: null,
    lastScalpBarTs: null,
    lastScalpSwingRef: null,
    lastTrendSlMs: 0,
    lastTrendSlSide: null,
    reversalAttemptsUsed: 0,
    awaitingNewStructureReset: false,
  };
}

export function checkSpreadOk(
  bid: number | undefined,
  ask: number | undefined,
  isGold: boolean,
  cfg: BotGuardConfig = DEFAULT_BOT_GUARD_CONFIG
): { ok: boolean; reason: string } {
  if (!bid || !ask || bid <= 0 || ask <= 0) {
    return { ok: true, reason: 'OK (no quote)' };
  }
  const spread = Number((ask - bid).toFixed(5));
  const maxSpread = isGold ? cfg.maxSpreadGold : cfg.maxSpreadForex;
  if (spread > maxSpread) {
    return {
      ok: false,
      reason: `SKIPPED: spread=${spread.toFixed(isGold ? 2 : 5)} > max=${maxSpread}`,
    };
  }
  return { ok: true, reason: 'OK' };
}

export function canEnterScalp(params: {
  cfg?: BotGuardConfig;
  state: BotGuardState;
  side: 'BUY' | 'SELL';
  isGold: boolean;
  bid?: number;
  ask?: number;
  latestClosedBarTs: number;
  currentSwingExtreme: number;
  nowMs?: number;
}): { allowed: boolean; reason: string } {
  const {
    cfg = DEFAULT_BOT_GUARD_CONFIG,
    state,
    side,
    isGold,
    bid,
    ask,
    latestClosedBarTs,
    currentSwingExtreme,
    nowMs = Date.now(),
  } = params;

  const spreadCheck = checkSpreadOk(bid, ask, isGold, cfg);
  if (!spreadCheck.ok) {
    return { allowed: false, reason: `[SCALP] ${spreadCheck.reason}` };
  }

  if (state.lastScalpCloseMs > 0) {
    const elapsedSec = (nowMs - state.lastScalpCloseMs) / 1000;
    if (state.lastScalpWasWin) {
      if (elapsedSec < cfg.scalpWinCooldownSec) {
        return {
          allowed: false,
          reason: `SKIPPED [SCALP]: win cooldown (${elapsedSec.toFixed(0)}s < ${cfg.scalpWinCooldownSec}s)`,
        };
      }
      if (state.lastScalpBarTs !== null && state.lastScalpBarTs === latestClosedBarTs) {
        return {
          allowed: false,
          reason: 'SKIPPED [SCALP]: waiting for new closed candle after TP',
        };
      }
    } else {
      if (elapsedSec < cfg.scalpLossCooldownSec) {
        return {
          allowed: false,
          reason: `SKIPPED [SCALP]: loss cooldown (${elapsedSec.toFixed(0)}s < ${cfg.scalpLossCooldownSec}s)`,
        };
      }
      if (state.lastScalpSide === side && state.lastScalpSwingRef !== null) {
        const movedFresh =
          side === 'BUY'
            ? currentSwingExtreme > state.lastScalpSwingRef
            : currentSwingExtreme < state.lastScalpSwingRef;
        if (!movedFresh) {
          return {
            allowed: false,
            reason: `SKIPPED [SCALP]: no fresh ${side} swing after loss`,
          };
        }
      }
    }
  }

  return { allowed: true, reason: 'ALLOWED [SCALP]' };
}

export function recordTradeClosed(params: {
  state: BotGuardState;
  mode: BotMode;
  side: 'BUY' | 'SELL';
  pnlUsd: number;
  closedBarTs: number | null;
  swingExtreme: number | null;
  nowMs?: number;
}): void {
  const { state, mode, side, pnlUsd, closedBarTs, swingExtreme, nowMs = Date.now() } = params;

  if (mode === 'SCALP') {
    state.lastScalpCloseMs = nowMs;
    state.lastScalpWasWin = pnlUsd >= 0;
    state.lastScalpSide = side;
    state.lastScalpBarTs = closedBarTs;
    state.lastScalpSwingRef = swingExtreme;
    // Clear any stale trend-reversal lock when trading in SCALP mode
    state.lastTrendSlSide = null;
    state.reversalAttemptsUsed = 0;
    state.awaitingNewStructureReset = false;
  } else if (mode === 'TREND' && pnlUsd < 0) {
    state.lastTrendSlMs = nowMs;
    state.lastTrendSlSide = side;
    state.reversalAttemptsUsed = 0;
    state.awaitingNewStructureReset = false;
  } else if (mode === 'REVERSAL') {
    // Reversal finished: clear lastTrendSlSide so normal TREND scanning resumes immediately
    state.lastTrendSlSide = null;
    state.reversalAttemptsUsed = 0;
    state.awaitingNewStructureReset = pnlUsd < 0;
  } else if (pnlUsd >= 0) {
    state.lastTrendSlSide = null;
    state.reversalAttemptsUsed = 0;
    state.awaitingNewStructureReset = false;
  }
}

export function canEnterReversal(params: {
  cfg?: BotGuardConfig;
  state: BotGuardState;
  isGold: boolean;
  bid?: number;
  ask?: number;
  liquiditySweepConfirmed: boolean;
  structureShiftConfirmed: boolean;
  nowMs?: number;
}): { allowed: boolean; reversalSide: 'BUY' | 'SELL' | null; reason: string } {
  const {
    cfg = DEFAULT_BOT_GUARD_CONFIG,
    state,
    isGold,
    bid,
    ask,
    liquiditySweepConfirmed,
    structureShiftConfirmed,
    nowMs = Date.now(),
  } = params;

  if (!state.lastTrendSlSide) {
    return { allowed: false, reversalSide: null, reason: 'SKIPPED [REVERSAL]: no prior trend SL' };
  }
  if (state.awaitingNewStructureReset) {
    return {
      allowed: false,
      reversalSide: null,
      reason: 'SKIPPED [REVERSAL]: locked after reversal SL; awaiting fresh structure',
    };
  }
  if (state.reversalAttemptsUsed >= cfg.maxReversalsPerTrendSl) {
    return {
      allowed: false,
      reversalSide: null,
      reason: `SKIPPED [REVERSAL]: cap reached (${state.reversalAttemptsUsed}/${cfg.maxReversalsPerTrendSl})`,
    };
  }

  const elapsedSec = (nowMs - state.lastTrendSlMs) / 1000;
  if (elapsedSec < cfg.reversalPauseSec) {
    return {
      allowed: false,
      reversalSide: null,
      reason: `SKIPPED [REVERSAL]: pause active (${elapsedSec.toFixed(0)}s < ${cfg.reversalPauseSec}s)`,
    };
  }

  const spreadCheck = checkSpreadOk(bid, ask, isGold, cfg);
  if (!spreadCheck.ok) {
    return { allowed: false, reversalSide: null, reason: `SKIPPED [REVERSAL]: ${spreadCheck.reason}` };
  }

  if (!liquiditySweepConfirmed || !structureShiftConfirmed) {
    return {
      allowed: false,
      reversalSide: null,
      reason: `SKIPPED [REVERSAL]: sweep=${liquiditySweepConfirmed}, shift=${structureShiftConfirmed}`,
    };
  }

  const reversalSide: 'BUY' | 'SELL' = state.lastTrendSlSide === 'BUY' ? 'SELL' : 'BUY';
  return { allowed: true, reversalSide, reason: `ALLOWED [REVERSAL -> ${reversalSide}]` };
}
