from agent.setup_ui import apply_setup, run_setup


class FakeIO:
    def __init__(self, passwords, group_ok=True):
        self.passwords = list(passwords)
        self.group_ok = group_ok
        self.errors = []
        self.shown = None

    def ask_password(self):
        return self.passwords.pop(0) if self.passwords else ""

    def ask_confirm(self):
        return self.passwords.pop(0) if self.passwords else ""

    def show_recovery(self, code):
        self.shown = code

    def ask_recovery_group(self):
        return self.shown.split("-")[1] if self.group_ok else "ZZZZ"

    def show_error(self, message):
        self.errors.append(message)


def test_short_password_is_rejected_then_retried():
    io = FakeIO(["short", "short", "hunter22", "hunter22"])
    result = run_setup(io)
    assert result is not None
    assert result["password"] == "hunter22"
    assert any("至少" in e for e in io.errors)


def test_mismatched_confirmation_is_rejected():
    io = FakeIO(["hunter22", "hunter23", "otherpass", "otherpass"])
    result = run_setup(io)
    assert result["password"] == "otherpass"
    assert any("不一致" in e for e in io.errors)


def test_wrong_recovery_group_aborts():
    io = FakeIO(["hunter22", "hunter22"], group_ok=False)
    assert run_setup(io) is None
    assert io.shown and len(io.shown.split("-")) == 4


def test_result_records_both_hashes():
    from agent.auth import verify_secret

    io = FakeIO(["hunter22", "hunter22"])
    result = run_setup(io)
    cfg = apply_setup({}, result)
    assert verify_secret("hunter22", cfg["password_hash"])
    assert not verify_secret("wrong", cfg["password_hash"])
    assert verify_secret(
        "".join(ch for ch in result["recovery_code"] if ch.isalnum()),
        cfg["recovery_hash"],
    )


def test_abort_after_too_many_short_passwords():
    io = FakeIO(["a"] * 20)
    assert run_setup(io) is None


def test_make_hashes_roundtrip():
    from tools.set_password import make_hashes
    from agent.auth import verify_secret, normalize_recovery

    hashes = make_hashes("hunter22", "ABCD-EFGH-2345-6789")
    assert verify_secret("hunter22", hashes["password_hash"])
    assert verify_secret(normalize_recovery("ABCD-EFGH-2345-6789"),
                         hashes["recovery_hash"])
    assert not verify_secret("wrong", hashes["password_hash"])
