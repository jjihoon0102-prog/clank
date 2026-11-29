"""백테스트 / AI 사전학습.

  python backtest.py --hours 72                 # 가상 시세
  python backtest.py --csv ticks.csv            # 실제 틱 (time,bid,ask 또는 MT5 틱 내보내기 형식)
  python backtest.py --csv ticks.csv --train    # 결과 AI 상태를 data/ 에 저장 → 실거래 전 사전학습

주의: 가상 시세 결과는 시스템 동작 검증용이며 실제 시장 수익을 의미하지 않습니다.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import logging
import os
import tempfile
from dataclasses import replace

from app.ai.learner import AILearner
from app.brokers.paper_broker import PaperBroker, SyntheticFeed
from app.config import StrategyConfig
from app.engine import TradingEngine
from app.storage import Storage


def read_csv_ticks(path):
    with open(path, newline="", encoding="utf-8-sig") as f:
        sample = f.read(4096)
        f.seek(0)
        dialect = csv.Sniffer().sniff(sample, delimiters=",\t;")
        rows = csv.reader(f, dialect)
        header = [h.strip("<>").lower() for h in next(rows)]
        idx = {h: i for i, h in enumerate(header)}
        last_bid = last_ask = None
        for r in rows:
            if not r:
                continue
            if "date" in idx and "time" in idx:  # MT5 내보내기: <DATE> <TIME> <BID> <ASK>
                s = f"{r[idx['date']]} {r[idx['time']]}"
                t = None
                for fmt in ("%Y.%m.%d %H:%M:%S.%f", "%Y.%m.%d %H:%M:%S", "%Y-%m-%d %H:%M:%S.%f", "%Y-%m-%d %H:%M:%S"):
                    try:
                        t = dt.datetime.strptime(s, fmt).replace(tzinfo=dt.timezone.utc).timestamp()
                        break
                    except ValueError:
                        pass
                if t is None:
                    continue
            else:
                v = r[idx["time"]]
                t = float(v) if v.replace(".", "", 1).isdigit() else dt.datetime.fromisoformat(v).timestamp()
                if t > 1e11:
                    t /= 1000.0
            bid = r[idx["bid"]].strip() if "bid" in idx else ""
            ask = r[idx["ask"]].strip() if "ask" in idx else ""
            last_bid = float(bid) if bid else last_bid
            last_ask = float(ask) if ask else last_ask
            if last_bid and last_ask:
                yield {"time": t, "bid": last_bid, "ask": last_ask}


def synthetic_ticks(symbol, hours, seed):
    feed = SyntheticFeed(symbol, start_time=1_700_000_000.0, seed=seed)
    for _ in range(int(hours * 3600 / 0.5)):
        yield feed.next(0.5)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--symbol", default="XAUUSD")
    ap.add_argument("--hours", type=float, default=72)
    ap.add_argument("--csv")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--balance", type=float, default=10000)
    ap.add_argument("--train", action="store_true", help="학습된 AI 상태를 data/ai_live_<symbol>.json 으로 저장")
    ap.add_argument("--no-ai", action="store_true")
    args = ap.parse_args()
    logging.basicConfig(level=logging.WARNING)

    tmp = tempfile.mkdtemp()
    storage = Storage(os.path.join(tmp, "bt.db"))
    ai_path = os.path.join("data", f"ai_live_{args.symbol}.json") if args.train else os.path.join(tmp, "ai.json")
    learner = AILearner(ai_path)
    cfg = replace(StrategyConfig(), symbol=args.symbol, ai_enabled=not args.no_ai, bandit_enabled=not args.no_ai)
    broker = PaperBroker(args.symbol, balance=args.balance, realtime=False)
    eng = TradingEngine(broker, cfg, storage, learner, realtime=False, mode="backtest")
    eng.account = broker.connect()
    eng.sym = broker.symbol_info(args.symbol)
    eng.trading_enabled = True

    ticks = read_csv_ticks(args.csv) if args.csv else synthetic_ticks(args.symbol, args.hours, args.seed)
    n = 0
    for tk in ticks:
        broker.feed_tick(tk)
        eng.on_tick(tk)
        n += 1
    eng._close_all("end")
    learner.save(force=True)

    st = storage.stats(mode="backtest")
    vs = storage.stats(mode="backtest", virtual=True)
    acc = broker.account()
    print(f"\n틱 {n:,}개 처리")
    print(f"실거래  : {st['trades']}회 · 승률 {st['win_rate']} · PF {st['profit_factor']} · 평균 {st['avg_r']}R "
          f"· 손익 {st['pnl']} · 최대DD {st['max_drawdown']}")
    print(f"가상거래: {vs['trades']}회 · 승률 {vs['win_rate']} · 평균 {vs['avg_r']}R")
    print(f"잔고 {args.balance} → {acc['balance']}")
    snap = learner.snapshot()
    print(f"AI 거래모델 샘플 {snap['trade_model']['samples']} 정확도 {snap['trade_model']['accuracy']} · "
          f"방향모델 샘플 {snap['dir_model']['samples']} 정확도 {snap['dir_model']['accuracy']}")
    print(f"최적 파라미터: {snap['best_arm']}")
    if args.train:
        print(f"AI 상태 저장: {ai_path}")


if __name__ == "__main__":
    main()
