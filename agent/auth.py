from __future__ import annotations

import base64
import hashlib
import hmac
import os
import secrets
import time

ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"   # 去掉 0 O 1 I L
ITERATIONS = 200_000
PREFIX = "pbkdf2_sha256"
CODE_GROUPS = 4
GROUP_LEN = 4


def _b64e(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


def _b64d(text: str) -> bytes:
    return base64.b64decode(text.encode("ascii"), validate=True)


def hash_secret(secret: str, salt: bytes | None = None, iterations: int = ITERATIONS) -> str:
    salt = salt if salt is not None else os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", secret.encode("utf-8"), salt, iterations)
    return f"{PREFIX}${iterations}${_b64e(salt)}${_b64e(dk)}"


def verify_secret(secret: str, stored: str) -> bool:
    try:
        prefix, iterations, salt_b64, hash_b64 = stored.split("$")
        if prefix != PREFIX:
            return False
        expected = _b64d(hash_b64)
        dk = hashlib.pbkdf2_hmac(
            "sha256", secret.encode("utf-8"), _b64d(salt_b64), int(iterations)
        )
    except (ValueError, TypeError):
        return False
    return hmac.compare_digest(dk, expected)


def generate_recovery_code() -> str:
    chars = [secrets.choice(ALPHABET) for _ in range(CODE_GROUPS * GROUP_LEN)]
    return "-".join(
        "".join(chars[i : i + GROUP_LEN]) for i in range(0, len(chars), GROUP_LEN)
    )


def normalize_recovery(text: str) -> str:
    return "".join(ch for ch in text.upper() if ch.isalnum())


class AttemptLimiter:
    """连续失败 limit 次后，锁定 lock_seconds 秒（只延迟，不锁死）。"""

    def __init__(self, limit: int = 10, lock_seconds: float = 600.0, now_fn=time.time):
        self.limit = limit
        self.lock_seconds = lock_seconds
        self._now = now_fn
        self._failures = 0
        self._lock_until = 0.0

    def register_failure(self) -> None:
        self._failures += 1
        if self._failures >= self.limit:
            self._lock_until = self._now() + self.lock_seconds

    def is_locked(self) -> bool:
        return self._now() < self._lock_until

    def remaining(self) -> float:
        return max(0.0, self._lock_until - self._now())

    def reset(self) -> None:
        self._failures = 0
        self._lock_until = 0.0
