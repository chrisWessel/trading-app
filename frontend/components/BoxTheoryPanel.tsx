'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createChart, ColorType, type IChartApi, type Time } from 'lightweight-charts';
import { Box, ShieldAlert, Save, CheckCircle2, RefreshCw } from 'lucide-react';
import { fetchBrowserLiveBars } from '@/lib/browserFallbackEngine';

export interface BoxChartLine {
  price: number;
  color: string;
  lineWidth?: 1 | 2 | 3 | 4;
  lineStyle?: 0 | 1 | 2 | 3 | 4;
  title: string;
}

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
}

export default function BoxTheoryPanel({ symbol, timeframe, onPublishOverlay }: BoxTheoryPanelProps) {
  const [enabled, setEnabled] = useState<boolean>(true);
  const [modeRoute, setModeRoute] = useState<'A' | 'B'>('A');
  const [metrics, setMetrics] = useState<BoxMetrics | null>(null);
  const [snapshots, setSnapshots] = useState<any[]>([]);
  const [noteText, setNoteText] = useState<string>('');
  const [saveMsg, setSaveMsg] = useState<string>('');
  const replayRef = useRef<HTMLDivElement>(null);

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
        // Closed bars only (exclude latest forming bar)
        const closed = bars.slice(0, -1);
        const half = Math.max(10, Math.floor(closed.length * 0.5));
        const prevWindow = closed.slice(0, half);
        const pdh = Math.max(...prevWindow.map((b: any) => Number(b.high)));
        const pdl = Math.min(...prevWindow.map((b: any) => Number(b.low)));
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
        } else if (zone === 'TOP' && hi >= pdh - boxHeight * 0.05 && liveClose < pdh && upperWickRatio >= 0.5 && liveClose <= op) {
          activeSetup = 'BOX_SELL_PDH';
        } else if (zone === 'BOTTOM' && lo <= pdl + boxHeight * 0.05 && liveClose > pdl && lowerWickRatio >= 0.5 && liveClose >= op) {
          activeSetup = 'BOX_BUY_PDL';
        }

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
        };
        setMetrics(next);

        if (onPublishOverlay) {
          onPublishOverlay([
            { price: pdh, color: '#f43f5e', lineWidth: 2, lineStyle: 0, title: '📦 PDH (SELL BOX TOP)' },
            { price: topEdgeLow, color: '#fb7185', lineWidth: 1, lineStyle: 2, title: 'SELL EDGE ZONE' },
            { price: deadzoneHigh, color: '#f59e0b', lineWidth: 1, lineStyle: 3, title: 'STAY OUT (MID TOP)' },
            { price: midline, color: '#eab308', lineWidth: 2, lineStyle: 2, title: '📦 MIDLINE (TP1 / DEADZONE)' },
            { price: deadzoneLow, color: '#f59e0b', lineWidth: 1, lineStyle: 3, title: 'STAY OUT (MID BOT)' },
            { price: bottomEdgeHigh, color: '#34d399', lineWidth: 1, lineStyle: 2, title: 'BUY EDGE ZONE' },
            { price: pdl, color: '#10b981', lineWidth: 2, lineStyle: 0, title: '📦 PDL (BUY BOX BOTTOM)' },
          ]);
        }
      }

      const res = await fetch('/api/academy?setup_tag=BOX_BUY_PDL', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setSnapshots(data.snapshots || []);
        const boxNote = (data.notes || []).find((n: any) => n.ref_id === 'box_theory');
        if (boxNote && !noteText) setNoteText(boxNote.markdown_body || '');
      }
    } catch {}
  };

  useEffect(() => {
    computeAndLoad();
    const id = setInterval(computeAndLoad, 15000);
    return () => clearInterval(id);
  }, [symbol, timeframe]);

  useEffect(() => {
    if (!replayRef.current || !snapshots.length || !snapshots[0]?.candles?.length) return;
    const snap = snapshots[0];
    const chart: IChartApi = createChart(replayRef.current, {
      layout: { background: { type: ColorType.Solid, color: '#020617' }, textColor: '#94a3b8' },
      grid: { vertLines: { color: '#1e293b' }, horzLines: { color: '#1e293b' } },
      width: replayRef.current.clientWidth,
      height: 220,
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
      snap.candles.map((c: any) => ({
        time: c.timestamp as Time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      }))
    );
    if (snap.entry_price) series.createPriceLine({ price: snap.entry_price, color: '#38bdf8', lineWidth: 2, title: 'ENTRY' });
    if (snap.sl_price) series.createPriceLine({ price: snap.sl_price, color: '#f43f5e', lineWidth: 1, lineStyle: 2, title: 'SL' });
    if (snap.tp_price) series.createPriceLine({ price: snap.tp_price, color: '#10b981', lineWidth: 2, title: 'TP' });
    chart.timeScale().fitContent();
    return () => chart.remove();
  }, [snapshots]);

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

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
        <div className="flex items-center gap-2">
          <Box className="w-5 h-5 text-amber-400" />
          <div>
            <h3 className="text-sm font-black text-white">📦 Box Theory (PDH / PDL / Midline)</h3>
            <p className="text-[11px] text-slate-400">
              Read-only John Wick rejection detector at daily box extremes · Stay out in Midline deadzone.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 text-xs font-mono">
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

      {metrics && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 font-mono text-xs">
            <div className="bg-rose-950/35 border border-rose-500/40 rounded-lg p-3">
              <div className="text-[10px] text-rose-300 font-sans font-bold uppercase">PDH SELL EDGE ZONE</div>
              <div className="text-base font-black text-white">${metrics.pdh.toFixed(precision)}</div>
              <div className="text-[10px] text-rose-200/80">
                Band: ${metrics.topEdgeLow.toFixed(precision)} – ${metrics.pdh.toFixed(precision)}
              </div>
              <div className="text-[10px] text-slate-300 mt-1">
                Dist to PDH: {(metrics.pdh - metrics.liveClose).toFixed(precision)}
              </div>
            </div>

            <div className="bg-amber-950/35 border border-amber-500/40 rounded-lg p-3">
              <div className="text-[10px] text-amber-300 font-sans font-bold uppercase">MIDLINE STAY OUT DEADZONE</div>
              <div className="text-base font-black text-amber-300">${metrics.midline.toFixed(precision)}</div>
              <div className="text-[10px] text-amber-200/80">
                Deadzone: ${metrics.deadzoneLow.toFixed(precision)} – ${metrics.deadzoneHigh.toFixed(precision)}
              </div>
              <div className="text-[10px] text-slate-300 mt-1">
                Dist to Mid: {(metrics.liveClose - metrics.midline).toFixed(precision)}
              </div>
            </div>

            <div className="bg-emerald-950/35 border border-emerald-500/40 rounded-lg p-3">
              <div className="text-[10px] text-emerald-300 font-sans font-bold uppercase">PDL BUY EDGE ZONE</div>
              <div className="text-base font-black text-white">${metrics.pdl.toFixed(precision)}</div>
              <div className="text-[10px] text-emerald-200/80">
                Band: ${metrics.pdl.toFixed(precision)} – ${metrics.bottomEdgeHigh.toFixed(precision)}
              </div>
              <div className="text-[10px] text-slate-300 mt-1">
                Dist to PDL: {(metrics.liveClose - metrics.pdl).toFixed(precision)}
              </div>
            </div>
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
              <span>Signal: {metrics.activeSetup}</span>
            </div>
            <span>
              Zone: {metrics.zone} · Upper Wick: {Math.round(metrics.upperWickRatio * 100)}% · Lower Wick:{' '}
              {Math.round(metrics.lowerWickRatio * 100)}%
            </span>
          </div>
        </>
      )}

      {snapshots.length > 0 && (
        <div className="space-y-1.5">
          <div className="text-[11px] font-bold text-slate-300 uppercase">Latest Box Theory Snapshot Replay</div>
          <div ref={replayRef} className="w-full rounded-lg overflow-hidden border border-slate-800" />
        </div>
      )}

      <div className="space-y-2 border-t border-slate-800 pt-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-bold text-slate-300">Box Theory Markdown Notes</span>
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
