from __future__ import annotations

import json
import time
from pathlib import Path

from agent.config import write_json


def accept_sample(*, prev: float, played: float, dt: float, rate: float,
                  seeking: bool, video_id: str, current_id: str,
                  complete_ratio: float,
                  duration: float = 0.0) -> tuple[bool, str]:
    if video_id != current_id:
        return False, "wrong-video"
    if abs(rate - 1.0) > 1e-6:
        return False, "bad-rate"
    if seeking:
        return False, "seeking"
    delta = played - prev
    if delta < 0:
        return False, "non-monotonic"
    if delta > dt * 1.15 + 0.25:
        return False, "delta-too-large"
    if duration > 0 and played >= duration * complete_ratio:
        return True, "complete"
    return True, "ok"


class Ledger:
    def __init__(self, path: Path, now_fn=time.time,
                 pass_daily_max_minutes: int = 120):
        self.path = Path(path)
        self._now = now_fn
        self.pass_daily_max_minutes = pass_daily_max_minutes
        self.state = self._load()
        self._last_sample_at = 0.0

    # ---------- 持久化 ----------
    def _load(self) -> dict:
        if self.path.exists():
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(data, dict):
                    data.setdefault("videos", {})
                    data.setdefault("pass_until", 0.0)
                    data.setdefault("pass_used", {})
                    data.setdefault("recovery_used", False)
                    return data
            except (json.JSONDecodeError, UnicodeDecodeError):
                pass
        return {"videos": {}, "pass_until": 0.0, "pass_used": {},
                "recovery_used": False}

    def save(self) -> None:
        write_json(self.path, self.state)

    # ---------- 视频状态 ----------
    def video_state(self, video_id: str) -> dict:
        return self.state["videos"].setdefault(
            video_id, {"watched": 0.0, "completed": 0, "last_played": 0.0}
        )

    def mark_complete(self, video_id: str) -> None:
        st = self.video_state(video_id)
        st["completed"] = int(st.get("completed", 0)) + 1
        st["last_played"] = self._now()
        self.save()

    # ---------- 进度 ----------
    def record(self, *, video_id: str, current_id: str, duration: float,
               played: float, dt: float, rate: float, seeking: bool,
               complete_ratio: float = 0.95) -> dict:
        st = self.video_state(video_id)
        prev = float(st.get("watched", 0.0))
        ok, why = accept_sample(
            prev=prev, played=played, dt=dt, rate=rate, seeking=seeking,
            video_id=video_id, current_id=current_id,
            complete_ratio=complete_ratio, duration=duration,
        )
        complete = why == "complete"
        result = {"accepted": ok, "reason": why, "effective": prev,
                  "complete": complete}
        if ok:
            st["watched"] = float(played)
            st["last_played"] = self._now()
            result["effective"] = float(played)
            if complete:
                st["completed"] = int(st.get("completed", 0)) + 1
            self.save()
        return result

    # ---------- 通行证 ----------
    def _today(self) -> str:
        return time.strftime("%Y-%m-%d", time.localtime(self._now()))

    def pass_active(self) -> bool:
        return self._now() < float(self.state.get("pass_until", 0.0))

    def pass_remaining(self) -> float:
        return max(0.0, float(self.state.get("pass_until", 0.0)) - self._now())

    def grant_pass(self, minutes: int) -> dict:
        today = self._today()
        used = self.state["pass_used"]
        if used.get("date") != today:
            used.clear()
            used["date"] = today
            used["seconds"] = 0
        used["seconds"] = float(used.get("seconds", 0)) + minutes * 60
        effective = minutes
        if used["seconds"] > self.pass_daily_max_minutes * 60:
            effective = min(minutes, 5)
        self.state["pass_until"] = self._now() + effective * 60
        self.save()
        return {"minutes": effective, "used_today": used["seconds"]}

    # ---------- 选片 ----------
    def pick_video(self, videos: list[tuple[str, str]]) -> str | None:
        if not videos:
            return None

        def key(item: tuple[str, str]):
            vid, _ = item
            st = self.state["videos"].get(vid, {})
            return (
                int(st.get("completed", 0)),
                float(st.get("watched", 0.0)),
                float(st.get("last_played", 0.0)),
            )

        return sorted(videos, key=key)[0][0]
