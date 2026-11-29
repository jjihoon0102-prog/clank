"""거래 기록 (SQLite)."""
from __future__ import annotations

import json
import os
import sqlite3
import threading

SCHEMA = """
CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket INTEGER, symbol TEXT, side INTEGER, volume REAL,
    entry REAL, exit REAL, sl_init REAL, sl_final REAL,
    open_time REAL, close_time REAL, profit REAL, r_mult REAL,
    prob REAL, pup REAL, arm INTEGER, reason TEXT, virtual INTEGER DEFAULT 0,
    mode TEXT, features TEXT
);
CREATE INDEX IF NOT EXISTS idx_trades_close ON trades(close_time);
"""


class Storage:
    def __init__(self, path: str):
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.lock = threading.Lock()
        with self.lock:
            self.conn.executescript(SCHEMA)
            self.conn.commit()

    def insert_trade(self, t: dict) -> None:
        cols = ["ticket", "symbol", "side", "volume", "entry", "exit", "sl_init", "sl_final", "open_time",
                "close_time", "profit", "r_mult", "prob", "pup", "arm", "reason", "virtual", "mode", "features"]
        row = dict(t)
        row["features"] = json.dumps(row.get("features")) if row.get("features") is not None else None
        with self.lock:
            self.conn.execute(f"INSERT INTO trades ({','.join(cols)}) VALUES ({','.join('?' * len(cols))})",
                              [row.get(c) for c in cols])
            self.conn.commit()

    def recent(self, limit=100, virtual=False, mode=None):
        q = "SELECT * FROM trades WHERE virtual=?"
        args = [1 if virtual else 0]
        if mode:
            q += " AND mode=?"
            args.append(mode)
        q += " ORDER BY id DESC LIMIT ?"
        args.append(limit)
        with self.lock:
            rows = self.conn.execute(q, args).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d.pop("features", None)
            out.append(d)
        return out

    def stats(self, virtual=False, mode=None, since=None):
        q = "SELECT profit, r_mult FROM trades WHERE virtual=?"
        args = [1 if virtual else 0]
        if mode:
            q += " AND mode=?"
            args.append(mode)
        if since is not None:
            q += " AND close_time>=?"
            args.append(since)
        q += " ORDER BY id"
        with self.lock:
            rows = self.conn.execute(q, args).fetchall()
        if virtual:  # 가상거래는 금액이 없으므로 R 기준
            return summarize([(r[1] or 0.0, r[1] or 0.0) for r in rows])
        return summarize([(r[0] or 0.0, r[1] or 0.0) for r in rows])

    def clear(self):
        with self.lock:
            self.conn.execute("DELETE FROM trades")
            self.conn.commit()


def summarize(rows):
    n = len(rows)
    if n == 0:
        return {"trades": 0, "wins": 0, "win_rate": None, "pnl": 0.0, "profit_factor": None,
                "avg_r": None, "max_drawdown": 0.0}
    wins = sum(1 for p, _ in rows if p > 0)
    gp = sum(p for p, _ in rows if p > 0)
    gl = -sum(p for p, _ in rows if p < 0)
    eq = peak = dd = 0.0
    for p, _ in rows:
        eq += p
        peak = max(peak, eq)
        dd = max(dd, peak - eq)
    return {"trades": n, "wins": wins, "win_rate": round(wins / n, 4), "pnl": round(sum(p for p, _ in rows), 2),
            "profit_factor": round(gp / gl, 3) if gl > 0 else None,
            "avg_r": round(sum(r for _, r in rows) / n, 3), "max_drawdown": round(dd, 2)}
