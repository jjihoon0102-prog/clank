"""MetaTrader 5 (IC Markets 등) 연결.

요구사항: Windows + MT5 터미널 설치 + `pip install MetaTrader5`.
MT5 파이썬 패키지는 로컬에 설치된 터미널을 조종하는 방식이므로 웹앱 서버는
MT5 터미널이 설치된 같은 Windows PC/VPS 에서 실행해야 한다.
"""
from __future__ import annotations

import time

from .base import Broker, BrokerError

IC_MARKETS_SERVERS = [
    "ICMarketsSC-Demo",
    "ICMarketsSC-MT5",
    "ICMarketsSC-MT5-2",
    "ICMarketsSC-MT5-4",
    "ICMarketsSC-MT5-6",
    "ICMarketsEU-Demo",
    "ICMarketsEU-MT5",
]


class MT5Broker(Broker):
    name = "mt5"

    def __init__(self, login: str, password: str, server: str, terminal_path: str = ""):
        try:
            import MetaTrader5 as mt5  # noqa: N813
        except ImportError as e:  # pragma: no cover - Windows 전용
            raise BrokerError(
                "MetaTrader5 패키지를 찾을 수 없습니다. Windows 에서 `pip install MetaTrader5` 후 "
                "MT5 터미널이 설치된 PC 에서 실행하세요. (테스트는 '모의(시뮬레이션)' 모드를 사용)"
            ) from e
        self.mt5 = mt5
        self.login = int(str(login).strip())
        self._password = password
        self.server = server.strip()
        self.path = terminal_path.strip()
        self._sym_cache: dict = {}
        self._filling: dict = {}

    # ------------------------------------------------------------------
    def connect(self) -> dict:
        mt5 = self.mt5
        kw = dict(login=self.login, password=self._password, server=self.server, timeout=60000)
        if self.path:
            kw["path"] = self.path
        if not mt5.initialize(**kw):
            err = mt5.last_error()
            mt5.shutdown()
            raise BrokerError(f"MT5 로그인 실패: {err}. 계좌번호/비밀번호/서버명을 확인하세요.")
        info = mt5.account_info()
        if info is None:
            raise BrokerError(f"계좌 정보를 가져올 수 없습니다: {mt5.last_error()}")
        term = mt5.terminal_info()
        acc = self.account()
        acc["algo_trading_enabled"] = bool(term and term.trade_allowed)
        acc["trade_allowed"] = bool(info.trade_allowed)
        return acc

    def disconnect(self) -> None:
        try:
            self.mt5.shutdown()
        except Exception:
            pass

    def account(self) -> dict:
        i = self.mt5.account_info()
        if i is None:
            raise BrokerError(f"계좌 정보 없음: {self.mt5.last_error()}")
        return {"login": i.login, "server": i.server, "name": i.name, "currency": i.currency,
                "leverage": i.leverage, "balance": i.balance, "equity": i.equity,
                "margin": i.margin, "margin_free": i.margin_free, "profit": i.profit}

    def symbol_info(self, symbol: str) -> dict:
        mt5 = self.mt5
        if not mt5.symbol_select(symbol, True):
            raise BrokerError(f"심볼 '{symbol}' 을(를) 선택할 수 없습니다. 마켓워치의 정확한 이름을 입력하세요.")
        si = mt5.symbol_info(symbol)
        if si is None:
            raise BrokerError(f"심볼 정보 없음: {symbol}")
        d = {"digits": si.digits, "point": si.point, "tick_size": si.trade_tick_size or si.point,
             "tick_value": si.trade_tick_value, "volume_min": si.volume_min, "volume_max": si.volume_max,
             "volume_step": si.volume_step, "stops_level": si.trade_stops_level * si.point,
             "freeze_level": si.trade_freeze_level * si.point, "contract_size": si.trade_contract_size}
        self._sym_cache[symbol] = d
        fm = si.filling_mode
        modes = []
        if fm & 1:
            modes.append(mt5.ORDER_FILLING_FOK)
        if fm & 2:
            modes.append(mt5.ORDER_FILLING_IOC)
        modes.append(mt5.ORDER_FILLING_RETURN)
        self._filling[symbol] = modes
        return d

    def tick(self, symbol: str):
        t = self.mt5.symbol_info_tick(symbol)
        if t is None or not t.bid or not t.ask:
            return None
        return {"time": t.time_msc / 1000.0 if t.time_msc else float(t.time), "bid": t.bid, "ask": t.ask}

    def _tf(self, sec: int):
        m = self.mt5
        return {60: m.TIMEFRAME_M1, 180: m.TIMEFRAME_M3, 300: m.TIMEFRAME_M5, 900: m.TIMEFRAME_M15}.get(sec, m.TIMEFRAME_M1)

    def history_bars(self, symbol: str, timeframe_sec: int, count: int) -> list:
        rates = self.mt5.copy_rates_from_pos(symbol, self._tf(timeframe_sec), 0, count)
        if rates is None:
            return []
        return [(int(r["time"]), float(r["open"]), float(r["high"]), float(r["low"]), float(r["close"])) for r in rates]

    def positions(self, symbol: str, magic: int) -> list[dict]:
        ps = self.mt5.positions_get(symbol=symbol) or []
        out = []
        for p in ps:
            if p.magic != magic:
                continue
            out.append({"ticket": p.ticket, "side": 1 if p.type == self.mt5.POSITION_TYPE_BUY else -1,
                        "volume": p.volume, "price_open": p.price_open, "sl": p.sl, "tp": p.tp,
                        "profit": p.profit + p.swap, "time": p.time})
        return out

    def _round(self, symbol, price):
        d = self._sym_cache.get(symbol) or self.symbol_info(symbol)
        ts = d["tick_size"] or d["point"]
        return round(round(price / ts) * ts, d["digits"])

    def _send(self, symbol, req):
        mt5 = self.mt5
        last = None
        for fill in self._filling.get(symbol) or [mt5.ORDER_FILLING_IOC]:
            req["type_filling"] = fill
            r = mt5.order_send(req)
            if r is None:
                last = f"order_send 실패: {mt5.last_error()}"
                continue
            if r.retcode in (mt5.TRADE_RETCODE_DONE, mt5.TRADE_RETCODE_PLACED, mt5.TRADE_RETCODE_DONE_PARTIAL):
                return {"ok": True, "result": r}
            last = f"retcode={r.retcode} {r.comment}"
            if r.retcode != mt5.TRADE_RETCODE_INVALID_FILL:
                break
        return {"ok": False, "error": last}

    def open(self, symbol, side, volume, sl, magic, comment=""):
        mt5 = self.mt5
        t = mt5.symbol_info_tick(symbol)
        if t is None:
            return {"ok": False, "error": "시세 없음"}
        price = t.ask if side == 1 else t.bid
        req = {"action": mt5.TRADE_ACTION_DEAL, "symbol": symbol, "volume": float(volume),
               "type": mt5.ORDER_TYPE_BUY if side == 1 else mt5.ORDER_TYPE_SELL, "price": price,
               "sl": self._round(symbol, sl), "tp": 0.0, "deviation": 20, "magic": magic,
               "comment": comment[:25], "type_time": mt5.ORDER_TIME_GTC}
        res = self._send(symbol, req)
        if not res["ok"]:
            return res
        r = res["result"]
        ticket = r.order
        # 헤징 계좌에서는 포지션 티켓 = 주문 티켓. 확인 후 다르면 최신 포지션 사용
        for _ in range(10):
            ps = mt5.positions_get(ticket=ticket)
            if ps:
                return {"ok": True, "ticket": ps[0].ticket, "price": ps[0].price_open, "volume": ps[0].volume}
            mine = [p for p in (mt5.positions_get(symbol=symbol) or []) if p.magic == magic]
            if mine:
                p = max(mine, key=lambda p: p.time_msc)
                return {"ok": True, "ticket": p.ticket, "price": p.price_open, "volume": p.volume}
            time.sleep(0.1)
        return {"ok": True, "ticket": ticket, "price": r.price or price, "volume": volume}

    def modify_sl(self, ticket, symbol, sl):
        mt5 = self.mt5
        ps = mt5.positions_get(ticket=ticket)
        if not ps:
            return {"ok": False, "error": "포지션 없음"}
        req = {"action": mt5.TRADE_ACTION_SLTP, "position": ticket, "symbol": symbol,
               "sl": self._round(symbol, sl), "tp": ps[0].tp, "magic": ps[0].magic}
        r = mt5.order_send(req)
        if r is None:
            return {"ok": False, "error": str(mt5.last_error())}
        if r.retcode in (mt5.TRADE_RETCODE_DONE, mt5.TRADE_RETCODE_NO_CHANGES):
            return {"ok": True}
        return {"ok": False, "error": f"retcode={r.retcode} {r.comment}"}

    def close(self, ticket, symbol):
        mt5 = self.mt5
        ps = mt5.positions_get(ticket=ticket)
        if not ps:
            return {"ok": True, "already": True}
        p = ps[0]
        t = mt5.symbol_info_tick(symbol)
        side = 1 if p.type == mt5.POSITION_TYPE_BUY else -1
        req = {"action": mt5.TRADE_ACTION_DEAL, "symbol": symbol, "volume": p.volume, "position": ticket,
               "type": mt5.ORDER_TYPE_SELL if side == 1 else mt5.ORDER_TYPE_BUY,
               "price": t.bid if side == 1 else t.ask, "deviation": 30, "magic": p.magic,
               "comment": "close", "type_time": mt5.ORDER_TIME_GTC}
        res = self._send(symbol, req)
        return {"ok": res["ok"], "error": res.get("error")}

    def closed_result(self, ticket):
        mt5 = self.mt5
        deals = mt5.history_deals_get(position=ticket)
        if not deals:
            return None
        outs = [d for d in deals if d.entry in (mt5.DEAL_ENTRY_OUT, mt5.DEAL_ENTRY_OUT_BY)]
        if not outs:
            return None
        profit = sum(d.profit + d.commission + d.swap + getattr(d, "fee", 0.0) for d in deals)
        return {"profit": profit, "price": outs[-1].price, "time": outs[-1].time}
