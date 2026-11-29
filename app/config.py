"""전략/리스크 설정. 비밀번호 같은 민감정보는 절대 여기에 저장하지 않는다."""
from __future__ import annotations

import json
import os
from dataclasses import asdict, dataclass, fields


@dataclass
class StrategyConfig:
    # --- 시장 / 지표 ---
    symbol: str = "XAUUSD"
    timeframe_sec: int = 60            # 지표 계산용 봉 크기 (60/180/300/900)
    ema_fast: int = 9
    ema_slow: int = 21
    atr_period: int = 14
    er_period: int = 10                 # Kaufman 효율비 (추세 품질)
    min_efficiency: float = 0.30
    momentum_window_sec: int = 20       # 실시간 틱 모멘텀 측정 구간
    min_momentum_atr: float = 0.15
    confirm_ticks: int = 3              # 같은 방향 신호가 연속 몇 틱 유지돼야 확정

    # --- 진입 / 청산 ---
    risk_per_trade_pct: float = 0.5     # 1회 거래 최대 손실 = 자산의 %
    fixed_lot: float = 0.0              # >0 이면 고정 랏 사용
    max_lot: float = 1.0
    sl_atr: float = 1.6                 # 초기 손절 거리 (ATR 배수)
    breakeven_trigger_atr: float = 0.6  # 이만큼 수익이면 SL 을 본전+α 로
    breakeven_lock_atr: float = 0.1
    trail_atr: float = 1.0              # 트레일링 거리 (ATR 배수)
    trail_tighten: float = 0.5          # 수익(R)이 커질수록 트레일링을 조임
    min_trail_atr: float = 0.35
    allow_reverse: bool = True          # 반대 신호 시 청산 후 반대 진입
    reverse_min_score: float = 0.55
    min_hold_sec: int = 15              # 진입 직후 휩쏘 방지
    reentry_cooldown_sec: int = 60      # 같은 방향 재진입 대기
    max_spread_atr: float = 0.25

    # --- AI ---
    ai_enabled: bool = True
    ai_min_prob: float = 0.55           # 승리 확률이 이 값 미만이면 진입 안함
    ai_warmup_trades: int = 30          # 이만큼 학습되기 전엔 필터 미적용
    ai_dir_warmup: int = 300            # 방향 예측 모델 워밍업 (봉 수)
    bandit_enabled: bool = True         # SL/트레일링 파라미터 자동 최적화
    virtual_trades: bool = True         # 진입 안 한 신호도 가상 거래로 학습

    # --- 계좌 보호 ---
    daily_max_loss_pct: float = 3.0
    max_consecutive_losses: int = 4
    cooldown_sec: int = 900
    max_trades_per_hour: int = 12
    trading_hours: str = ""             # 서버시간 기준, 예: "08-22" 또는 "02-11,14-22"

    # --- 손실 회복 모드 (기본 OFF, 강하게 제한됨) ---
    recovery_enabled: bool = False
    recovery_multiplier: float = 1.5    # 최대 2.0
    recovery_max_steps: int = 2         # 최대 3
    recovery_min_prob: float = 0.65

    # --- 주문 ---
    magic: int = 26112901
    deviation_points: int = 20


# 사용자 입력 허용 범위 (안전장치)
LIMITS = {
    "timeframe_sec": (60, 900), "ema_fast": (2, 100), "ema_slow": (3, 300),
    "atr_period": (2, 100), "er_period": (2, 100), "min_efficiency": (0.0, 1.0),
    "momentum_window_sec": (3, 600), "min_momentum_atr": (0.0, 5.0), "confirm_ticks": (1, 50),
    "risk_per_trade_pct": (0.01, 5.0), "fixed_lot": (0.0, 100.0), "max_lot": (0.01, 100.0),
    "sl_atr": (0.3, 10.0), "breakeven_trigger_atr": (0.1, 10.0), "breakeven_lock_atr": (0.0, 5.0),
    "trail_atr": (0.1, 10.0), "trail_tighten": (0.0, 5.0), "min_trail_atr": (0.05, 10.0),
    "reverse_min_score": (0.0, 1.0), "min_hold_sec": (0, 3600), "reentry_cooldown_sec": (0, 3600),
    "max_spread_atr": (0.01, 5.0), "ai_min_prob": (0.3, 0.95), "ai_warmup_trades": (0, 10000),
    "ai_dir_warmup": (0, 100000), "daily_max_loss_pct": (0.1, 50.0),
    "max_consecutive_losses": (1, 100), "cooldown_sec": (0, 86400), "max_trades_per_hour": (1, 1000),
    "recovery_multiplier": (1.0, 2.0), "recovery_max_steps": (0, 3), "recovery_min_prob": (0.5, 0.99),
    "deviation_points": (0, 1000),
}

ALLOWED_TF = (60, 180, 300, 900)

LABELS = {
    "timeframe_sec": ("봉 크기(초)", "60/180/300/900"),
    "ema_fast": ("빠른 EMA", ""), "ema_slow": ("느린 EMA", ""), "atr_period": ("ATR 기간", ""),
    "er_period": ("효율비 기간", "추세 품질 측정"), "min_efficiency": ("최소 효율비", "낮으면 횡보장 진입 증가"),
    "momentum_window_sec": ("모멘텀 구간(초)", "실시간 가격 방향 측정"),
    "min_momentum_atr": ("최소 모멘텀(ATR)", ""), "confirm_ticks": ("확정 틱 수", "휩쏘 방지"),
    "risk_per_trade_pct": ("1회 리스크 %", "손절 시 자산 대비 손실"),
    "fixed_lot": ("고정 랏", "0 = 리스크 기반 자동"), "max_lot": ("최대 랏", ""),
    "sl_atr": ("초기 SL (ATR)", "AI 밴딧이 켜져 있으면 자동 조정"),
    "breakeven_trigger_atr": ("본전 이동 트리거 (ATR)", ""), "breakeven_lock_atr": ("본전 + 잠금 (ATR)", ""),
    "trail_atr": ("트레일링 거리 (ATR)", ""), "trail_tighten": ("트레일링 조임 강도", "수익 R 증가 시"),
    "min_trail_atr": ("최소 트레일링 (ATR)", ""), "allow_reverse": ("방향 전환 시 반대 진입", ""),
    "reverse_min_score": ("전환 최소 신호 강도", "0~1"), "min_hold_sec": ("최소 보유(초)", ""),
    "reentry_cooldown_sec": ("같은방향 재진입 대기(초)", ""), "max_spread_atr": ("최대 스프레드 (ATR)", ""),
    "ai_enabled": ("AI 필터 사용", ""), "ai_min_prob": ("AI 최소 승률 확률", ""),
    "ai_warmup_trades": ("AI 워밍업 거래 수", ""), "ai_dir_warmup": ("방향모델 워밍업 봉 수", ""),
    "bandit_enabled": ("AI 파라미터 자동최적화", ""), "virtual_trades": ("가상거래 학습", "학습 속도 향상"),
    "daily_max_loss_pct": ("일일 최대 손실 %", "도달 시 당일 신규진입 중지"),
    "max_consecutive_losses": ("최대 연속 손실", "도달 시 쿨다운"), "cooldown_sec": ("쿨다운(초)", ""),
    "max_trades_per_hour": ("시간당 최대 거래", ""), "trading_hours": ("거래 시간(서버시간)", "예: 08-22"),
    "recovery_enabled": ("손실 회복 모드", "주의: 손실 후 랏 증가. 기본 OFF"),
    "recovery_multiplier": ("회복 배수", "최대 2.0"), "recovery_max_steps": ("회복 최대 단계", "최대 3"),
    "recovery_min_prob": ("회복 적용 최소 AI 확률", ""), "deviation_points": ("허용 슬리피지(포인트)", ""),
}

EDITABLE_EXCLUDE = {"symbol", "magic"}


def sanitize(cfg: StrategyConfig) -> StrategyConfig:
    for k, (lo, hi) in LIMITS.items():
        v = getattr(cfg, k)
        setattr(cfg, k, type(v)(min(hi, max(lo, v))))
    if cfg.timeframe_sec not in ALLOWED_TF:
        cfg.timeframe_sec = min(ALLOWED_TF, key=lambda t: abs(t - cfg.timeframe_sec))
    if cfg.ema_fast >= cfg.ema_slow:
        cfg.ema_slow = cfg.ema_fast + 1
    if cfg.min_trail_atr > cfg.trail_atr:
        cfg.min_trail_atr = cfg.trail_atr
    return cfg


def update_from_dict(cfg: StrategyConfig, data: dict) -> StrategyConfig:
    types = {f.name: f.type for f in fields(StrategyConfig)}
    cur = asdict(cfg)
    for k, v in data.items():
        if k not in types or k in EDITABLE_EXCLUDE:
            continue
        old = cur[k]
        try:
            if isinstance(old, bool):
                cur[k] = v if isinstance(v, bool) else str(v).lower() in ("1", "true", "on", "yes")
            elif isinstance(old, int):
                cur[k] = int(float(v))
            elif isinstance(old, float):
                cur[k] = float(v)
            else:
                cur[k] = str(v)
        except (TypeError, ValueError):
            continue
    return sanitize(StrategyConfig(**cur))


def schema() -> list[dict]:
    out = []
    defaults = asdict(StrategyConfig())
    for k, v in defaults.items():
        if k in EDITABLE_EXCLUDE:
            continue
        label, help_ = LABELS.get(k, (k, ""))
        t = "bool" if isinstance(v, bool) else "int" if isinstance(v, int) else "float" if isinstance(v, float) else "str"
        item = {"key": k, "label": label, "help": help_, "type": t}
        if k in LIMITS:
            item["min"], item["max"] = LIMITS[k]
        out.append(item)
    return out


def load(path: str) -> StrategyConfig:
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as f:
                return update_from_dict(StrategyConfig(), json.load(f))
        except Exception:
            pass
    return StrategyConfig()


def save(cfg: StrategyConfig, path: str) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(asdict(cfg), f, ensure_ascii=False, indent=2)
