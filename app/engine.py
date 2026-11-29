"""자동매매 엔진.

흐름 (매 틱):
  1. 틱 → 봉/모멘텀 갱신 → 방향 신호 계산 → N틱 연속 유지 시 '확정'
  2. 포지션 보유 중: 트레일링 SL 갱신 (수익 방향으로만 이동)
                    반대 방향 신호 확정 → 청산 후 반대 방향 진입 (Stop & Reverse)
  3. 포지션 없음  : 리스크 가드 → AI 필터 → 리스크 기반 랏 계산 → SL 포함 시장가 진입
  4. 종료된 거래/가상거래/매 봉 → AI 실시간 학습
"""
from __future__ import annotations

import logging
import math
import queue
import threading
import time
from collections import deque
from dataclasses import asdict, replace

from .ai.learner import AILearner
from .brokers.base import Broker, BrokerError
from .config import StrategyConfig
from .indicators import BarBuilder
from .storage import Storage
from .strategy import compute_features, compute_trailing_sl, direction_from_features

log = logging.getLogger("engine")

PARAM_KEYS = ("sl_atr", "trail_atr", "breakeven_trigger_atr", "breakeven_lock_atr", "trail_tighten", "min_trail_atr")


def _in_hours(spec: str, now: float) -> bool:
    if not spec.strip():
        return True
    h = time.gmtime(now).tm_hour
    for part in spec.split(","):
        try:
            a, b = (int(x) for x in part.strip().split("-"))
        except ValueError:
            continue
        if (a <= b and a <= h < b) or (a > b and (h >= a or h < b)):
            return True
    return False


class TradingEngine:
    def __init__(self, broker: Broker, cfg: StrategyConfig, storage: Storage, learner: AILearner,
                 realtime: bool = True, mode: str = "paper"):
        self.broker, self.cfg, self.storage, self.learner = broker, cfg, storage, learner
        self.realtime, self.mode = realtime, mode
        self.lock = threading.RLock()
        self.cmds: queue.Queue = queue.Queue()
        self.logs: deque = deque(maxlen=300)
        self.status = "idle"
        self.error = ""
        self.trading_enabled = False
        self.account: dict = {}
        self.sym: dict = {}
        self.bars = BarBuilder(cfg.timeframe_sec)
        self.tick_hist: deque = deque()
        self.last_tick: dict | None = None
        self.feats = None
        self.sig_dir, self.sig_score, self.sig_count, self.conf_dir = 0, 0.0, 0, 0
        self.cur_prob = None
        self.cur_pup = None
        self.position: dict | None = None
        self.virtuals: list[dict] = []
        self.unresolved: list = []
        self.last_exit = {"t": 0.0, "dir": 0}
        self.consec_losses = 0
        self.cooldown_until = 0.0
        self.recovery_step = 0
        self.trade_times: deque = deque()
        self.day_key = None
        self.day_start_equity = None
        self.halted_day = None
        self.block_reason = ""
        self.equity_curve: deque = deque(maxlen=2000)
        self._t = {"eq": 0.0, "sync": 0.0, "acct": 0.0, "mod": 0.0, "fail": 0.0, "stats": 0.0, "save": 0.0}
        self._stats_cache: dict = {}
        self._stop = threading.Event()
        self.thread: threading.Thread | None = None
        self._ready = threading.Event()

    # ================================================================ 로그
    def _log(self, msg: str, level: str = "info", now: float | None = None):
        ts = now if now is not None else time.time()
        self.logs.append({"t": ts, "level": level, "msg": msg})
        getattr(log, "warning" if level == "warn" else level, log.info)(msg)

    # ================================================================ 생명주기
    def start_thread(self, timeout: float = 90.0):
        """엔진 스레드에서 브로커 연결 (MT5 는 스레드 친화성이 있음)."""
        self.thread = threading.Thread(target=self._run, name="engine", daemon=True)
        self.thread.start()
        self._ready.wait(timeout)
        if self.status == "error":
            raise BrokerError(self.error)
        if not self._ready.is_set():
            raise BrokerError("브로커 연결 시간 초과")

    def stop_thread(self):
        self._stop.set()
        if self.thread and self.thread is not threading.current_thread():
            self.thread.join(10)

    def command(self, name: str, **kw):
        done = threading.Event()
        box: dict = {}
        self.cmds.put((name, kw, done, box))
        if self.thread and self.thread.is_alive():
            done.wait(20)
        return box.get("result", {"ok": done.is_set()})

    def _run(self):
        try:
            self.status = "connecting"
            self.account = self.broker.connect()
            self.prepare()
            if not self.account.get("algo_trading_enabled", True):
                self._log("MT5 터미널의 '알고리즘 트레이딩' 버튼이 꺼져 있습니다. 켜야 주문이 나갑니다.", "warn")
            self.status = "monitoring"
            self._ready.set()
        except Exception as e:  # noqa: BLE001
            self.status, self.error = "error", str(e)
            self._log(f"연결 실패: {e}", "error")
            self._ready.set()
            return
        last_key = None
        while not self._stop.is_set():
            try:
                self._process_cmds()
                tk = self.broker.tick(self.cfg.symbol)
                if tk:
                    key = (tk["time"], tk["bid"], tk["ask"])
                    if key != last_key:
                        last_key = key
                        self.on_tick(tk)
                    else:
                        self._housekeeping(tk["time"])
            except Exception as e:  # noqa: BLE001
                self._log(f"엔진 오류: {e}", "error")
                time.sleep(1.0)
            time.sleep(0.15)
        try:
            self.learner.save(force=True)
            self.broker.disconnect()
        except Exception:  # noqa: BLE001
            pass
        self.status = "stopped"

    def prepare(self):
        c = self.cfg
        self.sym = self.broker.symbol_info(c.symbol)
        hist = self.broker.history_bars(c.symbol, c.timeframe_sec, 400)
        if hist:
            self.bars.seed(hist[:-1] if len(hist) > 1 else hist)
        self._log(f"{c.symbol} 준비 완료 · 과거 봉 {len(self.bars)}개 로드 · 계좌 {self.account.get('login')}")
        # 재시작 시 기존 포지션 인수
        for p in self.broker.positions(c.symbol, c.magic):
            self._adopt(p)
            break

    def _adopt(self, p):
        a = self.feats["atr"] if self.feats else 0.0
        dist = abs(p["price_open"] - p["sl"]) if p.get("sl") else (a * self.cfg.sl_atr or p["price_open"] * 0.003)
        self.position = {"ticket": p["ticket"], "side": p["side"], "volume": p["volume"], "entry": p["price_open"],
                         "sl": p.get("sl") or 0.0, "init_sl": p.get("sl") or 0.0, "init_dist": dist,
                         "risk_money": self._money(dist, p["volume"]), "open_time": p.get("time", 0),
                         "features": None, "score": None, "pup": None, "prob": None, "arm": None,
                         "params": {k: getattr(self.cfg, k) for k in PARAM_KEYS}, "profit": p.get("profit", 0.0),
                         "mfe_r": 0.0, "adopted": True}
        self._log(f"기존 포지션 인수: #{p['ticket']} {'BUY' if p['side'] == 1 else 'SELL'} {p['volume']}")

    def _process_cmds(self):
        while True:
            try:
                name, kw, done, box = self.cmds.get_nowait()
            except queue.Empty:
                return
            try:
                if name == "close_all":
                    box["result"] = self._close_all(kw.get("reason", "manual"))
                elif name == "set_config":
                    box["result"] = self._apply_config(kw["cfg"])
                else:
                    box["result"] = {"ok": False, "error": "unknown"}
            except Exception as e:  # noqa: BLE001
                box["result"] = {"ok": False, "error": str(e)}
            done.set()

    def _apply_config(self, cfg: StrategyConfig):
        with self.lock:
            tf_changed = cfg.timeframe_sec != self.cfg.timeframe_sec
            self.cfg = replace(cfg, symbol=self.cfg.symbol, magic=self.cfg.magic)
            if tf_changed:
                self.bars = BarBuilder(cfg.timeframe_sec)
                hist = self.broker.history_bars(self.cfg.symbol, cfg.timeframe_sec, 400)
                if hist:
                    self.bars.seed(hist[:-1])
        self._log("설정이 적용되었습니다.")
        return {"ok": True}

    def _close_all(self, reason):
        now = self.last_tick["time"] if self.last_tick else time.time()
        closed = 0
        for p in self.broker.positions(self.cfg.symbol, self.cfg.magic):
            r = self.broker.close(p["ticket"], self.cfg.symbol)
            if r.get("ok"):
                closed += 1
                if self.position and self.position["ticket"] == p["ticket"]:
                    pos, self.position = self.position, None
                    self._finalize(pos, reason, now)
        self._log(f"전체 청산 ({closed}건)", "warn")
        return {"ok": True, "closed": closed}

    # ================================================================ 메인 로직
    def on_tick(self, tk: dict):
        with self.lock:
            now, bid, ask = tk["time"], tk["bid"], tk["ask"]
            self.last_tick = tk
            c = self.cfg
            prev_feats = self.feats
            prev_close = self.bars.bars[-1][4] if len(self.bars) else None
            if self.bars.update(now, bid) and prev_feats is not None and prev_close is not None:
                self.learner.on_bar_close(prev_feats, prev_close)  # 매 봉 학습
            self.tick_hist.append((now, bid))
            while self.tick_hist and now - self.tick_hist[0][0] > max(120, c.momentum_window_sec * 3):
                self.tick_hist.popleft()

            self.feats = compute_features(self.bars.bars, self.tick_hist, bid, ask, now, c)
            d, score = direction_from_features(self.feats, c)
            if self.feats is not None:
                self.cur_pup = self.learner.prob_up(self.feats)
                if self.learner.dir_ready(c.ai_dir_warmup) and c.ai_enabled and d != 0:
                    # AI 방향 예측이 반대면 신호 무효
                    if (d == 1 and self.cur_pup < 0.48) or (d == -1 and self.cur_pup > 0.52):
                        d = 0
            self.sig_score = score
            if d != 0 and d == self.sig_dir:
                self.sig_count += 1
            else:
                self.sig_dir, self.sig_count = d, (1 if d != 0 else 0)
            prev_conf = self.conf_dir
            self.conf_dir = d if (d != 0 and self.sig_count >= c.confirm_ticks) else 0
            new_edge = self.conf_dir != 0 and self.conf_dir != prev_conf

            self._day_roll(now)
            self._housekeeping(now)
            entered = False
            if self.position and self.feats:
                self._manage(now, bid, ask)
            if not self.position and self.conf_dir != 0 and self.feats:
                entered = self._try_enter(now, bid, ask, self.conf_dir, score)
            if self.feats:
                self._update_virtuals(now, bid, ask)
                if new_edge and not entered and c.virtual_trades:
                    self._spawn_virtual(now, bid, ask, self.conf_dir, score)

    def _housekeeping(self, now: float):
        interval = 0.5 if self.realtime else 0.0
        if now - self._t["sync"] >= interval:
            self._t["sync"] = now
            self._sync_position(now)
            self._retry_unresolved(now)
        if now - self._t["acct"] >= (1.0 if self.realtime else 30.0):
            self._t["acct"] = now
            try:
                acc = self.broker.account()
                self.account.update(acc)
            except Exception as e:  # noqa: BLE001
                self._log(f"계좌 조회 실패: {e}", "warn", now)
        if now - self._t["eq"] >= (5.0 if self.realtime else 300.0) and self.account:
            self._t["eq"] = now
            self.equity_curve.append((int(now), self.account.get("balance"), self.account.get("equity")))
        if now - self._t["save"] >= 60:
            self._t["save"] = now
            self.learner.save()

    def _day_roll(self, now):
        key = time.strftime("%Y-%m-%d", time.gmtime(now))
        if key != self.day_key:
            self.day_key = key
            self.day_start_equity = self.account.get("equity") or self.account.get("balance")
            self.halted_day = None

    # ---------------------------------------------------------------- 포지션 관리
    def _sync_position(self, now):
        try:
            ps = self.broker.positions(self.cfg.symbol, self.cfg.magic)
        except Exception as e:  # noqa: BLE001
            self._log(f"포지션 조회 실패: {e}", "warn", now)
            return
        if self.position:
            live = next((p for p in ps if p["ticket"] == self.position["ticket"]), None)
            if live is None:  # 서버에서 SL 로 청산됨
                pos, self.position = self.position, None
                self._finalize(pos, "sl", now)
            else:
                self.position["profit"] = live["profit"]
                if live.get("sl"):
                    self.position["sl"] = live["sl"]
        elif ps:
            self._adopt(ps[0])

    def _manage(self, now, bid, ask):
        pos, c = self.position, self.cfg
        side = pos["side"]
        price = bid if side == 1 else ask
        a = self.feats["atr"]
        params = replace(c, **pos["params"])
        pos["mfe_r"] = max(pos["mfe_r"], (price - pos["entry"]) * side / pos["init_dist"] if pos["init_dist"] else 0)

        # 1) 반대 신호 → 청산 후 반대 진입
        if (c.allow_reverse and self.conf_dir == -side and self.sig_score >= c.reverse_min_score
                and now - pos["open_time"] >= c.min_hold_sec):
            r = self.broker.close(pos["ticket"], c.symbol)
            if r.get("ok"):
                self.position = None
                self._log(f"방향 전환 감지 → #{pos['ticket']} 청산, 반대 방향 진입 시도", "info", now)
                self._finalize(pos, "reverse", now, est_price=price)
                return
            self._log(f"청산 실패: {r.get('error')}", "warn", now)

        # 2) 트레일링 SL
        if self.realtime and now - self._t["mod"] < 0.5:
            return
        min_dist = max(self.sym.get("stops_level", 0), self.sym.get("freeze_level", 0)) + 2 * self.sym["point"]
        min_dist = max(min_dist, (ask - bid) * 1.2)
        new_sl = compute_trailing_sl(side, pos["entry"], price, pos["sl"], a, params, min_dist,
                                     min_step=max(self.sym["point"] * 2, 0.03 * a))
        if new_sl is not None:
            digits = self.sym["digits"]
            new_sl = round(new_sl, digits)
            r = self.broker.modify_sl(pos["ticket"], c.symbol, new_sl)
            self._t["mod"] = now
            if r.get("ok"):
                pos["sl"] = new_sl
            elif self.realtime:
                self._log(f"SL 수정 실패: {r.get('error')}", "warn", now)

    def _risk_block(self, now) -> str:
        c = self.cfg
        if not self.trading_enabled:
            return "자동매매 꺼짐 (모니터링 중)"
        if self.halted_day == self.day_key:
            return "일일 손실 한도 도달 — 오늘은 신규 진입 중지"
        eq = self.account.get("equity")
        if self.day_start_equity and eq is not None:
            dd = (eq - self.day_start_equity) / self.day_start_equity * 100
            if dd <= -c.daily_max_loss_pct:
                self.halted_day = self.day_key
                self._log(f"일일 손실 한도 {c.daily_max_loss_pct}% 도달. 오늘 신규 진입을 중지합니다.", "warn", now)
                return "일일 손실 한도 도달"
        if now < self.cooldown_until:
            return f"연속 손실 쿨다운 {int(self.cooldown_until - now)}초"
        while self.trade_times and now - self.trade_times[0] > 3600:
            self.trade_times.popleft()
        if len(self.trade_times) >= c.max_trades_per_hour:
            return "시간당 최대 거래 수 도달"
        if not _in_hours(c.trading_hours, now):
            return "거래 시간대 아님"
        if now - self._t["fail"] < 5:
            return "주문 실패 후 대기"
        return ""

    def _money(self, dist, volume):
        s = self.sym
        if not s or not s.get("tick_size"):
            return 0.0
        return dist / s["tick_size"] * s["tick_value"] * volume

    def _calc_volume(self, sl_dist, prob):
        s, c = self.sym, self.cfg
        per_lot = self._money(sl_dist, 1.0)
        if per_lot <= 0:
            return 0.0
        eq = self.account.get("equity") or self.account.get("balance") or 0.0
        risk_money = eq * c.risk_per_trade_pct / 100
        vol = c.fixed_lot if c.fixed_lot > 0 else risk_money / per_lot
        mult = 1.0
        if (c.recovery_enabled and self.recovery_step > 0 and prob is not None
                and prob >= c.recovery_min_prob and self.learner.trade_ready(c.ai_warmup_trades)):
            mult = min(c.recovery_multiplier, 2.0) ** min(self.recovery_step, c.recovery_max_steps, 3)
        vol *= mult
        vol = min(vol, c.max_lot, s["volume_max"])
        step = s["volume_step"] or 0.01
        vol = math.floor(vol / step + 1e-9) * step
        if vol < s["volume_min"]:
            # 최소 랏의 위험이 목표의 1.5배 이내면 허용, 아니면 진입 포기 (과대 리스크 방지)
            if c.fixed_lot <= 0 and per_lot * s["volume_min"] <= risk_money * 1.5 * mult:
                vol = s["volume_min"]
            else:
                return 0.0
        return round(vol, 8)

    def _try_enter(self, now, bid, ask, d, score) -> bool:
        c, f = self.cfg, self.feats
        reason = self._risk_block(now)
        if not reason and d == self.last_exit["dir"] and now - self.last_exit["t"] < c.reentry_cooldown_sec:
            reason = "같은 방향 재진입 대기"
        if not reason and f["spread_atr"] > c.max_spread_atr:
            reason = f"스프레드 과다 ({f['spread_atr']:.2f} ATR)"
        prob = self.learner.win_prob(f, d, score, self.cur_pup)
        self.cur_prob = prob
        if not reason and c.ai_enabled and self.learner.trade_ready(c.ai_warmup_trades) and prob < c.ai_min_prob:
            reason = f"AI 승률 예측 낮음 ({prob:.0%})"
        if reason:
            self.block_reason = reason
            return False
        arm, params = self.learner.choose_params(c)
        a = f["atr"]
        min_dist = max(self.sym.get("stops_level", 0), self.sym.get("freeze_level", 0)) + (ask - bid) * 2
        sl_dist = max(params.sl_atr * a, min_dist)
        entry_px = ask if d == 1 else bid
        sl = round(entry_px - d * sl_dist, self.sym["digits"])
        vol = self._calc_volume(sl_dist, prob)
        if vol <= 0:
            self.block_reason = "계좌 대비 최소 랏 리스크 과다"
            return False
        r = self.broker.open(c.symbol, d, vol, sl, c.magic, comment=f"AI{prob:.2f}")
        if not r.get("ok"):
            self._t["fail"] = now
            self._log(f"주문 실패: {r.get('error')}", "error", now)
            return False
        entry = r.get("price") or entry_px
        dist = abs(entry - sl)
        self.position = {"ticket": r["ticket"], "side": d, "volume": r.get("volume", vol), "entry": entry,
                         "sl": sl, "init_sl": sl, "init_dist": dist, "risk_money": self._money(dist, vol),
                         "open_time": now, "features": dict(f), "score": score, "pup": self.cur_pup, "prob": prob,
                         "arm": arm, "params": {k: getattr(params, k) for k in PARAM_KEYS}, "profit": 0.0,
                         "mfe_r": 0.0, "adopted": False}
        self.trade_times.append(now)
        self.block_reason = ""
        self._log(f"{'🟢 BUY' if d == 1 else '🔴 SELL'} {vol} @ {entry} SL {sl} · AI {prob:.0%} · 신호 {score:.2f}",
                  "info", now)
        return True

    # ---------------------------------------------------------------- 종료 처리
    def _finalize(self, pos, reason, now, est_price=None):
        res = self.broker.closed_result(pos["ticket"])
        if res is None:
            self.unresolved.append((pos, reason, now, est_price))
            return
        self._record(pos, reason, res, now)

    def _retry_unresolved(self, now):
        keep = []
        for pos, reason, t0, est in self.unresolved:
            res = self.broker.closed_result(pos["ticket"])
            if res is None and now - t0 > 30:
                px = est if est is not None else pos["sl"]
                res = {"profit": (px - pos["entry"]) * pos["side"] / self.sym["tick_size"] * self.sym["tick_value"]
                       * pos["volume"], "price": px, "time": now, "estimated": True}
            if res is None:
                keep.append((pos, reason, t0, est))
            else:
                self._record(pos, reason, res, now)
        self.unresolved = keep

    def _record(self, pos, reason, res, now):
        side = pos["side"]
        profit = float(res["profit"])
        if reason == "sl" and pos["sl"] and (pos["sl"] - pos["entry"]) * side > 0:
            reason = "trailing"
        r_mult = profit / pos["risk_money"] if pos["risk_money"] > 0 else 0.0
        self.storage.insert_trade({
            "ticket": pos["ticket"], "symbol": self.cfg.symbol, "side": side, "volume": pos["volume"],
            "entry": pos["entry"], "exit": res.get("price"), "sl_init": pos["init_sl"], "sl_final": pos["sl"],
            "open_time": pos["open_time"], "close_time": res.get("time") or now, "profit": round(profit, 2),
            "r_mult": round(r_mult, 3), "prob": pos.get("prob"), "pup": pos.get("pup"), "arm": pos.get("arm"),
            "reason": reason, "virtual": 0, "mode": self.mode, "features": pos.get("features")})
        c = self.cfg
        if profit > 0:
            self.consec_losses = 0
            self.recovery_step = 0
        else:
            self.consec_losses += 1
            if c.recovery_enabled:
                self.recovery_step = min(self.recovery_step + 1, c.recovery_max_steps)
            if self.consec_losses >= c.max_consecutive_losses:
                self.cooldown_until = now + c.cooldown_sec
                self.consec_losses = 0
                self._log(f"연속 {c.max_consecutive_losses}회 손실 → {c.cooldown_sec}초 쿨다운", "warn", now)
        self.last_exit = {"t": now, "dir": side}
        if pos.get("features"):
            self.learner.learn_trade(pos["features"], side, pos["score"], pos["pup"], r_mult, pos["arm"], virtual=False)
        names = {"sl": "손절", "trailing": "트레일링 익절", "reverse": "방향전환 청산", "manual": "수동 청산"}
        self._log(f"종료 #{pos['ticket']} {names.get(reason, reason)} · 손익 {profit:+.2f} ({r_mult:+.2f}R)",
                  "info", now)

    # ---------------------------------------------------------------- 가상 거래 (그림자 학습)
    def _spawn_virtual(self, now, bid, ask, d, score):
        if len(self.virtuals) >= 8:
            return
        arm, params = self.learner.choose_params(self.cfg)
        entry = ask if d == 1 else bid
        dist = params.sl_atr * self.feats["atr"]
        self.virtuals.append({"side": d, "entry": entry, "sl": entry - d * dist, "init_dist": dist,
                              "open_time": now, "features": dict(self.feats), "score": score, "pup": self.cur_pup,
                              "arm": arm, "params": params})

    def _update_virtuals(self, now, bid, ask):
        a = self.feats["atr"]
        keep = []
        for v in self.virtuals:
            side = v["side"]
            price = bid if side == 1 else ask
            done = None
            if (side == 1 and bid <= v["sl"]) or (side == -1 and ask >= v["sl"]):
                done = price
            elif self.cfg.allow_reverse and self.conf_dir == -side and self.sig_score >= self.cfg.reverse_min_score \
                    and now - v["open_time"] >= self.cfg.min_hold_sec:
                done = price
            elif now - v["open_time"] > 4 * 3600:
                done = price
            else:
                nsl = compute_trailing_sl(side, v["entry"], price, v["sl"], a, v["params"], (ask - bid) * 1.2)
                if nsl is not None:
                    v["sl"] = nsl
            if done is None:
                keep.append(v)
                continue
            r = (done - v["entry"]) * side / v["init_dist"] if v["init_dist"] else 0.0
            self.learner.learn_trade(v["features"], side, v["score"], v["pup"], r, v["arm"], virtual=True)
            self.storage.insert_trade({"ticket": None, "symbol": self.cfg.symbol, "side": side, "volume": 0,
                                       "entry": v["entry"], "exit": done, "sl_init": v["entry"] - side * v["init_dist"],
                                       "sl_final": v["sl"], "open_time": v["open_time"], "close_time": now,
                                       "profit": 0.0, "r_mult": round(r, 3), "prob": None, "pup": v["pup"],
                                       "arm": v["arm"], "reason": "virtual", "virtual": 1, "mode": self.mode})
        self.virtuals = keep

    # ================================================================ 상태 스냅샷 (웹 UI)
    def snapshot(self) -> dict:
        with self.lock:
            now = time.time()
            if now - self._t["stats"] > 2:
                self._t["stats"] = now
                tk_now = self.last_tick["time"] if self.last_tick else now
                day0 = tk_now - (tk_now % 86400)
                self._stats_cache = {
                    "all": self.storage.stats(mode=self.mode),
                    "today": self.storage.stats(mode=self.mode, since=day0),
                    "virtual": self.storage.stats(virtual=True, mode=self.mode),
                }
            pos = None
            if self.position:
                p = self.position
                pos = {k: p[k] for k in ("ticket", "side", "volume", "entry", "sl", "init_sl", "profit", "open_time",
                                         "prob", "mfe_r", "adopted")}
                if self.last_tick:
                    px = self.last_tick["bid"] if p["side"] == 1 else self.last_tick["ask"]
                    pos["r_now"] = (px - p["entry"]) * p["side"] / p["init_dist"] if p["init_dist"] else 0
                    pos["locked_r"] = (p["sl"] - p["entry"]) * p["side"] / p["init_dist"] if p["init_dist"] and p["sl"] else None
                pos["params"] = p["params"]
            eq = list(self.equity_curve)
            if len(eq) > 400:
                step = len(eq) / 400
                eq = [eq[int(i * step)] for i in range(400)] + [eq[-1]]
            return {
                "status": self.status, "error": self.error, "mode": self.mode,
                "trading_enabled": self.trading_enabled, "symbol": self.cfg.symbol,
                "account": self.account, "tick": self.last_tick,
                "bars": [list(b) for b in list(self.bars.bars)[-240:]],
                "signal": {"raw_dir": self.sig_dir, "confirmed": self.conf_dir, "score": round(self.sig_score, 3),
                           "count": self.sig_count, "prob_win": self.cur_prob, "prob_up": self.cur_pup,
                           "features": {k: round(v, 4) for k, v in (self.feats or {}).items()}},
                "position": pos, "block_reason": self.block_reason,
                "virtual_open": len(self.virtuals),
                "risk": {"consec_losses": self.consec_losses, "recovery_step": self.recovery_step,
                         "cooldown_left": max(0, int(self.cooldown_until - (self.last_tick or {"time": now})["time"])),
                         "halted": self.halted_day == self.day_key, "day_start_equity": self.day_start_equity},
                "stats": self._stats_cache, "ai": self.learner.snapshot(),
                "equity_curve": eq, "logs": list(self.logs)[-80:], "config": asdict(self.cfg),
            }
