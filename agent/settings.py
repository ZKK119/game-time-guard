"""设置的纯逻辑：校验 + 归一化，不碰文件。便于单元测试。"""
from __future__ import annotations

import re

BLOCK_MODES = ("page", "blank", "close", "video")
MODES = ("observe", "enforce")
DOMAIN_RE = re.compile(r"^[a-z0-9.-]+$")


def normalize_domain(text: str) -> str | None:
    d = str(text or "").strip().lower()
    if not d:
        return None
    d = re.sub(r"^[a-z]+://", "", d)
    d = d.split("/")[0].split(":")[0]
    d = d.strip(".")
    if not DOMAIN_RE.match(d) or "." not in d:
        return None
    return d


def apply_settings(cfg: dict, *, daily_game_minutes=None, block_mode=None,
                   pass_minutes=None, score_threshold=None,
                   mode=None) -> tuple[dict, list[str]]:
    """把命令行参数校验后写入 cfg 的副本；非法值不写，返回错误列表。"""
    out = dict(cfg)
    errors: list[str] = []

    if daily_game_minutes is not None:
        if isinstance(daily_game_minutes, bool) or not isinstance(daily_game_minutes, int):
            errors.append("每日游戏时长必须是整数分钟")
        elif not 0 <= daily_game_minutes <= 1440:
            errors.append("每日游戏时长必须在 0–1440 分钟之间")
        else:
            out["dailyGameMinutes"] = daily_game_minutes

    if pass_minutes is not None:
        if not isinstance(pass_minutes, int) or not 5 <= pass_minutes <= 600:
            errors.append("追加额度必须在 5–600 分钟之间")
        else:
            out["passMinutes"] = pass_minutes

    if score_threshold is not None:
        if not isinstance(score_threshold, int) or not 0 <= score_threshold <= 200:
            errors.append("识别阈值必须在 0–200 之间")
        else:
            out["scoreThreshold"] = score_threshold

    if block_mode is not None:
        if block_mode not in BLOCK_MODES:
            errors.append("拦截方式只能是 " + " / ".join(BLOCK_MODES))
        else:
            out["blockMode"] = block_mode

    if mode is not None:
        if mode not in MODES:
            errors.append("模式只能是 observe / enforce")
        else:
            out["mode"] = mode

    return out, errors


def play_today_seconds(state: dict, today: str) -> float:
    play = (state or {}).get("play") or {}
    if play.get("date") != today:
        return 0.0
    return float(play.get("seconds", 0.0))


def play_today_bonus(state: dict, today: str) -> float:
    play = (state or {}).get("play") or {}
    if play.get("date") != today:
        return 0.0
    return float(play.get("bonusSeconds", 0.0))
