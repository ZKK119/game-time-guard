from __future__ import annotations

import json
import subprocess
import time
from pathlib import Path

MPV_CANDIDATES = (
    r"C:\Program Files\MPV Player\mpv.exe",
    r"C:\Program Files\mpv\mpv.exe",
)

LUA_SCRIPT = Path(__file__).resolve().parents[1] / "player" / "sg_progress.lua"


def find_mpv() -> Path | None:
    for raw in MPV_CANDIDATES:
        path = Path(raw)
        if path.is_file():
            return path
    return None


def build_args(mpv: Path, video: Path, snapshot: Path, *,
               speed: float = 1.0, lua: Path | None = None) -> list[str]:
    script = (lua or LUA_SCRIPT).resolve()
    return [
        str(mpv),
        str(Path(video).resolve()),
        "--fullscreen",
        "--no-border",
        "--ontop",
        "--no-osc",
        "--no-osd-bar",
        "--osd-level=0",
        "--no-input-default-bindings",
        "--no-input-cursor",
        "--really-quiet",
        "--no-terminal",
        "--keep-open=yes",
        "--no-resume-playback",
        "--save-position-on-quit=no",
        "--hwdec=auto-safe",
        f"--speed={speed}",
        f"--script={script}",
        f"--script-opts=sg-progress-file={Path(snapshot).resolve()}",
    ]


class MpvPlayer:
    """用 mpv 播放学习视频，进度由 Lua 脚本写快照文件，Python 轮询读取。

    不用命名管道：Windows 上 mpv 的 IPC 管道在本机会阻塞写入（已实测）。
    """

    def __init__(self, *, video: Path, snapshot: Path,
                 mpv: Path | None = None, spawn=None,
                 now_fn=time.time, sleep=time.sleep,
                 max_wait: float = 8.0, speed: float = 1.0):
        self.video = Path(video)
        self.snapshot = Path(snapshot)
        self._mpv = mpv if mpv is not None else find_mpv()
        self._spawn = spawn or self._default_spawn
        self._now = now_fn
        self._sleep = sleep
        self.max_wait = max_wait
        self.speed = speed
        self._proc = None

    def _default_spawn(self, args: list[str]):
        return subprocess.Popen(
            args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, close_fds=True,
        )

    def alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def read_snapshot(self) -> dict | None:
        try:
            raw = self.snapshot.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            return None
        first = raw.splitlines()[0].strip() if raw.strip() else ""
        if not first:
            return None
        try:
            data = json.loads(first)
        except json.JSONDecodeError:
            return None
        if not isinstance(data, dict):
            return None
        for key in ("pos", "dur", "speed"):
            if not isinstance(data.get(key), (int, float)):
                return None
        return data

    def ensure(self) -> bool:
        if self.alive() and self.read_snapshot():
            return True
        if self._mpv is None:
            return False
        try:
            self.snapshot.unlink()
        except OSError:
            pass
        args = build_args(self._mpv, self.video, self.snapshot, speed=self.speed)
        self._proc = self._spawn(args)
        deadline = self._now() + self.max_wait
        while self._now() < deadline:
            snap = self.read_snapshot()
            if snap and snap.get("loaded") and snap.get("pos", -1) >= 0:
                return True
            if not self.alive():
                return False
            self._sleep(0.25)
        return False

    def stop(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        try:
            if proc.poll() is None:
                proc.terminate()
                for _ in range(20):
                    if proc.poll() is not None:
                        break
                    time.sleep(0.05)
                if proc.poll() is None:
                    proc.kill()
        except OSError:
            pass
