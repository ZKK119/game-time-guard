import re

from agent.auth import (
    ALPHABET,
    AttemptLimiter,
    generate_recovery_code,
    hash_secret,
    normalize_recovery,
    verify_secret,
)


def test_hash_is_salted_and_verifiable():
    a = hash_secret("correct horse")
    b = hash_secret("correct horse")
    assert a != b                       # 随机 salt
    assert a.startswith("pbkdf2_sha256$200000$")
    assert verify_secret("correct horse", a)
    assert verify_secret("correct horse", b)


def test_wrong_secret_rejected():
    stored = hash_secret("right")
    assert not verify_secret("wrong", stored)
    assert not verify_secret("", stored)


def test_tampered_hash_rejected():
    stored = hash_secret("right")
    parts = stored.split("$")
    parts[3] = parts[3][:-4] + "AAAA"
    assert not verify_secret("right", "$".join(parts))
    assert not verify_secret("right", "garbage")


def test_recovery_code_shape():
    for _ in range(20):
        code = generate_recovery_code()
        assert re.fullmatch(r"[A-Z0-9]{4}(-[A-Z0-9]{4}){3}", code)
        assert all(ch in ALPHABET or ch == "-" for ch in code)
        for bad in "01OIL":
            assert bad not in code


def test_normalize_recovery_ignores_case_and_dashes():
    assert normalize_recovery(" abcd-efgh-2345-6789 ") == "ABCDEFGH23456789"


def test_limiter_locks_after_ten_failures_and_expires():
    clock = {"t": 1000.0}
    lim = AttemptLimiter(now_fn=lambda: clock["t"])
    for _ in range(9):
        lim.register_failure()
        assert not lim.is_locked()
    lim.register_failure()
    assert lim.is_locked()
    clock["t"] += 600
    assert not lim.is_locked()
    lim.register_failure()
    assert lim.is_locked()              # 计数未因过期清零
    lim.reset()
    assert not lim.is_locked()
