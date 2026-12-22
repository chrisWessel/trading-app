'use client';

import React, { useEffect, useRef, useState } from 'react';
import { createChart, ColorType, type IChartApi, type SeriesMarker, type Time } from 'lightweight-charts';
import {
  BookOpen,
  BarChart3,
  FileText,
  SlidersHorizontal,
  ShieldAlert,
  CheckCircle2,
  Save,
  RefreshCw,
} from 'lucide-react';

interface LessonItem {
  id: string;
  title: string;
  category: string;
  mode_tag: string;
  summary: string;
  rules_markdown: string;
  when_not_to_trade: string[];
}

interface TradeSnapshotItem {
  id: string;
  basket_id: string;
  symbol: string;
  mode: string;
  setup_tag: string;
  regime: string;
  session_tag: string;
  side: string;
  status: string;
  entry_price?: number;
  exit_price?: number;
  sl_price?: number;
  tp_price?: number;
  computed_lot: number;
  live_equity: number;
  mae_usd: number;
  net_pnl_usd: number;
  exit_reason?: string;
  zone_id?: string;
  zone_tests?: number;
  opened_at: string;
  closed_at?: string;
  candles: Array<{ timestamp: number; open: number; high: number; low: number; close: number }>;
  vwap_series: Array<{ time: number; vwap: number; upper: number; lower: number }>;
  sd_zones: Array<{ side: string; pattern: string; proximal: number; distal: number }>;
}

interface JournalNoteItem {
  ref_type: string;
  ref_id: string;
  market_state: string;
  rule_adherence: string;
  tomorrow_adjustment: string;
  markdown_body: string;
  updated_at: string;
}

interface AnalyticsSummary {
  total_trades: number;
  win_rate: number;
  expectancy_usd: number;
  profit_factor: number;
  max_drawdown_usd: number;
  avg_mae_usd: number;
  net_pnl_usd: number;
}

function ConceptDiagram({ lessonId }: { lessonId: string }) {
  if (lessonId === 'fvae_setup' || lessonId === 'rtv_setup' || lessonId === 'balance_vs_discovery') {
    return (
      <svg viewBox="0 0 260 90" className="w-full h-24 bg-slate-950 rounded-lg border border-slate-800">
        <line x1="10" y1="22" x2="250" y2="22" stroke="#f43f5e" strokeDasharray="4 3" strokeWidth="1.5" />
        <line x1="10" y1="45" x2="250" y2="45" stroke="#eab308" strokeWidth="1.5" />
        <line x1="10" y1="68" x2="250" y2="68" stroke="#10b981" strokeDasharray="4 3" strokeWidth="1.5" />
        <text x="14" y="18" fill="#fda4af" fontSize="8" fontFamily="monospace">+1σ Band</text>
        <text x="14" y="42" fill="#fde047" fontSize="8" fontFamily="monospace">Session VWAP</text>
        <text x="14" y="80" fill="#6ee7b7" fontSize="8" fontFamily="monospace">-1σ Band</text>
        <path
          d={
            lessonId === 'rtv_setup'
              ? 'M 40 42 L 85 12 L 125 28 L 155 21 L 210 44'
              : 'M 40 50 L 95 26 L 130 14 L 150 28 L 210 44'
          }
          fill="none"
          stroke="#38bdf8"
          strokeWidth="2"
        />
        <circle cx="150" cy={lessonId === 'rtv_setup' ? 21 : 28} r="3.5" fill="#10b981" />
      </svg>
    );
  }
  if (lessonId === 'sd_zones_rules') {
    return (
      <svg viewBox="0 0 260 90" className="w-full h-24 bg-slate-950 rounded-lg border border-slate-800">
        <rect x="20" y="50" width="220" height="22" fill="#10b981" fillOpacity="0.18" stroke="#10b981" strokeWidth="1" />
        <text x="26" y="47" fill="#6ee7b7" fontSize="8" fontFamily="monospace">Proximal (Body Entry)</text>
        <text x="26" y="83" fill="#34d399" fontSize="8" fontFamily="monospace">Distal (Outer Wick SL)</text>
        <path d="M 30 22 L 70 58 L 95 56 L 125 18 L 175 53 L 220 20" fill="none" stroke="#38bdf8" strokeWidth="2" />
        <circle cx="175" cy="53" r="3.5" fill="#f59e0b" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 260 90" className="w-full h-24 bg-slate-950 rounded-lg border border-slate-800">
      <line x1="10" y1="30" x2="250" y2="30" stroke="#38bdf8" strokeDasharray="4 3" strokeWidth="1.5" />
      <line x1="10" y1="62" x2="250" y2="62" stroke="#eab308" strokeWidth="1.5" />
      <text x="14" y="25" fill="#7dd3fc" fontSize="8" fontFamily="monospace">+1σ Acceptance</text>
      <text x="14" y="75" fill="#fde047" fontSize="8" fontFamily="monospace">Session VWAP</text>
      <path d="M 30 65 L 85 20 L 120 14 L 155 30 L 225 10" fill="none" stroke="#10b981" strokeWidth="2" />
      <circle cx="155" cy="30" r="3.5" fill="#10b981" />
    </svg>
  );
}

function SnapshotChart({ snap }: { snap: TradeSnapshotItem }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!ref.current || !snap.candles?.length) return;
    const chart: IChartApi = createChart(ref.current, {
      layout: { background: { type: ColorType.Solid, color: '#020617' }, textColor: '#94a3b8' },
      grid: { vertLines: { color: '#1e293b' }, horzLines: { color: '#1e293b' } },
      width: ref.current.clientWidth,
      height: 300,
      timeScale: { timeVisible: true, secondsVisible: false },
    });

    const series = chart.addCandlestickSeries({
      upColor: '#22c55e',
      downColor: '#ef4444',
      borderVisible: false,
      wickUpColor: '#22c55e',
      wickDownColor: '#ef4444',
    });
    const candleData = snap.candles.map((c) => ({
      time: c.timestamp as Time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    series.setData(candleData);

    if (snap.vwap_series?.length) {
      const vwapLine = chart.addLineSeries({ color: '#eab308', lineWidth: 2, priceLineVisible: false });
      vwapLine.setData(snap.vwap_series.map((v) => ({ time: v.time as Time, value: v.vwap })));
      const upLine = chart.addLineSeries({ color: '#f43f5e', lineWidth: 1, lineStyle: 2, priceLineVisible: false });
      upLine.setData(snap.vwap_series.map((v) => ({ time: v.time as Time, value: v.upper })));
      const dnLine = chart.addLineSeries({ color: '#10b981', lineWidth: 1, lineStyle: 2, priceLineVisible: false });
      dnLine.setData(snap.vwap_series.map((v) => ({ time: v.time as Time, value: v.lower })));
    }

    if (snap.entry_price) {
      series.createPriceLine({ price: snap.entry_price, color: '#38bdf8', lineWidth: 2, title: `ENTRY (${snap.side})` });
    }
    if (snap.sl_price) {
      series.createPriceLine({ price: snap.sl_price, color: '#f43f5e', lineWidth: 1, lineStyle: 2, title: 'HARD SL' });
    }
    if (snap.exit_price) {
      series.createPriceLine({ price: snap.exit_price, color: '#10b981', lineWidth: 2, title: `EXIT (${snap.exit_reason || 'CLOSED'})` });
    }
    for (const z of snap.sd_zones || []) {
      series.createPriceLine({
        price: z.proximal,
        color: z.side === 'DEMAND' ? '#10b981' : '#f43f5e',
        lineWidth: 1,
        lineStyle: 1,
        title: `${z.pattern} PROX`,
      });
    }

    const openTs = Math.floor(new Date(snap.opened_at).getTime() / 1000);
    const markers: SeriesMarker<Time>[] = [
      {
        time: (candleData.find((c) => Number(c.time) >= openTs)?.time ?? candleData[0].time) as Time,
        position: snap.side === 'BUY' ? 'belowBar' : 'aboveBar',
        color: '#38bdf8',
        shape: snap.side === 'BUY' ? 'arrowUp' : 'arrowDown',
        text: `${snap.setup_tag} (${snap.mode})`,
      },
    ];
    series.setMarkers(markers);
    chart.timeScale().fitContent();

    return () => chart.remove();
  }, [snap]);

  return <div ref={ref} className="w-full rounded-xl overflow-hidden border border-slate-800" />;
}

export default function TradingAcademyJournal() {
  const [subTab, setSubTab] = useState<'academy' | 'journal' | 'review' | 'config'>('academy');
  const [lessons, setLessons] = useState<LessonItem[]>([]);
  const [snapshots, setSnapshots] = useState<TradeSnapshotItem[]>([]);
  const [notes, setNotes] = useState<JournalNoteItem[]>([]);
  const [analytics, setAnalytics] = useState<AnalyticsSummary | null>(null);
  const [selectedSnap, setSelectedSnap] = useState<TradeSnapshotItem | null>(null);

  // Filters
  const [filterMode, setFilterMode] = useState('');
  const [filterSetup, setFilterSetup] = useState('');
  const [filterSession, setFilterSession] = useState('');
  const [filterRegime, setFilterRegime] = useState('');
  const [filterOutcome, setFilterOutcome] = useState('');

  // Note editor state
  const [noteRefType, setNoteRefType] = useState<'daily' | 'lesson' | 'snapshot'>('daily');
  const [noteRefId, setNoteRefId] = useState<string>('today');
  const [marketState, setMarketState] = useState('');
  const [ruleAdherence, setRuleAdherence] = useState('');
  const [tomorrowAdjustment, setTomorrowAdjustment] = useState('');
  const [markdownBody, setMarkdownBody] = useState('');
  const [saveMsg, setSaveMsg] = useState('');

  const loadData = async () => {
    const qs = new URLSearchParams();
    if (filterMode) qs.set('mode', filterMode);
    if (filterSetup) qs.set('setup_tag', filterSetup);
    if (filterSession) qs.set('session_tag', filterSession);
    if (filterRegime) qs.set('regime', filterRegime);
    if (filterOutcome) qs.set('outcome', filterOutcome);
    try {
      const res = await fetch(`/api/academy?${qs.toString()}`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setLessons(data.lessons || []);
        setSnapshots(data.snapshots || []);
        setNotes(data.notes || []);
        setAnalytics(data.analytics || null);
        if (!selectedSnap && data.snapshots?.length) setSelectedSnap(data.snapshots[0]);
      }
    } catch {}
  };

  useEffect(() => {
    loadData();
  }, [filterMode, filterSetup, filterSession, filterRegime, filterOutcome]);

  const handleSaveNote = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaveMsg('Saving...');
    try {
      const res = await fetch('/api/academy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ref_type: noteRefType,
          ref_id: noteRefId,
          market_state: marketState,
          rule_adherence: ruleAdherence,
          tomorrow_adjustment: tomorrowAdjustment,
          markdown_body: markdownBody,
        }),
      });
      if (res.ok) {
        setSaveMsg('Saved!');
        await loadData();
        setTimeout(() => setSaveMsg(''), 2000);
      }
    } catch {
      setSaveMsg('Save failed');
    }
  };

  return (
    <div className="bg-slate-900 border border-slate-800 rounded-2xl p-5 space-y-5 shadow-2xl">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
        <div>
          <h2 className="text-lg font-black text-white flex items-center gap-2">
            <BookOpen className="w-5 h-5 text-indigo-400" />
            <span>Trading Academy &amp; Decoupled Journal</span>
          </h2>
          <p className="text-xs text-slate-400">
            Read-only market study, VWAP Wave + S&amp;D rules, snapshot replay, and daily performance analytics.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-xs font-bold">
          {[
            { id: 'academy', label: 'Concept Library', icon: BookOpen },
            { id: 'journal', label: 'Snapshots & Analytics', icon: BarChart3 },
            { id: 'review', label: 'Notes & Daily Review', icon: FileText },
            { id: 'config', label: 'Config & Checklist', icon: SlidersHorizontal },
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setSubTab(t.id as any)}
                className={`px-3 py-1.5 rounded-lg flex items-center gap-1.5 border transition ${
                  subTab === t.id
                    ? 'bg-indigo-600 text-white border-indigo-400'
                    : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={loadData}
            className="p-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-300 hover:text-white"
            title="Refresh Academy & Journal"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {subTab === 'academy' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {lessons.map((l) => (
            <div key={l.id} className="bg-slate-950 border border-slate-800 rounded-xl p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-black text-white">{l.title}</h3>
                <span className="px-2 py-0.5 rounded bg-indigo-950 border border-indigo-500/40 text-[10px] font-mono font-bold text-indigo-300">
                  {l.mode_tag}
                </span>
              </div>
              <ConceptDiagram lessonId={l.id} />
              <p className="text-xs text-slate-300 leading-relaxed">{l.summary}</p>
              <div className="bg-rose-950/30 border border-rose-500/30 rounded-lg p-2.5 space-y-1">
                <div className="text-[10px] font-black text-rose-300 uppercase flex items-center gap-1">
                  <ShieldAlert className="w-3.5 h-3.5" />
                  <span>When NOT to Trade</span>
                </div>
                <ul className="list-disc list-inside text-[11px] text-rose-100/90 space-y-0.5">
                  {l.when_not_to_trade.map((rule, idx) => (
                    <li key={idx}>{rule}</li>
                  ))}
                </ul>
              </div>
            </div>
          ))}
        </div>
      )}

      {subTab === 'journal' && (
        <div className="space-y-4">
          {analytics && (
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 font-mono">
              {[
                { label: 'Trades', val: analytics.total_trades },
                { label: 'Win Rate', val: `${analytics.win_rate}%` },
                { label: 'Expectancy', val: `$${analytics.expectancy_usd.toFixed(2)}` },
                { label: 'Profit Factor', val: analytics.profit_factor.toFixed(2) },
                { label: 'Max DD', val: `$${analytics.max_drawdown_usd.toFixed(2)}` },
                { label: 'Avg MAE', val: `$${analytics.avg_mae_usd.toFixed(2)}` },
              ].map((m) => (
                <div key={m.label} className="bg-slate-950 border border-slate-800 rounded-xl p-2.5">
                  <div className="text-[10px] text-slate-400 font-sans">{m.label}</div>
                  <div className="text-sm font-black text-white">{m.val}</div>
                </div>
              ))}
            </div>
          )}

          <div className="flex flex-wrap gap-2 text-xs">
            {[
              { label: 'Mode', val: filterMode, set: setFilterMode, opts: ['A', 'B'] },
              { label: 'Setup', val: filterSetup, set: setFilterSetup, opts: ['FVAE', 'RTV', 'PDC', 'VWB', 'SD_ZONE'] },
              { label: 'Session', val: filterSession, set: setFilterSession, opts: ['LONDON', 'OVERLAP', 'NY', 'ASIA'] },
              { label: 'Regime', val: filterRegime, set: setFilterRegime, opts: ['BALANCE', 'PRICE_DISCOVERY'] },
              { label: 'Outcome', val: filterOutcome, set: setFilterOutcome, opts: ['WIN', 'LOSS', 'SKIPPED'] },
            ].map((f) => (
              <select
                key={f.label}
                value={f.val}
                onChange={(e) => f.set(e.target.value)}
                className="bg-slate-950 border border-slate-800 rounded-lg px-2.5 py-1.5 text-slate-200 font-mono"
              >
                <option value="">All {f.label}s</option>
                {f.opts.map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>
            ))}
          </div>

          {selectedSnap ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between text-xs font-mono bg-slate-950 border border-slate-800 rounded-lg px-3 py-2">
                <span className="text-white font-bold">
                  {selectedSnap.basket_id} · {selectedSnap.setup_tag} (Mode {selectedSnap.mode}) · {selectedSnap.session_tag}
                </span>
                <span className={selectedSnap.net_pnl_usd >= 0 ? 'text-emerald-400 font-black' : 'text-rose-400 font-black'}>
                  Net PnL: ${selectedSnap.net_pnl_usd.toFixed(2)} | MAE: ${selectedSnap.mae_usd.toFixed(2)}
                </span>
              </div>
              <SnapshotChart snap={selectedSnap} />
            </div>
          ) : (
            <div className="bg-slate-950 border border-slate-800 rounded-xl p-6 text-center text-xs text-slate-400">
              No closed trade snapshots recorded yet. Run the Python bot engine (`mt5_bridge/bot_engine.py`) to populate trade snapshots automatically.
            </div>
          )}

          {snapshots.length > 0 && (
            <div className="space-y-1.5 max-h-60 overflow-y-auto">
              {snapshots.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSelectedSnap(s)}
                  className="w-full text-left bg-slate-950 hover:bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 flex items-center justify-between text-xs font-mono"
                >
                  <span>
                    Mode {s.mode} · {s.setup_tag} · {s.side} {s.computed_lot}L ({s.session_tag})
                  </span>
                  <span className={s.net_pnl_usd >= 0 ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold'}>
                    ${s.net_pnl_usd.toFixed(2)}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {subTab === 'review' && (
        <form onSubmit={handleSaveNote} className="space-y-3 bg-slate-950 border border-slate-800 rounded-xl p-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <select
              value={noteRefType}
              onChange={(e) => setNoteRefType(e.target.value as any)}
              className="bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-white"
            >
              <option value="daily">Daily Review</option>
              <option value="lesson">Lesson Note</option>
              <option value="snapshot">Trade Snapshot Note</option>
            </select>
            <input
              type="text"
              value={noteRefId}
              onChange={(e) => setNoteRefId(e.target.value)}
              placeholder="Reference ID (e.g. 2026-12-22 or fvae_setup)"
              className="bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-white"
            />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
            <input
              type="text"
              value={marketState}
              onChange={(e) => setMarketState(e.target.value)}
              placeholder="1. Market state traded (Balance / Discovery)"
              className="bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-white"
            />
            <input
              type="text"
              value={ruleAdherence}
              onChange={(e) => setRuleAdherence(e.target.value)}
              placeholder="2. Rule adherence (Yes/No & why)"
              className="bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-white"
            />
            <input
              type="text"
              value={tomorrowAdjustment}
              onChange={(e) => setTomorrowAdjustment(e.target.value)}
              placeholder="3. One adjustment for tomorrow"
              className="bg-slate-900 border border-slate-700 rounded-lg px-2.5 py-2 text-white"
            />
          </div>
          <textarea
            rows={4}
            value={markdownBody}
            onChange={(e) => setMarkdownBody(e.target.value)}
            placeholder="Write Markdown notes here..."
            className="w-full bg-slate-900 border border-slate-700 rounded-lg p-3 text-xs text-white font-mono"
          />
          <div className="flex items-center justify-between">
            <span className="text-xs text-emerald-400">{saveMsg}</span>
            <button
              type="submit"
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black rounded-lg flex items-center gap-1.5"
            >
              <Save className="w-3.5 h-3.5" />
              <span>Save Markdown Note</span>
            </button>
          </div>
          {notes.length > 0 && (
            <div className="pt-3 border-t border-slate-800 space-y-2">
              {notes.slice(0, 5).map((n, i) => (
                <div key={i} className="bg-slate-900 border border-slate-800 rounded-lg p-2.5 text-xs">
                  <div className="font-bold text-indigo-300">
                    [{n.ref_type.toUpperCase()}] {n.ref_id}
                  </div>
                  <div className="text-slate-300 mt-1 whitespace-pre-wrap">{n.markdown_body}</div>
                </div>
              ))}
            </div>
          )}
        </form>
      )}

      {subTab === 'config' && (
        <div className="space-y-4 text-xs">
          <div className="overflow-x-auto bg-slate-950 border border-slate-800 rounded-xl p-3">
            <table className="w-full text-left font-mono">
              <thead>
                <tr className="text-slate-400 border-b border-slate-800">
                  <th className="py-1.5 pr-3">Parameter</th>
                  <th className="py-1.5 pr-3">Default</th>
                  <th className="py-1.5 pr-3">Bounds</th>
                  <th className="py-1.5">Edge Case Guard</th>
                </tr>
              </thead>
              <tbody className="text-slate-200 divide-y divide-slate-800/60">
                <tr><td className="py-1.5 pr-3">allow_asian_entries</td><td>False</td><td>bool</td><td>Still tracks asian_high / asian_low</td></tr>
                <tr><td className="py-1.5 pr-3">session_open_buffer_min</td><td>15</td><td>0–60</td><td>Blocks opening whip</td></tr>
                <tr><td className="py-1.5 pr-3">max_risk_pct</td><td>0.02</td><td>0.005–0.05</td><td>Reads live_equity; skips if lot &lt; min_lot</td></tr>
                <tr><td className="py-1.5 pr-3">min_atr_sl_mult</td><td>1.25</td><td>1.0–3.0</td><td>Mandatory broker-side hard SL</td></tr>
                <tr><td className="py-1.5 pr-3">max_daily_dd_pct</td><td>0.08</td><td>0.02–0.15</td><td>Flattens basket &amp; sets HALTED</td></tr>
                <tr><td className="py-1.5 pr-3">mode_a_target_cooldown_sec</td><td>3.0</td><td>0–5</td><td>Gated by spread &amp; max_burst_trades</td></tr>
              </tbody>
            </table>
          </div>
          <div className="bg-slate-950 border border-emerald-500/30 rounded-xl p-4 space-y-1.5">
            <div className="font-black text-emerald-300 uppercase flex items-center gap-1.5">
              <CheckCircle2 className="w-4 h-4" />
              <span>Paper / Replay Validation Checklist Before Live</span>
            </div>
            <ul className="list-disc list-inside text-slate-300 space-y-1">
              <li>Verify `python -m unittest discover -s mt5_bridge/tests -v` passes 100%.</li>
              <li>Confirm stale account snapshots fail closed to `NO_TRADE`.</li>
              <li>Confirm zero hardcoded account balances or fixed lot sizes in execution path.</li>
              <li>Run 1 full London/Overlap/NY session on Exness Demo before live deployment.</li>
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
