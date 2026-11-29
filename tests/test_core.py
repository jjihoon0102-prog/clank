import os
import random
import tempfile
from dataclasses import replace

from app.ai.learner import AILearner, OnlineLogit
from app.brokers.paper_broker import PaperBroker, SyntheticFeed
from app.config import StrategyConfig, update_from_dict
from app.engine import TradingEngine
from app.storage import Storage
from app.strategy import compute_trailing_sl


def test_trailing_only_moves_in_profit_direction():
    cfg = StrategyConfig()
    a = 1.0
    # 롱: 수익이 트리거 미만이면 움직이지 않음
    assert compute_trailing_sl(1, 100, 100.3, 98.4, a, cfg) is None
    sl = 98.4
    for price in [100.7, 101.5, 102.5, 101.0, 103.5]:
        new = compute_trailing_sl(1, 100, price, sl, a, cfg)
        if new is not None:
            assert new > sl and new < price
            sl = new
    assert sl > 100  # 본전 이상 잠금
    # 숏 대칭
    sl = 101.6
    for price in [99.3, 98.0, 99.0, 97.0]:
        new = compute_trailing_sl(-1, 100, price, sl, a, cfg)
        if new is not None:
            assert new < sl and new > price
            sl = new
    assert sl < 100


def test_trailing_tightens_with_profit():
    cfg = StrategyConfig()
    near = 100.8 - compute_trailing_sl(1, 100, 100.8, 0, 1.0, cfg)
    far = 105.0 - compute_trailing_sl(1, 100, 105.0, 0, 1.0, cfg)
    assert far < near


def test_config_limits():
    c = update_from_dict(StrategyConfig(), {"risk_per_trade_pct": 50, "recovery_multiplier": 9, "symbol": "X"})
    assert c.risk_per_trade_pct == 5.0 and c.recovery_multiplier == 2.0 and c.symbol == "XAUUSD"


def test_online_logit_learns():
    m = OnlineLogit(["a", "b"])
    rng = random.Random(1)
    for _ in range(3000):
        x = [rng.gauss(0, 1), rng.gauss(0, 1)]
        m.update(x, 1 if x[0] + 0.2 * rng.gauss(0, 1) > 0 else 0)
    assert m.predict([2, 0]) > 0.8 and m.predict([-2, 0]) < 0.2


def test_engine_backtest_runs_and_protects():
    tmp = tempfile.mkdtemp()
    st = Storage(os.path.join(tmp, "t.db"))
    learner = AILearner(os.path.join(tmp, "ai.json"))
    cfg = replace(StrategyConfig(), symbol="XAUUSD")
    br = PaperBroker("XAUUSD", realtime=False)
    eng = TradingEngine(br, cfg, st, learner, realtime=False, mode="backtest")
    eng.account = br.connect()
    eng.sym = br.symbol_info("XAUUSD")
    eng.trading_enabled = True
    feed = SyntheticFeed("XAUUSD", start_time=1_700_000_000.0, seed=11)
    sl_hist = {}
    for _ in range(int(12 * 3600 / 0.5)):
        tk = feed.next(0.5)
        br.feed_tick(tk)
        eng.on_tick(tk)
        p = eng.position
        if p:
            prev = sl_hist.get(p["ticket"])
            if prev is not None:
                assert (p["sl"] - prev) * p["side"] >= -1e-9, "SL 이 불리한 방향으로 움직임"
            sl_hist[p["ticket"]] = p["sl"]
    s = st.stats(mode="backtest")
    assert s["trades"] > 0
    # 1회 손실이 설정 리스크를 크게 넘지 않음 (갭/수수료 여유 포함)
    rows = st.recent(1000, mode="backtest")
    assert min(r["r_mult"] for r in rows) > -1.6
    snap = eng.snapshot()
    assert snap["ai"]["trade_model"]["samples"] > 0 and snap["ai"]["dir_model"]["samples"] > 0
