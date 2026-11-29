"""틱 → 봉 집계 및 기본 지표 (외부 의존성 없음)."""
from __future__ import annotations

from collections import deque


class BarBuilder:
    """bid 가격으로 OHLC 봉을 만든다. 마지막 봉은 실시간으로 갱신된다."""

    def __init__(self, timeframe_sec: int, maxlen: int = 600):
        self.tf = int(timeframe_sec)
        self.bars: deque[list] = deque(maxlen=maxlen)  # [t, o, h, l, c]

    def seed(self, bars) -> None:
        self.bars.clear()
        for b in bars:
            self.bars.append([int(b[0]), float(b[1]), float(b[2]), float(b[3]), float(b[4])])

    def update(self, t: float, price: float) -> bool:
        """틱 반영. 새 봉이 시작되면 True."""
        bt = int(t // self.tf * self.tf)
        if self.bars and bt <= self.bars[-1][0]:
            b = self.bars[-1]
            b[2] = max(b[2], price)
            b[3] = min(b[3], price)
            b[4] = price
            return False
        self.bars.append([bt, price, price, price, price])
        return len(self.bars) > 1

    def __len__(self) -> int:
        return len(self.bars)


def ema_series(values, period: int) -> list[float]:
    if not values:
        return []
    k = 2.0 / (period + 1)
    out = [values[0]]
    for v in values[1:]:
        out.append(out[-1] + k * (v - out[-1]))
    return out


def atr(bars, period: int) -> float:
    """Wilder ATR."""
    if len(bars) < 2:
        return 0.0
    trs = []
    prev_c = bars[0][4]
    for b in list(bars)[1:]:
        h, l, c = b[2], b[3], b[4]
        trs.append(max(h - l, abs(h - prev_c), abs(l - prev_c)))
        prev_c = c
    if len(trs) < period:
        return sum(trs) / len(trs)
    a = sum(trs[:period]) / period
    for tr in trs[period:]:
        a = (a * (period - 1) + tr) / period
    return a


def efficiency_ratio(closes, period: int) -> float:
    """Kaufman 효율비: 1 = 일직선 추세, 0 = 완전 횡보."""
    if len(closes) <= period:
        return 0.0
    seg = list(closes)[-(period + 1):]
    direction = abs(seg[-1] - seg[0])
    noise = sum(abs(seg[i] - seg[i - 1]) for i in range(1, len(seg)))
    return direction / noise if noise > 0 else 0.0
