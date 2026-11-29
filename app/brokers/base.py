from __future__ import annotations

from abc import ABC, abstractmethod


class BrokerError(Exception):
    pass


class Broker(ABC):
    """엔진 스레드 한 곳에서만 호출된다 (MT5 파이썬 API 는 스레드 안전하지 않음)."""

    name = "base"

    @abstractmethod
    def connect(self) -> dict: ...

    def disconnect(self) -> None:
        pass

    @abstractmethod
    def account(self) -> dict:
        """balance, equity, margin_free, currency, leverage, login, server, name"""

    @abstractmethod
    def symbol_info(self, symbol: str) -> dict:
        """digits, point, tick_size, tick_value, volume_min, volume_max, volume_step, stops_level, freeze_level"""

    @abstractmethod
    def tick(self, symbol: str) -> dict | None:
        """{'time': epoch_sec(float), 'bid', 'ask'}"""

    @abstractmethod
    def history_bars(self, symbol: str, timeframe_sec: int, count: int) -> list:
        """[(t, o, h, l, c), ...] 오래된 순"""

    @abstractmethod
    def positions(self, symbol: str, magic: int) -> list[dict]:
        """[{'ticket','side'(1/-1),'volume','price_open','sl','tp','profit','time'}]"""

    @abstractmethod
    def open(self, symbol: str, side: int, volume: float, sl: float, magic: int, comment: str = "") -> dict:
        """{'ok', 'ticket', 'price', 'error'}"""

    @abstractmethod
    def modify_sl(self, ticket: int, symbol: str, sl: float) -> dict: ...

    @abstractmethod
    def close(self, ticket: int, symbol: str) -> dict: ...

    @abstractmethod
    def closed_result(self, ticket: int) -> dict | None:
        """종료된 포지션의 {'profit'(수수료/스왑 포함), 'price', 'time'} 또는 아직 없으면 None"""
