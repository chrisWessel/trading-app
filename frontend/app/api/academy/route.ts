import { NextRequest, NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

const LOCAL_BRIDGE = 'http://127.0.0.1:8001';
const GITHUB_RAW_TUNNEL_JSON =
  'https://raw.githubusercontent.com/chrisWessel/trading-app/main/frontend/public/mt5_tunnel.json';

const SEEDED_LESSONS = [
  {
    id: 'balance_vs_discovery',
    title: 'Balance vs. Price Discovery',
    category: 'VWAP_WAVE',
    mode_tag: 'BOTH',
    summary:
      'Session VWAP ±1σ defines fair value (Balance). Acceptance outside ±1σ for N consecutive closed candles confirms Price Discovery.',
    rules_markdown:
      '- **Balance (Mode A)**: Price rotates between `-1σ` and `+1σ` around Session VWAP.\n- **Price Discovery (Mode B)**: `N >= 2` consecutive closed candles outside `±1σ` or `>= 1.25x ATR` extension.',
    when_not_to_trade: [
      '±1σ band width is narrower than 0.60 × ATR(14) (compressed chop).',
      'VWAP crosses exceed 5 times in the last 20 closed candles.',
      'During the first 15 minutes of session open or macro news spikes.',
    ],
  },
  {
    id: 'acceptance_vs_rejection',
    title: 'Acceptance vs. Rejection',
    category: 'VWAP_WAVE',
    mode_tag: 'BOTH',
    summary:
      'Never trade intrabar wicks. Wait for the candle to CLOSE to confirm whether price accepted or rejected a band/zone.',
    rules_markdown:
      '- **Rejection**: Wick probes beyond `±1σ` or S&D proximal, but body **closes back inside**.\n- **Acceptance**: Full candle closes cleanly beyond the level and holds on retest.',
    when_not_to_trade: [
      'Candle has not closed yet (intrabar repainting risk).',
      'Live spread exceeds max_spread threshold.',
    ],
  },
  {
    id: 'fvae_setup',
    title: 'FVAE — Failed Value Area Extension',
    category: 'SETUP',
    mode_tag: 'MODE_A',
    summary:
      'In Balance, price pokes above +1σ (or below -1σ) and closes back inside with rejection, targeting Session VWAP.',
    rules_markdown:
      '- **Regime**: `BALANCE` only.\n- **Trigger**: Rejection wick + close back inside `±1σ`.\n- **Target**: Session VWAP.',
    when_not_to_trade: [
      'Market is already in `PRICE_DISCOVERY` (2+ closes outside ±1σ).',
      'Daily profit lock (`daily_target_min`) has already disabled Mode A.',
    ],
  },
  {
    id: 'rtv_setup',
    title: 'RTV — Return to Value (Gated)',
    category: 'SETUP',
    mode_tag: 'MODE_A',
    summary:
      'After an extended move outside ±1σ closes back inside, wait for a retest of the band from the inside targeting VWAP.',
    rules_markdown:
      '- **Regime**: `BALANCE` (returning from prior extension).\n- **Trigger**: Retest of `±1σ` from inside without closing back outside.\n- **Target**: Session VWAP.',
    when_not_to_trade: [
      'Retest candle closes back outside `±1σ`.',
      'Fresh opposing Supply/Demand zone blocks the path to VWAP.',
    ],
  },
  {
    id: 'pdc_setup',
    title: 'PDC — Price Discovery Continuation',
    category: 'SETUP',
    mode_tag: 'MODE_B',
    summary:
      'Confirmed acceptance outside ±1σ; wait for pullback to retest the broken ±1σ band from the outside and hold.',
    rules_markdown:
      '- **Regime**: `PRICE_DISCOVERY`.\n- **Trigger**: Pullback touches `±1σ` from outside and closes in trend direction.\n- **Guard**: On SL hit, halt and require explicit sweep + shift before any reversal.',
    when_not_to_trade: [
      'Price closes back inside `±1σ` (failed discovery).',
      'Asian session (`allow_asian_entries = False`).',
    ],
  },
  {
    id: 'vwb_setup',
    title: 'VWB — VWAP Wave Bounce',
    category: 'SETUP',
    mode_tag: 'MODE_B',
    summary:
      'Directional session pullback to Session VWAP with a closed-candle rejection in the prevailing trend direction.',
    rules_markdown:
      '- **Context**: 4+ of last 5 closed candles on one side of VWAP.\n- **Trigger**: Pullback touches VWAP (±0.25 ATR) and closes in trend direction.',
    when_not_to_trade: [
      'Choppy session with repeated VWAP crosses.',
      'Spread spike above `max_spread`.',
    ],
  },
  {
    id: 'sd_zones_rules',
    title: 'Supply & Demand Freshness & Proximal/Distal Rules',
    category: 'SUPPLY_DEMAND',
    mode_tag: 'CONFLUENCE',
    summary:
      'Map DBR/RBR/RBD/DBD bases (1-5 small candles) before >=1.5x ATR leg-out. Use Refined Body-to-Wick Proximal/Distal.',
    rules_markdown:
      '- **Proximal**: Closest edge to live price (body edge).\n- **Distal**: Farthest edge (outer wick — invalidation if a candle closes beyond it).\n- **Freshness**: `0` touches = FRESH, `1` = TESTED, `2+` = STALE/BLOCKED.',
    when_not_to_trade: [
      'Zone width > 1.5 × ATR(14) (poor R:R).',
      'Zone has been tested 2+ times or broken by a candle close past Distal.',
    ],
  },
];

async function resolveBridgeUrl(): Promise<string | null> {
  try {
    const r = await fetch(`${LOCAL_BRIDGE}/health`, { cache: 'no-store' });
    if (r.ok) return LOCAL_BRIDGE;
  } catch {}
  try {
    const gh = await fetch(`${GITHUB_RAW_TUNNEL_JSON}?t=${Date.now()}`, { cache: 'no-store' });
    if (gh.ok) {
      const j = await gh.json();
      if (j?.tunnel_url) return String(j.tunnel_url).replace(/\/+$/, '');
    }
  } catch {}
  return null;
}

export async function GET(req: NextRequest) {
  const qs = req.nextUrl.searchParams.toString();
  const base = await resolveBridgeUrl();
  if (base) {
    try {
      const res = await fetch(`${base}/academy/overview${qs ? `?${qs}` : ''}`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        return NextResponse.json({ source: 'bridge', ...data });
      }
    } catch {}
  }
  return NextResponse.json({
    source: 'fallback',
    lessons: SEEDED_LESSONS,
    snapshots: [],
    notes: [],
    analytics: {
      total_trades: 0,
      win_rate: 0,
      expectancy_usd: 0,
      profit_factor: 0,
      max_drawdown_usd: 0,
      avg_mae_usd: 0,
      net_pnl_usd: 0,
    },
  });
}

export async function POST(req: NextRequest) {
  const body = await req.json();
  const base = await resolveBridgeUrl();
  if (base) {
    try {
      const res = await fetch(`${base}/academy/notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        return NextResponse.json(await res.json());
      }
    } catch {}
  }
  return NextResponse.json({
    status: 'local_only',
    note: { ...body, updated_at: new Date().toISOString() },
  });
}
