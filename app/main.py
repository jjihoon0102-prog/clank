"""웹 서버 (FastAPI). 실행: python -m app"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import secrets
from dataclasses import asdict, replace

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config as cfgmod
from .ai.learner import AILearner
from .brokers.base import BrokerError
from .brokers.mt5_broker import IC_MARKETS_SERVERS
from .engine import TradingEngine
from .storage import Storage

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("app")

BASE = os.path.dirname(os.path.abspath(__file__))
DATA = os.environ.get("DATA_DIR", os.path.join(os.path.dirname(BASE), "data"))
CFG_PATH = os.path.join(DATA, "config.json")
TOKEN = os.environ.get("APP_TOKEN", "")

app = FastAPI(title="AI MT5 Auto Trader")
app.mount("/static", StaticFiles(directory=os.path.join(BASE, "static")), name="static")

storage = Storage(os.path.join(DATA, "trades.db"))
STATE: dict = {"engine": None, "cfg": cfgmod.load(CFG_PATH)}


def _learner_path(symbol: str, mode: str) -> str:
    safe = re.sub(r"[^A-Za-z0-9._-]", "_", symbol)
    return os.path.join(DATA, f"ai_{mode}_{safe}.json")


@app.middleware("http")
async def auth(request: Request, call_next):
    if TOKEN and request.url.path.startswith("/api/") and request.url.path != "/api/meta":
        given = request.headers.get("x-token", "")
        if not secrets.compare_digest(given, TOKEN):
            return JSONResponse({"detail": "인증 필요 (APP_TOKEN)"}, status_code=401)
    return await call_next(request)


def eng() -> TradingEngine:
    e = STATE["engine"]
    if e is None or e.status in ("error", "stopped"):
        raise HTTPException(400, "브로커에 연결되어 있지 않습니다.")
    return e


class ConnectReq(BaseModel):
    mode: str = "paper"           # "mt5" | "paper"
    login: str = ""
    password: str = ""
    server: str = ""
    terminal_path: str = ""
    symbol: str = "XAUUSD"
    paper_balance: float = 10000.0


@app.get("/")
def index():
    return FileResponse(os.path.join(BASE, "static", "index.html"))


@app.get("/api/meta")
def meta():
    return {"servers": IC_MARKETS_SERVERS, "auth": bool(TOKEN), "schema": cfgmod.schema()}


@app.post("/api/connect")
def connect(req: ConnectReq):
    old = STATE["engine"]
    if old and old.status not in ("error", "stopped"):
        raise HTTPException(400, "이미 연결되어 있습니다. 먼저 연결 해제하세요.")
    symbol = req.symbol.strip() or "XAUUSD"
    if req.mode == "mt5":
        if not (req.login.strip() and req.password and req.server.strip()):
            raise HTTPException(400, "계좌번호, 비밀번호, 서버를 모두 입력하세요.")
        from .brokers.mt5_broker import MT5Broker
        try:
            broker = MT5Broker(req.login, req.password, req.server, req.terminal_path)
        except BrokerError as e:
            raise HTTPException(400, str(e)) from e
        realtime = True
    else:
        from .brokers.paper_broker import PaperBroker
        broker = PaperBroker(symbol, balance=max(100.0, req.paper_balance), realtime=True)
        realtime = True
    mode = "live" if req.mode == "mt5" else "paper"
    cfg = replace(STATE["cfg"], symbol=symbol)
    learner = AILearner(_learner_path(symbol, mode))
    engine = TradingEngine(broker, cfg, storage, learner, realtime=realtime, mode=mode)
    try:
        engine.start_thread()
    except BrokerError as e:
        raise HTTPException(400, str(e)) from e
    STATE["engine"] = engine
    STATE["cfg"] = cfg
    return {"ok": True, "account": engine.account}


@app.post("/api/disconnect")
def disconnect():
    e = STATE["engine"]
    if e:
        e.trading_enabled = False
        e.stop_thread()
    STATE["engine"] = None
    return {"ok": True}


@app.post("/api/start")
def start():
    e = eng()
    e.trading_enabled = True
    e._log("▶ 자동매매 시작")
    return {"ok": True}


class StopReq(BaseModel):
    close_positions: bool = False


@app.post("/api/stop")
def stop(req: StopReq):
    e = eng()
    e.trading_enabled = False
    e._log("⏸ 자동매매 중지 (보유 포지션은 트레일링 SL 로 계속 보호)")
    if req.close_positions:
        return e.command("close_all", reason="manual")
    return {"ok": True}


@app.post("/api/close_all")
def close_all():
    return eng().command("close_all", reason="manual")


@app.get("/api/config")
def get_config():
    return {"values": asdict(STATE["cfg"]), "schema": cfgmod.schema()}


@app.post("/api/config")
def set_config(data: dict):
    cfg = cfgmod.update_from_dict(STATE["cfg"], data)
    STATE["cfg"] = cfg
    cfgmod.save(cfg, CFG_PATH)
    e = STATE["engine"]
    if e and e.status not in ("error", "stopped"):
        e.command("set_config", cfg=cfg)
    return {"ok": True, "values": asdict(cfg)}


@app.get("/api/trades")
def trades(limit: int = 100, virtual: bool = False):
    e = STATE["engine"]
    mode = e.mode if e else None
    return storage.recent(min(limit, 1000), virtual=virtual, mode=mode)


@app.post("/api/ai/reset")
def ai_reset():
    e = eng()
    with e.lock:
        e.learner.reset()
    e._log("AI 학습 상태를 초기화했습니다.", "warn")
    return {"ok": True}


@app.get("/api/state")
def state():
    e = STATE["engine"]
    return e.snapshot() if e else {"status": "disconnected"}


@app.websocket("/ws")
async def ws(websocket: WebSocket):
    if TOKEN and not secrets.compare_digest(websocket.query_params.get("token", ""), TOKEN):
        await websocket.close(code=4401)
        return
    await websocket.accept()
    try:
        while True:
            e = STATE["engine"]
            snap = await asyncio.to_thread(e.snapshot) if e else {"status": "disconnected"}
            await websocket.send_json(snap)
            await asyncio.sleep(0.5)
    except (WebSocketDisconnect, RuntimeError):
        return


def run():
    import uvicorn
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "8000"))
    if host not in ("127.0.0.1", "localhost") and not TOKEN:
        log.warning("외부 접속 허용(HOST=%s) 시 반드시 APP_TOKEN 을 설정하세요!", host)
    uvicorn.run(app, host=host, port=port, log_level="info")
