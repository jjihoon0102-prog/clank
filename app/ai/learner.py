"""실시간 온라인 학습 AI.

세 가지 모델이 매 순간 함께 학습한다.
1. DirectionModel  : 매 봉마다 "앞으로 N봉 뒤 가격이 오를까?"를 학습 (가장 많은 데이터)
2. TradeModel      : 매 거래(실거래 + 가상거래) 종료 시 "이 신호가 이길까?"를 학습
3. ParamBandit     : SL/트레일링 파라미터 조합별 평균 R 을 Thompson Sampling 으로 최적화
"""
from __future__ import annotations

import json
import math
import os
import random
import threading
from collections import deque
from dataclasses import replace

TRADE_FEATURES = ["gap", "slope", "mom", "er", "spread_atr", "vol_bps", "hour_sin", "hour_cos",
                  "score", "pup", "ret1", "ret3"]
DIR_FEATURES = ["gap", "slope", "mom", "er_signed", "spread_atr", "vol_bps", "hour_sin", "hour_cos",
                "ret1", "ret3"]

ARM_GRID = [
    {"sl_atr": s, "trail_atr": t, "breakeven_trigger_atr": b}
    for s in (1.2, 1.6, 2.2) for t in (0.8, 1.2) for b in (0.5, 0.9)
]


def _sigmoid(z: float) -> float:
    if z < -35:
        return 1e-15
    if z > 35:
        return 1 - 1e-15
    return 1.0 / (1.0 + math.exp(-z))


class OnlineLogit:
    """표준화 + L2 + 리플레이를 갖춘 온라인 로지스틱 회귀."""

    def __init__(self, names, lr=0.05, l2=1e-4, replay_size=1500):
        self.names = list(names)
        n = len(self.names)
        self.w = [0.0] * (n + 1)
        self.mean = [0.0] * n
        self.m2 = [0.0] * n
        self.count = 0
        self.seen = 0
        self.lr = lr
        self.l2 = l2
        self.replay = deque(maxlen=replay_size)
        self.recent = deque(maxlen=200)  # (p, y)

    def _std(self, i):
        if self.count < 2:
            return 1.0
        return max(math.sqrt(self.m2[i] / (self.count - 1)), 1e-9)

    def _norm(self, x):
        return [max(-5.0, min(5.0, (x[i] - self.mean[i]) / self._std(i))) for i in range(len(x))]

    def _observe(self, x):
        self.count += 1
        for i, v in enumerate(x):
            d = v - self.mean[i]
            self.mean[i] += d / self.count
            self.m2[i] += d * (v - self.mean[i])

    def predict(self, x) -> float:
        xn = self._norm(x)
        return _sigmoid(self.w[0] + sum(w * v for w, v in zip(self.w[1:], xn)))

    def _sgd(self, x, y, weight, lr):
        xn = self._norm(x)
        p = _sigmoid(self.w[0] + sum(w * v for w, v in zip(self.w[1:], xn)))
        g = (p - y) * weight
        self.w[0] -= lr * g
        for i, v in enumerate(xn):
            self.w[i + 1] -= lr * (g * v + self.l2 * self.w[i + 1])

    def update(self, x, y, weight=1.0):
        self.recent.append((self.predict(x), y))  # 학습 전 예측 → 정직한 정확도 측정
        self._observe(x)
        lr = max(self.lr * 0.25, self.lr / math.sqrt(1 + self.seen / 300))
        self._sgd(x, y, weight, lr)
        self.replay.append((list(x), y, weight))
        self.seen += 1
        if self.seen % 25 == 0 and len(self.replay) > 50:  # 과거 경험 재학습
            batch = random.sample(list(self.replay), min(300, len(self.replay)))
            for bx, by, bw in batch:
                self._sgd(bx, by, bw, lr * 0.3)

    def metrics(self):
        if not self.recent:
            return {"accuracy": None, "brier": None, "base_rate": None}
        n = len(self.recent)
        acc = sum(1 for p, y in self.recent if (p >= 0.5) == (y == 1)) / n
        brier = sum((p - y) ** 2 for p, y in self.recent) / n
        base = sum(y for _, y in self.recent) / n
        return {"accuracy": round(acc, 3), "brier": round(brier, 4), "base_rate": round(base, 3)}

    def to_dict(self):
        return {"names": self.names, "w": self.w, "mean": self.mean, "m2": self.m2, "count": self.count,
                "seen": self.seen, "replay": list(self.replay), "recent": list(self.recent)}

    def load_dict(self, d):
        if d.get("names") != self.names:
            return  # 특성 구성이 바뀌면 처음부터
        self.w, self.mean, self.m2 = d["w"], d["mean"], d["m2"]
        self.count, self.seen = d["count"], d["seen"]
        self.replay = deque([tuple(r) for r in d.get("replay", [])], maxlen=self.replay.maxlen)
        self.recent = deque([tuple(r) for r in d.get("recent", [])], maxlen=200)


class ParamBandit:
    def __init__(self, arms):
        self.arms = arms
        self.stats = [{"n": 0, "mean": 0.0, "m2": 0.0} for _ in arms]

    def select(self) -> int:
        best, best_v = 0, -1e9
        for i, s in enumerate(self.stats):
            n = s["n"]
            var = s["m2"] / (n - 1) if n > 1 else 1.0
            sd = math.sqrt(max(var, 0.05) / (n + 1))
            v = random.gauss(s["mean"] * n / (n + 1), sd)
            if v > best_v:
                best, best_v = i, v
        return best

    def update(self, i: int, reward: float):
        if i is None or not (0 <= i < len(self.stats)):
            return
        r = max(-3.0, min(6.0, reward))
        s = self.stats[i]
        s["n"] += 1
        d = r - s["mean"]
        s["mean"] += d / s["n"]
        s["m2"] += d * (r - s["mean"])

    def best(self):
        cands = [(s["mean"], i) for i, s in enumerate(self.stats) if s["n"] >= 5]
        return max(cands)[1] if cands else None


class AILearner:
    def __init__(self, path: str | None = None, horizon: int = 5):
        self.path = path
        self.lock = threading.RLock()
        self.trade_model = OnlineLogit(TRADE_FEATURES, lr=0.05)
        self.dir_model = OnlineLogit(DIR_FEATURES, lr=0.03, replay_size=3000)
        self.bandit = ParamBandit(ARM_GRID)
        self.horizon = horizon
        self.pending = deque()  # (x, close) 방향모델 라벨 대기
        self.real_trades = 0
        self.virtual_trades = 0
        self._dirty = 0
        self.load()

    # ---------- 특성 ----------
    @staticmethod
    def dir_vector(f):
        return [f["gap"], f["slope"], f["mom"], f["er"] * (1 if f["gap"] >= 0 else -1), f["spread_atr"],
                f["vol_bps"], f["hour_sin"], f["hour_cos"], f["ret1"], f["ret3"]]

    @staticmethod
    def trade_vector(f, d, score, pup):
        pu = (pup - 0.5) * 2 * d if pup is not None else 0.0
        return [f["gap"] * d, f["slope"] * d, f["mom"] * d, f["er"], f["spread_atr"], f["vol_bps"],
                f["hour_sin"], f["hour_cos"], score, pu, f["ret1"] * d, f["ret3"] * d]

    # ---------- 방향 모델: 매 봉 학습 ----------
    def on_bar_close(self, f, close: float):
        if f is None:
            return
        with self.lock:
            self.pending.append((self.dir_vector(f), close))
            if len(self.pending) > self.horizon:
                x, c0 = self.pending.popleft()
                self.dir_model.update(x, 1 if close > c0 else 0)
                self._dirty += 1

    def prob_up(self, f):
        with self.lock:
            return self.dir_model.predict(self.dir_vector(f)) if f else 0.5

    def dir_ready(self, warmup: int) -> bool:
        return self.dir_model.seen >= warmup

    # ---------- 거래 모델 ----------
    def win_prob(self, f, d, score, pup):
        with self.lock:
            return self.trade_model.predict(self.trade_vector(f, d, score, pup))

    def trade_ready(self, warmup: int) -> bool:
        return self.trade_model.seen >= warmup

    def learn_trade(self, f, d, score, pup, r_mult: float, arm, virtual: bool):
        with self.lock:
            x = self.trade_vector(f, d, score, pup)
            w = (0.5 if virtual else 1.0) * min(2.0, 0.5 + abs(r_mult))
            self.trade_model.update(x, 1 if r_mult > 0 else 0, w)
            if arm is not None:
                self.bandit.update(arm, r_mult)
            if virtual:
                self.virtual_trades += 1
            else:
                self.real_trades += 1
            self._dirty += 10

    def choose_params(self, cfg):
        if not cfg.bandit_enabled:
            return None, cfg
        with self.lock:
            i = self.bandit.select()
        return i, replace(cfg, **ARM_GRID[i])

    # ---------- 상태 ----------
    def snapshot(self):
        with self.lock:
            tm = self.trade_model
            weights = sorted(zip(tm.names, tm.w[1:]), key=lambda kv: -abs(kv[1]))
            best = self.bandit.best()
            return {
                "trade_model": {"samples": tm.seen, **tm.metrics(),
                                "weights": [{"name": k, "w": round(v, 3)} for k, v in weights]},
                "dir_model": {"samples": self.dir_model.seen, **self.dir_model.metrics()},
                "real_trades": self.real_trades,
                "virtual_trades": self.virtual_trades,
                "bandit": [{**ARM_GRID[i], "n": s["n"], "mean_r": round(s["mean"], 3)}
                           for i, s in enumerate(self.bandit.stats)],
                "best_arm": ARM_GRID[best] if best is not None else None,
            }

    def save(self, force=False):
        if not self.path or (not force and self._dirty < 20):
            return
        with self.lock:
            data = {"trade_model": self.trade_model.to_dict(), "dir_model": self.dir_model.to_dict(),
                    "bandit": self.bandit.stats, "real_trades": self.real_trades,
                    "virtual_trades": self.virtual_trades}
            self._dirty = 0
        os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(tmp, self.path)

    def load(self):
        if not self.path or not os.path.exists(self.path):
            return
        try:
            with open(self.path, encoding="utf-8") as f:
                d = json.load(f)
            self.trade_model.load_dict(d["trade_model"])
            self.dir_model.load_dict(d["dir_model"])
            if len(d.get("bandit", [])) == len(ARM_GRID):
                self.bandit.stats = d["bandit"]
            self.real_trades = d.get("real_trades", 0)
            self.virtual_trades = d.get("virtual_trades", 0)
        except Exception:
            pass

    def reset(self):
        with self.lock:
            self.trade_model = OnlineLogit(TRADE_FEATURES, lr=0.05)
            self.dir_model = OnlineLogit(DIR_FEATURES, lr=0.03, replay_size=3000)
            self.bandit = ParamBandit(ARM_GRID)
            self.pending.clear()
            self.real_trades = self.virtual_trades = 0
            self._dirty = 100
        self.save(force=True)
