from __future__ import annotations


class HoldTracker:
    """按住达到 hold_seconds 时返回一次 True；松开即重置。"""

    def __init__(self, hold_seconds: float = 5.0):
        self.hold_seconds = hold_seconds
        self._since: float | None = None
        self._fired = False

    def update(self, pressed: bool, now: float) -> bool:
        if not pressed:
            self._since = None
            self._fired = False
            return False
        if self._since is None:
            self._since = now
            return False
        if self._fired:
            return False
        if now - self._since >= self.hold_seconds:
            self._fired = True
            return True
        return False
