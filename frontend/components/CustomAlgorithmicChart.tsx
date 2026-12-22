"use client";

import React, { useEffect, useRef, useState } from 'react';
import { createChart, ColorType, IChartApi, SeriesMarker, Time } from 'lightweight-charts';
import { Loader2, TrendingUp, TrendingDown, Minus } from 'lucide-react';
import { API_BASE_URL } from '@/lib/apiConfig';
import {
  fetchWithFastTimeout,
  fetchBrowserLiveBars,
  computeBrowserChartPivots,
} from '@/lib/browserFallbackEngine';
import {
  detectSupplyDemandZones,
  type SupplyDemandResult,
  type SupplyDemandZone,
} from '@/lib/supplyDemandEngine';

interface CustomChartProps {
  symbol: string;
  timeframe: string;
  tabId: string;
}

interface TrendInfo {
  status: string;
  color: string;
}

interface TradeLevels {
  signalType: 'BUY/LONG' | 'SELL/SHORT';
  entry: number;
  stopLoss: number;
  takeProfit: number;
  support?: number;
  resistance?: number;
}

interface CustomChartProps {
  symbol: string;
  timeframe: string;
  tabId: string;
  tradeLevels?: TradeLevels | null;
}

export default function CustomAlgorithmicChart({ symbol, timeframe, tabId, tradeLevels }: CustomChartProps) {
  const chartContainerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [trend, setTrend] = useState<TrendInfo | null>(null);
  const [dataSource, setDataSource] = useState<string>('connecting');
  const [sdResult, setSdResult] = useState<SupplyDemandResult | null>(null);
  const tradeLevelsRef = useRef<TradeLevels | null | undefined>(tradeLevels);
  tradeLevelsRef.current = tradeLevels;

  useEffect(() => {
    let isMounted = true;
    let pollInterval: NodeJS.Timeout;
    
    async function fetchData(isInitialLoad: boolean = false) {
      try {
        if (isInitialLoad) setLoading(true);
        setError(null);

        let data: any = null;
        try {
          const res = await fetchWithFastTimeout(
            `${API_BASE_URL}/api/chart-data?symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(timeframe)}&limit=200`,
            2200
          );
          if (res.ok) {
            data = await res.json();
          }
        } catch {}

        if (!data || data.status !== 'success') {
          const { bars, source } = await fetchBrowserLiveBars(symbol, timeframe);
          data = computeBrowserChartPivots(bars, source);
        }

        if (!isMounted) return;

        const source = data.data_source || 'unknown';
        setDataSource(source);
        if (data.status === 'success') {
          if (data.trend) setTrend(data.trend);
          renderChart(data.candles, data.pivots, isInitialLoad);
        } else {
          setError("Failed to load market data");
        }
      } catch (err: any) {
        if (isMounted) setError(err.message || "Error fetching data");
      } finally {
        if (isMounted && isInitialLoad) setLoading(false);
      }
    }
    
    fetchData(true);
    pollInterval = setInterval(() => fetchData(false), 15000);
    
    return () => {
      isMounted = false;
      clearInterval(pollInterval);
    };
  }, [symbol, timeframe, tabId]);

  useEffect(() => {
    const chart = chartRef.current as any;
    const series = chart?._candlestickSeries;
    if (!series) return;

    for (const line of chart._signalPriceLines || []) {
      series.removePriceLine(line);
    }

    const levels = tradeLevelsRef.current;
    if (!levels) {
      chart._signalPriceLines = [];
      return;
    }

    const isSell = levels.signalType === 'SELL/SHORT';
    // Use backend-provided SL/TP directly — already directionally correct.
    const sl = levels.stopLoss;
    const tp = levels.takeProfit;

    chart._signalPriceLines = [
      series.createPriceLine({ price: levels.entry, color: isSell ? '#f43f5e' : '#3b82f6', lineWidth: 2, axisLabelVisible: true, title: isSell ? '🔴 SELL ENTRY' : '🟢 BUY ENTRY' }),
      ...(sl > 0 ? [series.createPriceLine({ price: sl, color: '#f43f5e', lineWidth: 2, axisLabelVisible: true, title: isSell ? '🛑 SHORT STOP LOSS (ABOVE ENTRY)' : '🛑 LONG STOP LOSS (BELOW ENTRY)' })] : []),
      ...(tp > 0 ? [series.createPriceLine({ price: tp, color: '#10b981', lineWidth: 2, axisLabelVisible: true, title: isSell ? '🎯 SHORT TARGET (BELOW ENTRY)' : '🎯 LONG TARGET (ABOVE ENTRY)' })] : []),
      ...(levels.support && Math.abs(levels.support - sl) > 0.05 ? [series.createPriceLine({ price: levels.support, color: '#22c55e', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: 'SUPPORT' })] : []),
      ...(levels.resistance && Math.abs(levels.resistance - sl) > 0.05 ? [series.createPriceLine({ price: levels.resistance, color: '#f97316', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: 'RESISTANCE' })] : []),
    ];
  }, [tradeLevels?.signalType, tradeLevels?.entry, tradeLevels?.stopLoss, tradeLevels?.takeProfit]);
  
  function buildTrendLine(pivots: any[]): { time: number; value: number }[] {
    // Zigzag: connect all pivot points in order
    if (pivots.length < 2) return [];
    const sorted = [...pivots].sort((a, b) => a.time - b.time);
    return sorted.map(p => ({ time: p.time, value: p.price }));
  }
  
  function renderChart(candles: any[], pivots: any[], isInitialLoad: boolean) {
    if (!chartContainerRef.current) return;
    
    const sortedCandles = [...candles].sort((a, b) => a.time - b.time);
    const sortedPivots = [...pivots].sort((a, b) => a.time - b.time);
    
    // Determine trend for line color
    const trendStatus = trend?.status || '';
    const isBullish = trendStatus.includes('Bullish');
    const isBearish = trendStatus.includes('Bearish');
    const lineColor = isBullish ? '#a855f7' : isBearish ? '#ef4444' : '#6366f1'; // purple/red/indigo

    // Detect Institutional Supply & Demand Zones (DBR, RBR, RBD, DBD)
    const sd = detectSupplyDemandZones(sortedCandles);
    setSdResult(sd);

    // Compact structure codes + Supply/Demand base markers
    const pivotMarkers: SeriesMarker<Time>[] = sortedPivots.map(p => {
      const isHigh = p.type === 'HIGH';
      const isHigherStructure = p.code === 'HH' || p.code === 'HL';
      return {
        time: p.time as Time,
        position: isHigh ? 'aboveBar' : 'belowBar',
        color: isHigherStructure ? '#22c55e' : '#f43f5e',
        shape: 'circle',
        text: p.code,
        size: 1,
      };
    });

    const zoneMarkers: SeriesMarker<Time>[] = sd.allActiveZones.map((z) => {
      const isDemand = z.side === 'DEMAND';
      const tags = [z.pattern, z.freshness === 'FRESH' ? 'FRESH' : `${z.touches}x`];
      if (z.hasBos) tags.push('BOS');
      return {
        time: z.baseStartTime as Time,
        position: isDemand ? 'belowBar' : 'aboveBar',
        color: isDemand ? '#10b981' : '#f43f5e',
        shape: isDemand ? 'arrowUp' : 'arrowDown',
        text: tags.join('·'),
        size: 2,
      };
    });

    const markers: SeriesMarker<Time>[] = [...pivotMarkers, ...zoneMarkers].sort(
      (a, b) => Number(a.time) - Number(b.time)
    );

    // Straight trend line from first to last pivot
    const trendLineData = buildTrendLine(sortedPivots);

    if (isInitialLoad) {
      if (chartRef.current) {
        chartRef.current.remove();
        chartRef.current = null;
      }
      
      const chart = createChart(chartContainerRef.current, {
        layout: {
          background: { type: ColorType.Solid, color: '#0f172a' },
          textColor: '#94a3b8',
        },
        grid: {
          vertLines: { color: '#1e293b' },
          horzLines: { color: '#1e293b' },
        },
        timeScale: {
          timeVisible: true,
          secondsVisible: false,
          tickMarkFormatter: (time: any, tickMarkType: number) => {
            const date = new Date(typeof time === 'number' ? time * 1000 : time);
            const opts: any = { timeZone: 'Africa/Johannesburg' };
            if (tickMarkType === 1) {
              return date.toLocaleDateString('en-ZA', { ...opts, month: 'short', day: 'numeric' });
            }
            if (tickMarkType === 2 || tickMarkType === 3) {
              return date.toLocaleTimeString('en-ZA', { ...opts, hour: '2-digit', minute: '2-digit', hour12: false });
            }
            return date.toLocaleDateString('en-ZA', { ...opts, year: 'numeric' });
          },
        },
        rightPriceScale: { borderColor: '#1e293b' },
      });
      
      chartRef.current = chart;

      const candlestickSeries = chart.addCandlestickSeries({
        upColor: '#22c55e',
        downColor: '#ef4444',
        borderVisible: false,
        wickUpColor: '#22c55e',
        wickDownColor: '#ef4444',
      });
      candlestickSeries.setData(sortedCandles);

      // Straight trend line
      const trendLine = chart.addLineSeries({
        color: lineColor,
        lineWidth: 3,
        crosshairMarkerVisible: false,
        lastValueVisible: false,
        priceLineVisible: false,
        lineStyle: 0, // solid
      });
      if (trendLineData.length > 0) {
        trendLine.setData(trendLineData as any);
      }

      candlestickSeries.setMarkers(markers);
      chart.timeScale().fitContent();

      (chart as any)._candlestickSeries = candlestickSeries;
      (chart as any)._trendLine = trendLine;
      (chart as any)._lineColor = lineColor;
    } else if (chartRef.current) {
      const chart: any = chartRef.current;
      if (chart._candlestickSeries) {
        chart._candlestickSeries.setData(sortedCandles);
        chart._candlestickSeries.setMarkers(markers);
      }
      if (chart._trendLine && trendLineData.length > 0) {
        // Update color if trend changed
        chart._trendLine.applyOptions({ color: lineColor });
        chart._trendLine.setData(trendLineData as any);
      }
    }

    const chart: any = chartRef.current;
    const series = chart?._candlestickSeries;
    if (series) {
      for (const line of chart._signalPriceLines || []) {
        series.removePriceLine(line);
      }
      for (const line of chart._sdZoneLines || []) {
        series.removePriceLine(line);
      }

      // Draw top active Demand & Supply Zones (Proximal = Entry Edge, Distal = Invalidation/SL Edge)
      const zoneLines: any[] = [];
      const topDemand = sd.demandZones[0];
      const topSupply = sd.supplyZones[0];
      if (topDemand) {
        const dTag = `${topDemand.pattern} DEMAND (${topDemand.freshness}${topDemand.hasBos ? '·BOS' : ''}·${topDemand.strengthScore}%)`;
        zoneLines.push(
          series.createPriceLine({
            price: topDemand.proximal,
            color: '#10b981',
            lineWidth: 2,
            lineStyle: 0,
            axisLabelVisible: true,
            title: `🟢 ${dTag} PROXIMAL`,
          }),
          series.createPriceLine({
            price: topDemand.distal,
            color: '#059669',
            lineWidth: 1,
            lineStyle: 2,
            axisLabelVisible: true,
            title: `🛑 ${topDemand.pattern} DEMAND DISTAL`,
          })
        );
      }
      if (topSupply) {
        const sTag = `${topSupply.pattern} SUPPLY (${topSupply.freshness}${topSupply.hasBos ? '·BOS' : ''}·${topSupply.strengthScore}%)`;
        zoneLines.push(
          series.createPriceLine({
            price: topSupply.proximal,
            color: '#f43f5e',
            lineWidth: 2,
            lineStyle: 0,
            axisLabelVisible: true,
            title: `🔴 ${sTag} PROXIMAL`,
          }),
          series.createPriceLine({
            price: topSupply.distal,
            color: '#be123c',
            lineWidth: 1,
            lineStyle: 2,
            axisLabelVisible: true,
            title: `🛑 ${topSupply.pattern} SUPPLY DISTAL`,
          })
        );
      }
      chart._sdZoneLines = zoneLines;

      const levels = tradeLevelsRef.current;
      if (levels) {
        const isSell = levels.signalType === 'SELL/SHORT';
        const sl = levels.stopLoss;
        const tp = levels.takeProfit;

        chart._signalPriceLines = [
          series.createPriceLine({ price: levels.entry, color: isSell ? '#f43f5e' : '#3b82f6', lineWidth: 2, axisLabelVisible: true, title: isSell ? '🔴 SELL ENTRY' : '🟢 BUY ENTRY' }),
          ...(sl > 0 ? [series.createPriceLine({ price: sl, color: '#f43f5e', lineWidth: 2, axisLabelVisible: true, title: isSell ? '🛑 SHORT STOP LOSS (ABOVE ENTRY)' : '🛑 LONG STOP LOSS (BELOW ENTRY)' })] : []),
          ...(tp > 0 ? [series.createPriceLine({ price: tp, color: '#10b981', lineWidth: 2, axisLabelVisible: true, title: isSell ? '🎯 SHORT TARGET (BELOW ENTRY)' : '🎯 LONG TARGET (ABOVE ENTRY)' })] : []),
          ...(levels.support && Math.abs(levels.support - sl) > 0.05 ? [series.createPriceLine({ price: levels.support, color: '#22c55e', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: 'SUPPORT' })] : []),
          ...(levels.resistance && Math.abs(levels.resistance - sl) > 0.05 ? [series.createPriceLine({ price: levels.resistance, color: '#f97316', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: 'RESISTANCE' })] : []),
        ];
      } else {
        chart._signalPriceLines = [];
      }
    }
  }

  useEffect(() => {
    const handleResize = () => {
      if (chartContainerRef.current && chartRef.current) {
        chartRef.current.applyOptions({
          width: chartContainerRef.current.clientWidth,
          height: chartContainerRef.current.clientHeight,
        });
      }
    };
    
    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      if (chartRef.current) chartRef.current.remove();
    };
  }, []);

  const isBullish = trend?.status?.includes('Bullish');
  const isBearish = trend?.status?.includes('Bearish');

  return (
    <div className="w-full rounded-lg overflow-hidden border border-slate-800 bg-slate-900">
      <div className="flex items-center justify-between px-3 py-2 border-b border-slate-800 text-xs font-mono">
        <span className="text-slate-200 font-bold">{symbol} · {timeframe.toUpperCase()}</span>
        <span className={dataSource === 'MetaTrader5' ? 'text-emerald-400' : 'text-amber-300'}>{dataSource.toUpperCase()}</span>
      </div>
      {/* Trend Status Banner */}
      {trend && (
        <div className={`flex items-center justify-center gap-3 py-2.5 px-4 border-b ${
          isBullish 
            ? 'bg-emerald-950/60 border-emerald-700/40' 
            : isBearish 
              ? 'bg-rose-950/60 border-rose-700/40'
              : 'bg-amber-950/60 border-amber-700/40'
        }`}>
          {isBullish && <TrendingUp className="w-5 h-5 text-emerald-400" />}
          {isBearish && <TrendingDown className="w-5 h-5 text-rose-400" />}
          {!isBullish && !isBearish && <Minus className="w-5 h-5 text-amber-400" />}
          <span className={`font-bold text-sm tracking-wide ${
            isBullish ? 'text-emerald-400' : isBearish ? 'text-rose-400' : 'text-amber-400'
          }`}>
            {trend.status}
          </span>
        </div>
      )}
      
      <div className="relative w-full h-[520px]">
        {loading && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-slate-900/80 backdrop-blur-sm">
            <Loader2 className="w-8 h-8 text-blue-500 animate-spin mb-2" />
            <span className="text-slate-300 font-mono text-sm">Algorithmic Engine Computing...</span>
          </div>
        )}
        
        {error && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center bg-slate-900/80 backdrop-blur-sm">
            <div className="text-rose-500 font-bold mb-1">Chart Engine Error</div>
            <div className="text-slate-400 text-xs">{error}</div>
          </div>
        )}
        
        <div ref={chartContainerRef} className="w-full h-full" />
      </div>

      {/* Institutional Supply & Demand Zones Strip (DBR / RBR / RBD / DBD) */}
      {sdResult && sdResult.allActiveZones.length > 0 && (
        <div className="border-t border-slate-800 bg-slate-950/90 p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
            <span className="font-black text-slate-200 uppercase tracking-wider">
              📊 Institutional Supply &amp; Demand Zones (Refined Body-to-Wick · ATR(14) = {sdResult.atr14.toFixed(symbol.toUpperCase().includes('JPY') ? 3 : symbol.toUpperCase().includes('XAU') || symbol.toUpperCase().includes('GOLD') ? 2 : 5)})
            </span>
            <span className="text-[10px] text-slate-400">
              Proximal = Entry Edge · Distal = Invalidation / SL Edge
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2 font-mono text-[10.5px]">
            {sdResult.allActiveZones.slice(0, 4).map((z: SupplyDemandZone) => {
              const isDemand = z.side === 'DEMAND';
              const prec = symbol.toUpperCase().includes('JPY')
                ? 3
                : symbol.toUpperCase().includes('XAU') || symbol.toUpperCase().includes('GOLD') || symbol.toUpperCase().includes('BTC')
                ? 2
                : 5;
              return (
                <div
                  key={z.id}
                  className={`rounded-lg border px-2.5 py-2 flex items-center justify-between gap-2 ${
                    isDemand
                      ? 'bg-emerald-950/35 border-emerald-500/40 text-emerald-100'
                      : 'bg-rose-950/35 border-rose-500/40 text-rose-100'
                  }`}
                >
                  <div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span
                        className={`px-1.5 py-0.5 rounded text-[9.5px] font-black ${
                          isDemand ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
                        }`}
                      >
                        {z.pattern} {z.side}
                      </span>
                      <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-[9px] font-bold text-amber-300">
                        {z.freshness}
                      </span>
                      {z.hasBos && (
                        <span className="px-1.5 py-0.5 rounded bg-indigo-950 border border-indigo-500/50 text-[9px] font-bold text-indigo-300">
                          BOS
                        </span>
                      )}
                      {z.hasFvg && (
                        <span className="px-1.5 py-0.5 rounded bg-cyan-950 border border-cyan-500/50 text-[9px] font-bold text-cyan-300">
                          FVG
                        </span>
                      )}
                      {z.priceInside && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-500 text-slate-950 text-[9px] font-black animate-pulse">
                          PRICE IN ZONE
                        </span>
                      )}
                    </div>
                    <div className="mt-1 text-[10px]">
                      Proximal: <strong className="text-white">${z.proximal.toFixed(prec)}</strong> · Distal:{' '}
                      <strong className="text-slate-300">${z.distal.toFixed(prec)}</strong>
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-xs font-black text-white">{z.strengthScore}%</div>
                    <div className="text-[9px] text-slate-400">{z.impulseAtrMultiple}x ATR</div>
                    <div className="text-[9px] text-slate-400">{z.baseCount}b base</div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
