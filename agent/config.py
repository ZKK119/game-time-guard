from __future__ import annotations

import copy
import json
import os
import shutil
from pathlib import Path
from typing import Any

DEFAULTS: dict[str, Any] = {
    "mode": "observe",
    "blockMode": "page",              # page | blank | study | close | video
    "studyUrl": "https://basic.smartedu.cn/",
    "studyDomains": ["basic.smartedu.cn", "smartedu.cn", "ykt.eduyun.cn"],
    "dailyStudyMinutes": 120,
    "passMinutes": 30,
    "observeDays": 3,
    "scoreThreshold": 40,
    "passDailyMaxMinutes": 120,
    "completeRatio": 0.95,
    "minVideoSeconds": 300,
    "videoAllowlist": [],
    "port": 0,
    "blockedHotkeys": [
        "ALT+F4", "ALT+TAB", "ALT+ESC", "WIN", "WIN+D",
        "WIN+R", "WIN+TAB", "CTRL+ESC", "CTRL+SHIFT+ESC",
    ],
    "panic": {"hotkey": "CTRL+ALT+SHIFT+Q", "holdMs": 5000},
    "password_hash": "",
    "recovery_hash": "",
    "lifecycle": {
        "trigger": "native-messaging",
        "exitOnPortClose": True,
        "keepAliveOnLock": True,
    },
}

SUBDIRS = ("logs", "videos", "rules", "state")


def ensure_dirs(base: Path) -> None:
    for name in SUBDIRS:
        (base / name).mkdir(parents=True, exist_ok=True)


def _merge(defaults: dict, override: dict) -> dict:
    out = copy.deepcopy(defaults)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _merge(out[key], value)
        else:
            out[key] = value
    return out


def write_json(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, path)


def load_config(base: Path) -> dict:
    base = Path(base)
    path = base / "config.json"
    ensure_dirs(base)
    if not path.exists():
        cfg = copy.deepcopy(DEFAULTS)
        save_config(base, cfg)
        return cfg
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            raise ValueError("config root must be an object")
    except (json.JSONDecodeError, ValueError, UnicodeDecodeError):
        shutil.copy2(path, path.with_name("config.json.bad"))
        cfg = copy.deepcopy(DEFAULTS)
        save_config(base, cfg)
        return cfg
    return _merge(DEFAULTS, raw)


def save_config(base: Path, cfg: dict) -> None:
    write_json(Path(base) / "config.json", cfg)
