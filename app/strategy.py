"""방향 판단 + 트레일링 SL 계산 (순수 함수, 테스트 가능)."""
from __future__ import annotations

import math
import time

from .indicators import atr, efficiency_ratio, ema_series


def _sign(x: float) -> int:
    return 1 if x > 0 else -1 if x < 0 else 0


def price_ago(tick_hist, now: float, window: float):
    """window 초 전의 가격 (tick_hist: (t, bid) 오래된 순)."""
    target = now - window
    for t, p in tick_hist:
        if t >= target:
            return p
    return tick_hist[-1][1] if tick_hist else None


def compute_features(bars, tick_hist, bid: float, ask: float, now: float, cfg):
    closes = [b[4] for b in bars]
    need = max(cfg.ema_slow, cfg.atr_period, cfg.er_period) + 3
    if len(closes) < need:
        return None
    window = closes[-(cfg.ema_slow * 4):]
    ef = ema_series(window, cfg.ema_fast)
    es = ema_series(window, cfg.ema_slow)
    a = atr(list(bars)[-(cfg.atr_period * 3 + 1):], cfg.atr_period)
    if a <= 0:
        return None
    past = price_ago(tick_hist, now, cfg.momentum_window_sec)
    mom = (bid - past) / a if past is not None else 0.0
    hour = time.gmtime(now).tm_hour + time.gmtime(now).tm_min / 60.0
    return {
        "atr": a,
        "gap": (ef[-1] - es[-1]) / a,
        "slope": (ef[-1] - ef[-2]) / a,
        "mom": mom,
        "er": efficiency_ratio(closes, cfg.er_period),
        "spread_atr": (ask - bid) / a,
        "vol_bps": a / bid * 1e4 if bid else 0.0,
        "ret1": (closes[-1] - closes[-2]) / a,
        "ret3": (closes[-1] - closes[-4]) / a,
        "hour_sin": math.sin(2 * math.pi * hour / 24),
        "hour_cos": math.cos(2 * math.pi * hour / 24),
    }


def direction_from_features(f, cfg) -> tuple[int, float]:
    """세 가지(EMA 갭, EMA 기울기, 실시간 모멘텀)가 모두 같은 방향이고
    추세 품질(효율비)과 모멘텀 크기가 충분할 때만 방향을 낸다."""
    if f is None:
        return 0, 0.0
    votes = (_sign(f["gap"]), _sign(f["slope"]), _sign(f["mom"]))
    d = votes[0] if votes[0] != 0 and votes.count(votes[0]) == 3 else 0
    mm = max(cfg.min_momentum_atr, 1e-6)
    score = (math.tanh(abs(f["gap"])) + math.tanh(abs(f["mom"]) / (3 * mm)) + min(1.0, f["er"])) / 3
    if f["er"] < cfg.min_efficiency or abs(f["mom"]) < cfg.min_momentum_atr:
        d = 0
    return d, score


def compute_trailing_sl(side: int, entry: float, price: float, current_sl: float,
                        a: float, p, min_dist: float = 0.0, min_step: float = 0.0):
    """새 SL 을 반환 (개선되지 않으면 None). SL 은 절대 불리한 쪽으로 움직이지 않는다.

    side: 1 롱 / -1 숏, price: 청산 기준가 (롱=bid, 숏=ask), p: 설정(sl_atr, trail_atr 등)
    """
    if a <= 0:
        return None
    risk = p.sl_atr * a
    profit = (price - entry) * side
    if profit < p.breakeven_trigger_atr * a:
        return None
    r_mult = profit / risk if risk > 0 else 0.0
    # 1) 본전 + 잠금
    cand = entry + side * p.breakeven_lock_atr * a
    # 2) 트레일링: 수익이 커질수록 거리를 좁혀 이익을 더 많이 잠근다
    dist = p.trail_atr / (1.0 + p.trail_tighten * max(0.0, r_mult - 1.0))
    dist = max(p.min_trail_atr, dist) * a
    trail = price - side * dist
    cand = max(cand, trail) if side == 1 else min(cand, trail)
    # 브로커 최소 거리(stops level) 준수
    if min_dist > 0 and (price - cand) * side < min_dist:
        cand = price - side * min_dist
    if current_sl and (cand - current_sl) * side <= max(min_step, 0.0):
        return None
    return cand
