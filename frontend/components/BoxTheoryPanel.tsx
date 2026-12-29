'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createChart, ColorType, type IChartApi, type SeriesMarker, type Time } from 'lightweight-charts';
import { Box, ShieldAlert, Save, CheckCircle2, RefreshCw, Info } from 'lucide-react';
import { fetchBrowserLiveBars } from '@/lib/browserFallbackEngine';

export interface BoxChartLine {
  price: number;
  color: string;
  lineWidth?: 1 | 2 | 3 | 4;
  lineStyle?: 0 | 1 | 2 | 3 | 4;
  title: string;
}

type BoxFocusView = 'ALL' | 'PDH_SELL' | 'PDL_BUY' | 'MID_DEADZONE';
type BoxAnchorTf = '1d' | '4h' | '1h';

interface BoxTheoryPanelProps {
  symbol: string;
  timeframe: string;
  onPublishOverlay?: (lines: BoxChartLine[]) => void;
}

interface BoxMetrics {
  pdh: number;
  pdl: number;
  midline: number;
  boxHeight: number;
  topEdgeLow: number;
  bottomEdgeHigh: number;
  deadzoneHigh: number;
  deadzoneLow: number;
  liveClose: number;
  zone: 'TOP' | 'MID_DEADZONE' | 'BOTTOM';
  upperWickRatio: number;
  lowerWickRatio: number;
  activeSetup: 'BOX_SELL_PDH' | 'BOX_BUY_PDL' | 'NO_TRADE (MIDLINE)' | 'FLAT';
  candles: Array<{ time: number; open: number; high: number; low: number; close: number }>;
  pdhBarTime?: number;
  pdlBarTime?: number;
  wickMarkers: SeriesMarker<Time>[];
}

const FOCUS_EXPLANATIONS: Record<
  BoxFocusView,
  { title: string; summary: string; rules: string[]; avoid: string }
> = {
  ALL: {
    title: 'Full Daily Box Structure (PDH → Midline → PDL)',
    summary:
      'Price spends most of the day rotating inside the Previous Day High (PDH) and Previous Day Low (PDL) box. Best trades happen ONLY at the top or bottom edges—never in the middle.',
    rules: [
      'PDH (Red Line) = Yesterday’s highest price (Institutional Sell Liquidity).',
      'PDL (Green Line) = Yesterday’s lowest price (Institutional Buy Liquidity).',
      'Midline (Yellow Line) = 50% Fair Value — primary Take Profit 1 (TP1) for edge trades.',
    ],
    avoid: 'Do NOT open new trades inside the shaded yellow Midline Deadzone—R:R is poor and chop is highest.',
  },
  PDH_SELL: {
    title: '🔴 PDH Sweep & "John Wick" Rejection (SELL Setup)',
    summary:
      'Price pokes above or tests PDH to sweep buy-stop liquidity, then leaves a long upper rejection wick and closes back INSIDE the box.',
    rules: [
      'Entry: On candle close back below PDH with upper wick ≥ 50% of candle range.',
      'Hard Stop Loss: Just above the rejection wick high + ATR buffer.',
      'TP1: Midline (50% of box) | TP2: PDL (bottom of box).',
    ],
    avoid: 'Do NOT sell if the candle closes cleanly ABOVE PDH with a full body—that is a breakout, not a rejection.',
  },
  PDL_BUY: {
    title: '🟢 PDL Sweep & "John Wick" Rejection (BUY Setup)',
    summary:
      'Price dips below or tests PDL to sweep sell-stop liquidity, then leaves a long lower rejection wick and closes back INSIDE the box.',
    rules: [
      'Entry: On candle close back above PDL with lower wick ≥ 50% of candle range.',
      'Hard Stop Loss: Just below the rejection wick low - ATR buffer.',
      'TP1: Midline (50% of box) | TP2: PDH (top of box).',
    ],
    avoid: 'Do NOT buy if the candle closes cleanly BELOW PDL with a full red body.',
  },
  MID_DEADZONE: {
    title: '🟡 Midline Stay-Out Deadzone (NO_TRADE Zone)',
    summary:
      'The center ±18% around the 50% Midline is where institutions trap impatient traders. Let price come to PDH or PDL.',
    rules: [
      'Status flips to NO_TRADE (MIDLINE) whenever price closes inside this zone.',
      'Use the Midline ONLY as TP1 to bank profits from PDH/PDL edge entries.',
    ],
    avoid: 'Never chase mid-box candles. Wait for an edge sweep at PDH or PDL.',
  },
};

export default function BoxTheoryPanel({ symbol, timeframe, onPublishOverlay }: BoxTheoryPanelProps) {
  const [enabled, setEnabled] = useState<boolean>(true);
  const [modeRoute, setModeRoute] = useState<'A' | 'B'>('A');
  const [focusView, setFocusView] = useState<BoxFocusView>('ALL');
  const [boxAnchor, setBoxAnchor] = useState<BoxAnchorTf>('1d');
  const [metrics, setMetrics] = useState<BoxMetrics | null>(null);
  const [noteText, setNoteText] = useState<string>('');
  const [saveMsg, setSaveMsg] = useState<string>('');
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const fixedBoxCacheRef = useRef<{ key: string; pdh: number; pdl: number } | null>(null);

  const precision = useMemo(() => {
    const s = symbol.toUpperCase();
    if (s.includes('JPY')) return 3;
    if (s.includes('XAU') || s.includes('GOLD') || s.includes('BTC')) return 2;
    return 5;
  }, [symbol]);

  const computeAndLoad = async () => {
    try {
      const { bars } = await fetchBrowserLiveBars(symbol, timeframe, 120);
      if (bars.length >= 20) {
        const closed = bars.slice(0, -1);

        // Lock PDH/PDL from the completed previous anchor candle (1D / 4H / 1H) so figures NEVER fluctuate!
        const lastBarTime = Number((closed[closed.length - 1] as any).time);
        const utcDay = new Date(lastBarTime * 1000).toISOString().slice(0, 10);
        const cacheKey = `${symbol}_${boxAnchor}_${utcDay}`;
        let pdh = -Infinity;
        let pdl = Infinity;

        if (boxAnchor === '1d' && fixedBoxCacheRef.current?.key === cacheKey) {
          pdh = fixedBoxCacheRef.current.pdh;
          pdl = fixedBoxCacheRef.current.pdl;
        } else {
          const { bars: anchorBars } = await fetchBrowserLiveBars(symbol, boxAnchor, 10);
          if (anchorBars.length >= 2) {
            const prevAnchor: any = anchorBars[anchorBars.length - 2];
            pdh = Number(prevAnchor.high);
            pdl = Number(prevAnchor.low);
            fixedBoxCacheRef.current = { key: cacheKey, pdh, pdl };
          } else {
            const prevDayBars = closed.filter(
              (b: any) => new Date(Number(b.time) * 1000).toISOString().slice(0, 10) < utcDay
            );
            const sourceWindow = prevDayBars.length >= 3 ? prevDayBars : closed.slice(0, Math.floor(closed.length * 0.5));
            for (const b of sourceWindow as any[]) {
              pdh = Math.max(pdh, Number(b.high));
              pdl = Math.min(pdl, Number(b.low));
            }
          }
        }

        const boxHeight = Math.max(1e-6, pdh - pdl);
        const midline = (pdh + pdl) / 2;
        const topEdgeLow = pdh - boxHeight * 0.22;
        const bottomEdgeHigh = pdl + boxHeight * 0.22;
        const deadzoneHigh = midline + boxHeight * 0.18;
        const deadzoneLow = midline - boxHeight * 0.18;

        const lastClosed: any = closed[closed.length - 1];
        const liveClose = Number(lastClosed.close);
        const hi = Number(lastClosed.high);
        const lo = Number(lastClosed.low);
        const op = Number(lastClosed.open);
        const rng = Math.max(1e-9, hi - lo);
        const upperWickRatio = (hi - Math.max(op, liveClose)) / rng;
        const lowerWickRatio = (Math.min(op, liveClose) - lo) / rng;

        let zone: BoxMetrics['zone'] = 'MID_DEADZONE';
        if (liveClose >= deadzoneLow && liveClose <= deadzoneHigh) zone = 'MID_DEADZONE';
        else if (liveClose >= topEdgeLow) zone = 'TOP';
        else if (liveClose <= bottomEdgeHigh) zone = 'BOTTOM';

        let activeSetup: BoxMetrics['activeSetup'] = 'FLAT';
        if (zone === 'MID_DEADZONE') {
          activeSetup = 'NO_TRADE (MIDLINE)';
        } else if (
          zone === 'TOP' &&
          hi >= pdh - boxHeight * 0.05 &&
          liveClose < pdh &&
          upperWickRatio >= 0.5 &&
          liveClose <= op
        ) {
          activeSetup = 'BOX_SELL_PDH';
        } else if (
          zone === 'BOTTOM' &&
          lo <= pdl + boxHeight * 0.05 &&
          liveClose > pdl &&
          lowerWickRatio >= 0.5 &&
          liveClose >= op
        ) {
          activeSetup = 'BOX_BUY_PDL';
        }

        // Scan recent closed bars for John Wick rejection markers on the chart
        const wickMarkers: SeriesMarker<Time>[] = [];
        for (const b of closed as any[]) {
          const bh = Number(b.high);
          const bl = Number(b.low);
          const bo = Number(b.open);
          const bc = Number(b.close);
          const br = Math.max(1e-9, bh - bl);
          const uw = (bh - Math.max(bo, bc)) / br;
          const lw = (Math.min(bo, bc) - bl) / br;
          if (bh >= topEdgeLow && bc < pdh && uw >= 0.5 && bc <= bo) {
            wickMarkers.push({
              time: Number(b.time) as Time,
              position: 'aboveBar',
              color: '#f43f5e',
              shape: 'arrowDown',
              text: `SELL WICK (${Math.round(uw * 100)}%)`,
            });
          } else if (bl <= bottomEdgeHigh && bc > pdl && lw >= 0.5 && bc >= bo) {
            wickMarkers.push({
              time: Number(b.time) as Time,
              position: 'belowBar',
              color: '#10b981',
              shape: 'arrowUp',
              text: `BUY WICK (${Math.round(lw * 100)}%)`,
            });
          }
        }

        wickMarkers.sort((a, b) => Number(a.time) - Number(b.time));

        const next: BoxMetrics = {
          pdh,
          pdl,
          midline,
          boxHeight,
          topEdgeLow,
          bottomEdgeHigh,
          deadzoneHigh,
          deadzoneLow,
          liveClose,
          zone,
          upperWickRatio,
          lowerWickRatio,
          activeSetup,
          candles: closed.map((b: any) => ({
            time: Number(b.time),
            open: Number(b.open),
            high: Number(b.high),
            low: Number(b.low),
            close: Number(b.close),
          })),
          wickMarkers,
        };
        setMetrics(next);

        if (onPublishOverlay) {
          onPublishOverlay([
            { price: pdh, color: '#f43f5e', lineWidth: 2, lineStyle: 0, title: '📦 PDH (SELL BOX TOP)' },
            { price: midline, color: '#eab308', lineWidth: 2, lineStyle: 2, title: '📦 MIDLINE (TP1)' },
            { price: pdl, color: '#10b981', lineWidth: 2, lineStyle: 0, title: '📦 PDL (BUY BOX BOTTOM)' },
          ]);
        }
      }

      const res = await fetch('/api/academy', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        const boxNote = (data.notes || []).find((n: any) => n.ref_id === 'box_theory');
        if (boxNote && !noteText) setNoteText(boxNote.markdown_body || '');
      }
    } catch {}
  };

  useEffect(() => {
    computeAndLoad();
    const id = setInterval(computeAndLoad, 15000);
    return () => clearInterval(id);
  }, [symbol, timeframe, boxAnchor]);

  // Render crisp Lightweight Charts Box Plot with marked levels & John Wick markers
  useEffect(() => {
    if (!chartContainerRef.current || !metrics?.candles.length) return;
    const chart: IChartApi = createChart(chartContainerRef.current, {
      layout: { background: { type: ColorType.Solid, color: '#020617' }, textColor: '#cbd5e1' },
      grid: { vertLines: { color: '#1e293b' }, horzLines: { color: '#1e293b' } },
      width: chartContainerRef.current.clientWidth,
      height: 440,
      timeScale: { timeVisible: true, secondsVisible: false },
    });

    const series = chart.addCandlestickSeries({
      upColor: '#22c55e',
      downColor: '#ef4444',
      borderVisible: false,
      wickUpColor: '#22c55e',
      wickDownColor: '#ef4444',
    });
    series.setData(
      metrics.candles.map((c) => ({
        time: c.time as Time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      }))
    );
    series.setMarkers(metrics.wickMarkers);

    // Draw Box lines dynamically based on selected focusView
    if (focusView === 'ALL' || focusView === 'PDH_SELL') {
      series.createPriceLine({
        price: metrics.pdh,
        color: '#f43f5e',
        lineWidth: 2,
        lineStyle: 0,
        axisLabelVisible: true,
        title: `🔴 PDH SELL TOP ($${metrics.pdh.toFixed(precision)})`,
      });
      series.createPriceLine({
        price: metrics.topEdgeLow,
        color: '#fb7185',
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
        title: 'SELL ZONE FLOOR',
      });
    }

    if (focusView === 'ALL' || focusView === 'MID_DEADZONE') {
      series.createPriceLine({
        price: metrics.deadzoneHigh,
        color: '#f59e0b',
        lineWidth: 1,
        lineStyle: 3,
        axisLabelVisible: true,
        title: '⚠️ STAY OUT TOP',
      });
      series.createPriceLine({
        price: metrics.midline,
        color: '#eab308',
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: `🟡 MIDLINE 50% / TP1 ($${metrics.midline.toFixed(precision)})`,
      });
      series.createPriceLine({
        price: metrics.deadzoneLow,
        color: '#f59e0b',
        lineWidth: 1,
        lineStyle: 3,
        axisLabelVisible: true,
        title: '⚠️ STAY OUT BOTTOM',
      });
    }

    if (focusView === 'ALL' || focusView === 'PDL_BUY') {
      series.createPriceLine({
        price: metrics.bottomEdgeHigh,
        color: '#34d399',
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
        title: 'BUY ZONE CEILING',
      });
      series.createPriceLine({
        price: metrics.pdl,
        color: '#10b981',
        lineWidth: 2,
        lineStyle: 0,
        axisLabelVisible: true,
        title: `🟢 PDL BUY BOTTOM ($${metrics.pdl.toFixed(precision)})`,
      });
    }

    chart.timeScale().fitContent();

    const handleResize = () => {
      if (chartContainerRef.current) {
        chart.applyOptions({ width: chartContainerRef.current.clientWidth });
      }
    };
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      chart.remove();
    };
  }, [metrics, focusView, precision]);

  const handleSaveNote = async () => {
    setSaveMsg('Saving...');
    try {
      const res = await fetch('/api/academy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ref_type: 'lesson',
          ref_id: 'box_theory',
          markdown_body: noteText,
          market_state: metrics?.zone || '',
        }),
      });
      if (res.ok) {
        setSaveMsg('Saved!');
        setTimeout(() => setSaveMsg(''), 2000);
      }
    } catch {
      setSaveMsg('Failed');
    }
  };

  const activeExplanation = FOCUS_EXPLANATIONS[focusView];

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-4">
      {/* Header + Quick Toggles */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
        <div className="flex items-center gap-2">
          <Box className="w-5 h-5 text-amber-400" />
          <div>
            <h3 className="text-sm font-black text-white">📦 Box Theory (PDH / PDL / Midline)</h3>
            <p className="text-[11px] text-slate-400">
              Select any Box Setup below to highlight its exact lines on the chart &amp; read the execution rules.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs font-mono">
          <select
            aria-label="Box Anchor Timeframe"
            value={boxAnchor}
            onChange={(e) => {
              fixedBoxCacheRef.current = null;
              setBoxAnchor(e.target.value as BoxAnchorTf);
            }}
            className="px-2 py-1 rounded-lg font-bold bg-slate-950 text-amber-300 border border-amber-500/40"
            title="Select which completed candle defines the fixed Box (Daily PDH/PDL, 4H, or 1H)"
          >
            <option value="1d">Daily Box (PDH/PDL)</option>
            <option value="4h">4H Box (Prev 4H)</option>
            <option value="1h">1H Box (Prev 1H)</option>
          </select>
          <button
            type="button"
            onClick={() => setEnabled((v) => !v)}
            className={`px-2.5 py-1 rounded-lg font-bold border ${
              enabled
                ? 'bg-emerald-950/70 text-emerald-300 border-emerald-500/50'
                : 'bg-slate-950 text-slate-400 border-slate-700'
            }`}
          >
            {enabled ? 'ENABLED' : 'PAUSED'}
          </button>
          <button
            type="button"
            onClick={() => setModeRoute((m) => (m === 'A' ? 'B' : 'A'))}
            className="px-2.5 py-1 rounded-lg font-bold bg-indigo-950/70 text-indigo-300 border border-indigo-500/50"
          >
            Route: Mode {modeRoute}
          </button>
          <button
            type="button"
            onClick={computeAndLoad}
            className="p-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-300 hover:text-white"
            title="Refresh Box Levels"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Interactive Selector Buttons */}
      <div className="flex flex-wrap gap-2 text-xs font-bold">
        {[
          { id: 'ALL', label: '📦 Full Box (PDH + Mid + PDL)' },
          { id: 'PDH_SELL', label: '🔴 PDH Sweep & John Wick (SELL)' },
          { id: 'PDL_BUY', label: '🟢 PDL Sweep & John Wick (BUY)' },
          { id: 'MID_DEADZONE', label: '🟡 Midline Stay-Out Deadzone' },
        ].map((btn) => (
          <button
            key={btn.id}
            type="button"
            onClick={() => setFocusView(btn.id as BoxFocusView)}
            className={`px-3 py-1.5 rounded-lg border transition ${
              focusView === btn.id
                ? 'bg-indigo-600 text-white border-indigo-400 shadow'
                : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
            }`}
          >
            {btn.label}
          </button>
        ))}
      </div>

      {/* Marked Interactive Chart */}
      <div className="relative w-full rounded-xl overflow-hidden border border-slate-800 bg-slate-950">
        <div ref={chartContainerRef} className="w-full h-[440px]" />
      </div>

      {/* Live Box Levels & Signal Feed */}
      {metrics && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 font-mono text-xs">
            <button
              type="button"
              onClick={() => setFocusView('PDH_SELL')}
              className="text-left bg-rose-950/35 hover:bg-rose-950/55 border border-rose-500/40 rounded-lg p-3 transition"
            >
              <div className="text-[10px] text-rose-300 font-sans font-bold uppercase">PDH SELL EDGE ZONE</div>
              <div className="text-base font-black text-white">${metrics.pdh.toFixed(precision)}</div>
              <div className="text-[10px] text-rose-200/80">
                Band: ${metrics.topEdgeLow.toFixed(precision)} – ${metrics.pdh.toFixed(precision)}
              </div>
              <div className="text-[10px] text-slate-300 mt-1">
                Dist to PDH: {(metrics.pdh - metrics.liveClose).toFixed(precision)}
              </div>
            </button>

            <button
              type="button"
              onClick={() => setFocusView('MID_DEADZONE')}
              className="text-left bg-amber-950/35 hover:bg-amber-950/55 border border-amber-500/40 rounded-lg p-3 transition"
            >
              <div className="text-[10px] text-amber-300 font-sans font-bold uppercase">MIDLINE STAY OUT DEADZONE</div>
              <div className="text-base font-black text-amber-300">${metrics.midline.toFixed(precision)}</div>
              <div className="text-[10px] text-amber-200/80">
                Deadzone: ${metrics.deadzoneLow.toFixed(precision)} – ${metrics.deadzoneHigh.toFixed(precision)}
              </div>
              <div className="text-[10px] text-slate-300 mt-1">
                Dist to Mid: {(metrics.liveClose - metrics.midline).toFixed(precision)}
              </div>
            </button>

            <button
              type="button"
              onClick={() => setFocusView('PDL_BUY')}
              className="text-left bg-emerald-950/35 hover:bg-emerald-950/55 border border-emerald-500/40 rounded-lg p-3 transition"
            >
              <div className="text-[10px] text-emerald-300 font-sans font-bold uppercase">PDL BUY EDGE ZONE</div>
              <div className="text-base font-black text-white">${metrics.pdl.toFixed(precision)}</div>
              <div className="text-[10px] text-emerald-200/80">
                Band: ${metrics.pdl.toFixed(precision)} – ${metrics.bottomEdgeHigh.toFixed(precision)}
              </div>
              <div className="text-[10px] text-slate-300 mt-1">
                Dist to PDL: {(metrics.liveClose - metrics.pdl).toFixed(precision)}
              </div>
            </button>
          </div>

          <div
            className={`rounded-lg border px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs font-mono ${
              metrics.activeSetup === 'BOX_BUY_PDL'
                ? 'bg-emerald-950/50 border-emerald-500 text-emerald-200'
                : metrics.activeSetup === 'BOX_SELL_PDH'
                ? 'bg-rose-950/50 border-rose-500 text-rose-200'
                : metrics.activeSetup === 'NO_TRADE (MIDLINE)'
                ? 'bg-amber-950/50 border-amber-500 text-amber-200'
                : 'bg-slate-950 border-slate-800 text-slate-300'
            }`}
          >
            <div className="flex items-center gap-2 font-black">
              {metrics.activeSetup === 'NO_TRADE (MIDLINE)' ? (
                <ShieldAlert className="w-4 h-4 text-amber-400" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              )}
              <span>Live Signal: {metrics.activeSetup}</span>
            </div>
            <span>
              Zone: {metrics.zone} · Upper Wick: {Math.round(metrics.upperWickRatio * 100)}% · Lower Wick:{' '}
              {Math.round(metrics.lowerWickRatio * 100)}%
            </span>
          </div>
        </>
      )}

      {/* Selected Setup Explanation & Rules Below Chart */}
      <div className="bg-slate-950 border border-indigo-500/40 rounded-xl p-4 space-y-2.5">
        <div className="flex items-center gap-2 text-sm font-black text-white">
          <Info className="w-4 h-4 text-indigo-400" />
          <span>{activeExplanation.title}</span>
        </div>
        <p className="text-xs text-slate-300 leading-relaxed">{activeExplanation.summary}</p>
        <ul className="list-disc list-inside text-xs text-emerald-200/90 space-y-1">
          {activeExplanation.rules.map((r, idx) => (
            <li key={idx}>{r}</li>
          ))}
        </ul>
        <div className="bg-rose-950/35 border border-rose-500/30 rounded-lg p-2.5 text-xs text-rose-200">
          <strong>When NOT to Trade:</strong> {activeExplanation.avoid}
        </div>
      </div>

      {/* Persistent Markdown Notes */}
      <div className="space-y-2 border-t border-slate-800 pt-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-bold text-slate-300">Your Box Theory Notes (Saved)</span>
          <span className="text-xs text-emerald-400">{saveMsg}</span>
        </div>
        <textarea
          rows={3}
          value={noteText}
          onChange={(e) => setNoteText(e.target.value)}
          placeholder="Record PDH/PDL John Wick observations and Midline discipline notes..."
          className="w-full bg-slate-950 border border-slate-800 rounded-lg p-2.5 text-xs text-white font-mono"
        />
        <button
          type="button"
          onClick={handleSaveNote}
          className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-bold rounded-lg inline-flex items-center gap-1.5"
        >
          <Save className="w-3.5 h-3.5" />
          <span>Save Box Note</span>
        </button>
      </div>
    </div>
  );
}
