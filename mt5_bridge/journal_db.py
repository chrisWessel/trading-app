"""
Decoupled Trading Academy & Journal SQLite Storage (`mt5_bridge/journal_db.py`).

Tables:
  - lessons: Seeded VWAP Wave + Supply & Demand concept library with "When NOT to Trade" rules.
  - trade_snapshots: Closed trade / skipped setup OHLC context, VWAP/±1σ, ATR, S&D boxes, MAE, PnL.
  - journal_notes: Persistent Markdown notes per lesson or trade snapshot + daily review prompts.
"""

from __future__ import annotations

import json
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

DEFAULT_DB_PATH = Path(__file__).resolve().parent / "academy_journal.db"

SEED_LESSONS: List[Dict[str, Any]] = [
    {
        "id": "balance_vs_discovery",
        "title": "Balance vs. Price Discovery",
        "category": "VWAP_WAVE",
        "mode_tag": "BOTH",
        "summary": "Session VWAP ±1σ defines fair value (Balance). Acceptance outside ±1σ for N consecutive closed candles confirms Price Discovery.",
        "rules_markdown": (
            "- **Balance (Mode A)**: Price rotates between `-1σ` and `+1σ` around Session VWAP.\n"
            "- **Price Discovery (Mode B)**: `N >= 2` consecutive closed candles outside `±1σ` or `>= 1.25x ATR` extension."
        ),
        "when_not_to_trade": [
            "±1σ band width is narrower than 0.60 × ATR(14) (compressed chop).",
            "VWAP crosses exceed 5 times in the last 20 closed candles.",
            "During the first 15 minutes of session open or macro news spikes.",
        ],
    },
    {
        "id": "acceptance_vs_rejection",
        "title": "Acceptance vs. Rejection",
        "category": "VWAP_WAVE",
        "mode_tag": "BOTH",
        "summary": "Never trade intrabar wicks. Wait for the candle to CLOSE to confirm whether price accepted or rejected a band/zone.",
        "rules_markdown": (
            "- **Rejection**: Wick probes beyond `±1σ` or S&D proximal, but body **closes back inside**.\n"
            "- **Acceptance**: Full candle closes cleanly beyond the level and holds on retest."
        ),
        "when_not_to_trade": [
            "Candle has not closed yet (intrabar repainting risk).",
            "Live spread exceeds max_spread threshold.",
        ],
    },
    {
        "id": "fvae_setup",
        "title": "FVAE — Failed Value Area Extension",
        "category": "SETUP",
        "mode_tag": "MODE_A",
        "summary": "In Balance, price pokes above +1σ (or below -1σ) and closes back inside with rejection, targeting Session VWAP.",
        "rules_markdown": (
            "- **Regime**: `BALANCE` only.\n"
            "- **Trigger**: Rejection wick + close back inside `±1σ`.\n"
            "- **Target**: Session VWAP."
        ),
        "when_not_to_trade": [
            "Market is already in `PRICE_DISCOVERY` (2+ closes outside ±1σ).",
            "Daily profit lock (`daily_target_min`) has already disabled Mode A.",
        ],
    },
    {
        "id": "rtv_setup",
        "title": "RTV — Return to Value (Gated)",
        "category": "SETUP",
        "mode_tag": "MODE_A",
        "summary": "After an extended move outside ±1σ closes back inside, wait for a retest of the band from the inside targeting VWAP.",
        "rules_markdown": (
            "- **Regime**: `BALANCE` (returning from prior extension).\n"
            "- **Trigger**: Retest of `±1σ` from inside without closing back outside.\n"
            "- **Target**: Session VWAP."
        ),
        "when_not_to_trade": [
            "Retest candle closes back outside `±1σ`.",
            "Fresh opposing Supply/Demand zone blocks the path to VWAP.",
        ],
    },
    {
        "id": "pdc_setup",
        "title": "PDC — Price Discovery Continuation",
        "category": "SETUP",
        "mode_tag": "MODE_B",
        "summary": "Confirmed acceptance outside ±1σ; wait for pullback to retest the broken ±1σ band from the outside and hold.",
        "rules_markdown": (
            "- **Regime**: `PRICE_DISCOVERY`.\n"
            "- **Trigger**: Pullback touches `±1σ` from outside and closes in trend direction.\n"
            "- **Guard**: On SL hit, halt and require explicit sweep + shift before any reversal."
        ),
        "when_not_to_trade": [
            "Price closes back inside `±1σ` (failed discovery).",
            "Asian session (`allow_asian_entries = False`).",
        ],
    },
    {
        "id": "vwb_setup",
        "title": "VWB — VWAP Wave Bounce",
        "category": "SETUP",
        "mode_tag": "MODE_B",
        "summary": "Directional session pullback to Session VWAP with a closed-candle rejection in the prevailing trend direction.",
        "rules_markdown": (
            "- **Context**: 4+ of last 5 closed candles on one side of VWAP.\n"
            "- **Trigger**: Pullback touches VWAP (±0.25 ATR) and closes in trend direction."
        ),
        "when_not_to_trade": [
            "Choppy session with repeated VWAP crosses.",
            "Spread spike above `max_spread`.",
        ],
    },
    {
        "id": "sd_zones_rules",
        "title": "Supply & Demand Freshness & Proximal/Distal Rules",
        "category": "SUPPLY_DEMAND",
        "mode_tag": "CONFLUENCE",
        "summary": "Map DBR/RBR/RBD/DBD bases (1-5 small candles) before >=1.5x ATR leg-out. Use Refined Body-to-Wick Proximal/Distal.",
        "rules_markdown": (
            "- **Proximal**: Closest edge to live price (body edge).\n"
            "- **Distal**: Farthest edge (outer wick — invalidation if a candle closes beyond it).\n"
            "- **Freshness**: `0` touches = FRESH, `1` = TESTED, `2+` = STALE/BLOCKED."
        ),
        "when_not_to_trade": [
            "Zone width > 1.5 × ATR(14) (poor R:R).",
            "Zone has been tested 2+ times or broken by a candle close past Distal.",
        ],
    },
]


class JournalDatabase:
    """Thread-safe SQLite store for Academy lessons, trade snapshots, and Markdown notes."""

    def __init__(self, db_path: Path | str = DEFAULT_DB_PATH) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()
        self._seed_lessons()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path))
        conn.row_factory = sqlite3.Row
        return conn

    def _init_schema(self) -> None:
        with closing(self._connect()) as conn:
            with conn:
                conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS lessons (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    category TEXT NOT NULL,
                    mode_tag TEXT NOT NULL,
                    summary TEXT NOT NULL,
                    rules_markdown TEXT NOT NULL,
                    when_not_to_trade_json TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS trade_snapshots (
                    id TEXT PRIMARY KEY,
                    basket_id TEXT NOT NULL,
                    client_order_id TEXT NOT NULL,
                    symbol TEXT NOT NULL,
                    mode TEXT NOT NULL,
                    setup_tag TEXT NOT NULL,
                    regime TEXT NOT NULL,
                    session_tag TEXT NOT NULL,
                    side TEXT NOT NULL,
                    status TEXT NOT NULL,
                    entry_price REAL,
                    exit_price REAL,
                    sl_price REAL,
                    tp_price REAL,
                    computed_lot REAL NOT NULL,
                    live_equity REAL NOT NULL,
                    mae_usd REAL NOT NULL DEFAULT 0.0,
                    net_pnl_usd REAL NOT NULL DEFAULT 0.0,
                    exit_reason TEXT,
                    zone_id TEXT,
                    zone_tests INTEGER DEFAULT 0,
                    opened_at TEXT NOT NULL,
                    closed_at TEXT,
                    candles_json TEXT NOT NULL,
                    vwap_series_json TEXT NOT NULL,
                    sd_zones_json TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS journal_notes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ref_type TEXT NOT NULL,
                    ref_id TEXT NOT NULL,
                    market_state TEXT DEFAULT '',
                    rule_adherence TEXT DEFAULT '',
                    tomorrow_adjustment TEXT DEFAULT '',
                    markdown_body TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                """
            )

    def _seed_lessons(self) -> None:
        with closing(self._connect()) as conn:
            with conn:
                for item in SEED_LESSONS:
                    conn.execute(
                        """
                        INSERT OR REPLACE INTO lessons
                        (id, title, category, mode_tag, summary, rules_markdown, when_not_to_trade_json)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            item["id"],
                            item["title"],
                            item["category"],
                            item["mode_tag"],
                            item["summary"],
                            item["rules_markdown"],
                            json.dumps(item["when_not_to_trade"]),
                        ),
                    )

    def list_lessons(self) -> List[Dict[str, Any]]:
        with closing(self._connect()) as conn:
            rows = conn.execute("SELECT * FROM lessons").fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d["when_not_to_trade"] = json.loads(d.pop("when_not_to_trade_json", "[]"))
                out.append(d)
            return out

    def insert_trade_snapshot(self, snap: Dict[str, Any]) -> None:
        with closing(self._connect()) as conn:
            with conn:
                conn.execute(
                """
                INSERT OR REPLACE INTO trade_snapshots (
                    id, basket_id, client_order_id, symbol, mode, setup_tag, regime,
                    session_tag, side, status, entry_price, exit_price, sl_price, tp_price,
                    computed_lot, live_equity, mae_usd, net_pnl_usd, exit_reason,
                    zone_id, zone_tests, opened_at, closed_at,
                    candles_json, vwap_series_json, sd_zones_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    snap["id"],
                    snap["basket_id"],
                    snap["client_order_id"],
                    snap["symbol"],
                    snap["mode"],
                    snap["setup_tag"],
                    snap["regime"],
                    snap["session_tag"],
                    snap["side"],
                    snap["status"],
                    snap.get("entry_price"),
                    snap.get("exit_price"),
                    snap.get("sl_price"),
                    snap.get("tp_price"),
                    snap["computed_lot"],
                    snap["live_equity"],
                    snap.get("mae_usd", 0.0),
                    snap.get("net_pnl_usd", 0.0),
                    snap.get("exit_reason"),
                    snap.get("zone_id"),
                    snap.get("zone_tests", 0),
                    snap["opened_at"],
                    snap.get("closed_at"),
                    json.dumps(snap.get("candles", [])),
                    json.dumps(snap.get("vwap_series", [])),
                    json.dumps(snap.get("sd_zones", [])),
                ),
            )

    def list_trade_snapshots(
        self,
        mode: Optional[str] = None,
        setup_tag: Optional[str] = None,
        session_tag: Optional[str] = None,
        regime: Optional[str] = None,
        outcome: Optional[str] = None,
        limit: int = 100,
    ) -> List[Dict[str, Any]]:
        query = "SELECT * FROM trade_snapshots WHERE 1=1"
        params: List[Any] = []
        if mode:
            query += " AND mode = ?"
            params.append(mode)
        if setup_tag:
            query += " AND setup_tag = ?"
            params.append(setup_tag)
        if session_tag:
            query += " AND session_tag = ?"
            params.append(session_tag)
        if regime:
            query += " AND regime = ?"
            params.append(regime)
        if outcome == "WIN":
            query += " AND net_pnl_usd > 0"
        elif outcome == "LOSS":
            query += " AND net_pnl_usd < 0"
        elif outcome == "SKIPPED":
            query += " AND status = 'SKIPPED'"
        query += " ORDER BY opened_at DESC LIMIT ?"
        params.append(limit)

        with closing(self._connect()) as conn:
            rows = conn.execute(query, params).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d["candles"] = json.loads(d.pop("candles_json", "[]"))
                d["vwap_series"] = json.loads(d.pop("vwap_series_json", "[]"))
                d["sd_zones"] = json.loads(d.pop("sd_zones_json", "[]"))
                out.append(d)
            return out

    def upsert_note(
        self,
        ref_type: str,
        ref_id: str,
        markdown_body: str,
        market_state: str = "",
        rule_adherence: str = "",
        tomorrow_adjustment: str = "",
    ) -> Dict[str, Any]:
        now_iso = datetime.now(timezone.utc).isoformat()
        with closing(self._connect()) as conn:
            with conn:
                existing = conn.execute(
                "SELECT id FROM journal_notes WHERE ref_type = ? AND ref_id = ?",
                (ref_type, ref_id),
            ).fetchone()
            if existing:
                conn.execute(
                    """
                    UPDATE journal_notes
                    SET markdown_body = ?, market_state = ?, rule_adherence = ?,
                        tomorrow_adjustment = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (markdown_body, market_state, rule_adherence, tomorrow_adjustment, now_iso, existing["id"]),
                )
            else:
                conn.execute(
                    """
                    INSERT INTO journal_notes
                    (ref_type, ref_id, market_state, rule_adherence, tomorrow_adjustment, markdown_body, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (ref_type, ref_id, market_state, rule_adherence, tomorrow_adjustment, markdown_body, now_iso),
                )
            row = conn.execute(
                "SELECT * FROM journal_notes WHERE ref_type = ? AND ref_id = ?",
                (ref_type, ref_id),
            ).fetchone()
            return dict(row)

    def list_notes(self, ref_type: Optional[str] = None, ref_id: Optional[str] = None) -> List[Dict[str, Any]]:
        query = "SELECT * FROM journal_notes WHERE 1=1"
        params: List[Any] = []
        if ref_type:
            query += " AND ref_type = ?"
            params.append(ref_type)
        if ref_id:
            query += " AND ref_id = ?"
            params.append(ref_id)
        query += " ORDER BY updated_at DESC"
        with closing(self._connect()) as conn:
            return [dict(r) for r in conn.execute(query, params).fetchall()]

    def compute_analytics(self) -> Dict[str, Any]:
        snaps = [s for s in self.list_trade_snapshots(limit=500) if s["status"] == "CLOSED"]
        if not snaps:
            return {
                "total_trades": 0,
                "win_rate": 0.0,
                "expectancy_usd": 0.0,
                "profit_factor": 0.0,
                "max_drawdown_usd": 0.0,
                "avg_mae_usd": 0.0,
                "net_pnl_usd": 0.0,
            }
        pnls = [float(s["net_pnl_usd"] or 0.0) for s in snaps]
        wins = [p for p in pnls if p > 0]
        losses = [abs(p) for p in pnls if p < 0]
        gross_win = sum(wins)
        gross_loss = sum(losses)
        profit_factor = round(gross_win / gross_loss, 2) if gross_loss > 0 else (99.0 if gross_win > 0 else 0.0)

        # Max drawdown on chronological equity curve
        peak = 0.0
        eq = 0.0
        max_dd = 0.0
        for p in reversed(pnls):
            eq += p
            peak = max(peak, eq)
            max_dd = max(max_dd, peak - eq)

        maes = [float(s["mae_usd"] or 0.0) for s in snaps]
        return {
            "total_trades": len(snaps),
            "win_rate": round(len(wins) / len(snaps) * 100.0, 1),
            "expectancy_usd": round(sum(pnls) / len(snaps), 2),
            "profit_factor": profit_factor,
            "max_drawdown_usd": round(max_dd, 2),
            "avg_mae_usd": round(sum(maes) / len(maes), 2),
            "net_pnl_usd": round(sum(pnls), 2),
        }
