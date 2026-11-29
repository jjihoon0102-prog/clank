"""모의(시뮬레이션) 브로커: 실계좌 없이 전체 시스템을 테스트/학습시키는 용도.

- realtime=True : 실제 시간 흐름에 맞춰 가상 시세 생성 (웹앱 '모의' 모드)
- realtime=False: feed_tick() 으로 외부 틱 주입 (백테스트 / CSV 리플레이)
"""
from __future__ import annotations

import math
import random
import time

from .base import Broker

PROFILES = {
    "gold": dict(price=2650.0, digits=2, point=0.01, tick_size=0.01, tick_value=1.0, spread=0.12, vol=0.12),
    "jpy": dict(price=150.0, digits=3, point=0.001, tick_size=0.001, tick_value=0.67, spread=0.008, vol=0.006),
    "fx": dict(price=1.0850, digits=5, point=0.00001, tick_size=0.00001, tick_value=1.0, spread=0.00002, vol=0.000045),
}


def profile_for(symbol: str) -> dict:
    s = symbol.upper()
    if "XAU" in s or "GOLD" in s:
        return PROFILES["gold"]
    if "JPY" in s:
        return PROFILES["jpy"]
    return PROFILES["fx"]


class SyntheticFeed:
    """추세/횡보 국면이 바뀌는 가상 시세 (국면 전환 + 변동성 군집)."""

    def __init__(self, symbol: str, start_time: float | None = None, seed: int | None = None):
        self.p = profile_for(symbol)
        self.rng = random.Random(seed)
        self.mid = self.p["price"]
        self.t = start_time if start_time is not None else time.time()
        self.drift = 0.0
        self.volmult = 1.0

    def next(self, dt: float = 0.5) -> dict:
        rng, p = self.rng, self.p
        if rng.random() < dt / 1500:  # 평균 25분마다 국면 전환
            self.drift = rng.choice([0, 0, 1, -1]) * rng.uniform(0.01, 0.035) * p["vol"]
            self.volmult = rng.uniform(0.6, 1.8)
        self.t += dt
        self.mid += self.drift * dt + p["vol"] * self.volmult * math.sqrt(dt) * rng.gauss(0, 1)
        spread = p["spread"] * (1 + 0.4 * abs(rng.gauss(0, 1)))
        bid = round(self.mid - spread / 2, p["digits"])
        ask = round(max(bid + p["point"], self.mid + spread / 2), p["digits"])
        return {"time": self.t, "bid": bid, "ask": ask}


class PaperBroker(Broker):
    name = "paper"

    def __init__(self, symbol: str, balance: float = 10000.0, commission_per_lot: float = 7.0,
                 realtime: bool = True, seed: int | None = None):
        self.symbol = symbol
        self.p = profile_for(symbol)
        self.balance = balance
        self.commission = commission_per_lot
        self.realtime = realtime
        self.feed = SyntheticFeed(symbol, seed=seed)
        self._tick = None
        self._pos: dict[int, dict] = {}
        self._closed: dict[int, dict] = {}
        self._next_ticket = 1000
        self._last_real = time.time()

    # ---------------- 기본 ----------------
    def connect(self) -> dict:
        return {**self.account(), "algo_trading_enabled": True, "trade_allowed": True}

    def _profit(self, pos, price):
        return (price - pos["price_open"]) * pos["side"] * pos["volume"] / self.p["tick_size"] * self.p["tick_value"]

    def account(self) -> dict:
        floating = sum(self._profit(p, self._exit_price(p)) for p in self._pos.values()) if self._tick else 0.0
        eq = self.balance + floating
        return {"login": 0, "server": "PAPER", "name": "모의 계좌", "currency": "USD", "leverage": 500,
                "balance": round(self.balance, 2), "equity": round(eq, 2), "margin": 0.0,
                "margin_free": round(eq, 2), "profit": round(floating, 2)}

    def symbol_info(self, symbol: str) -> dict:
        p = self.p
        return {"digits": p["digits"], "point": p["point"], "tick_size": p["tick_size"],
                "tick_value": p["tick_value"], "volume_min": 0.01, "volume_max": 100.0, "volume_step": 0.01,
                "stops_level": 0.0, "freeze_level": 0.0, "contract_size": 100}

    def history_bars(self, symbol, timeframe_sec, count):
        if not self.realtime:
            return []
        # 과거 count 봉을 시뮬레이션으로 생성해 현재 시세와 연결
        start = time.time() - timeframe_sec * count
        self.feed.t = start
        bars, cur = [], None
        while self.feed.t < time.time():
            tk = self.feed.next(1.0)
            bt = int(tk["time"] // timeframe_sec * timeframe_sec)
            if cur is None or cur[0] != bt:
                if cur:
                    bars.append(tuple(cur))
                cur = [bt, tk["bid"], tk["bid"], tk["bid"], tk["bid"]]
            else:
                cur[2] = max(cur[2], tk["bid"]); cur[3] = min(cur[3], tk["bid"]); cur[4] = tk["bid"]
            self._tick = tk
        self._last_real = time.time()
        return bars

    # ---------------- 시세 ----------------
    def tick(self, symbol):
        if self.realtime:
            now = time.time()
            elapsed = min(now - self._last_real, 5.0)
            self._last_real = now
            steps = max(1, int(elapsed / 0.25))
            for _ in range(steps):
                self.feed_tick(self.feed.next(elapsed / steps))
        return dict(self._tick) if self._tick else None

    def feed_tick(self, tk: dict):
        self._tick = tk
        bid, ask = tk["bid"], tk["ask"]
        for t, pos in list(self._pos.items()):
            sl = pos["sl"]
            if not sl:
                continue
            if pos["side"] == 1 and bid <= sl:
                self._close_at(t, bid)  # 갭이면 SL 보다 불리하게 체결 (현실적)
            elif pos["side"] == -1 and ask >= sl:
                self._close_at(t, ask)

    def _exit_price(self, pos):
        return self._tick["bid"] if pos["side"] == 1 else self._tick["ask"]

    def _close_at(self, ticket, price):
        pos = self._pos.pop(ticket)
        profit = self._profit(pos, price) - self.commission * pos["volume"]
        self.balance += profit
        self._closed[ticket] = {"profit": profit, "price": price, "time": self._tick["time"]}

    # ---------------- 주문 ----------------
    def positions(self, symbol, magic):
        out = []
        for p in self._pos.values():
            if p["magic"] == magic:
                out.append({**p, "profit": self._profit(p, self._exit_price(p)), "tp": 0.0})
        return out

    def open(self, symbol, side, volume, sl, magic, comment=""):
        if not self._tick:
            return {"ok": False, "error": "시세 없음"}
        price = self._tick["ask"] if side == 1 else self._tick["bid"]
        if sl and (price - sl) * side <= 0:
            return {"ok": False, "error": "잘못된 SL"}
        t = self._next_ticket
        self._next_ticket += 1
        self._pos[t] = {"ticket": t, "side": side, "volume": volume, "price_open": price,
                        "sl": round(sl, self.p["digits"]), "time": self._tick["time"], "magic": magic}
        return {"ok": True, "ticket": t, "price": price, "volume": volume}

    def modify_sl(self, ticket, symbol, sl):
        pos = self._pos.get(ticket)
        if not pos:
            return {"ok": False, "error": "포지션 없음"}
        cur = self._exit_price(pos)
        if (cur - sl) * pos["side"] <= 0:
            return {"ok": False, "error": "SL 이 현재가를 넘음"}
        pos["sl"] = round(sl, self.p["digits"])
        return {"ok": True}

    def close(self, ticket, symbol):
        pos = self._pos.get(ticket)
        if not pos:
            return {"ok": True, "already": True}
        self._close_at(ticket, self._exit_price(pos))
        return {"ok": True}

    def closed_result(self, ticket):
        return self._closed.get(ticket)
