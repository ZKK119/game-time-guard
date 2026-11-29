from __future__ import annotations

from typing import Protocol

from agent.auth import generate_recovery_code, hash_secret, normalize_recovery

MIN_PASSWORD = 8
MAX_ATTEMPTS = 5


class SetupIO(Protocol):
    def ask_password(self) -> str: ...
    def ask_confirm(self) -> str: ...
    def show_recovery(self, code: str) -> None: ...
    def ask_recovery_group(self) -> str: ...
    def show_error(self, message: str) -> None: ...


def run_setup(io: SetupIO, gen=generate_recovery_code,
              max_attempts: int = MAX_ATTEMPTS) -> dict | None:
    password = ""
    for _ in range(max_attempts):
        candidate = io.ask_password()
        if len(candidate) < MIN_PASSWORD:
            io.show_error(f"口令至少 {MIN_PASSWORD} 位")
            continue
        if io.ask_confirm() != candidate:
            io.show_error("两次输入不一致")
            continue
        password = candidate
        break
    if not password:
        return None
    code = gen()
    io.show_recovery(code)
    expected = code.split("-")[1]
    if io.ask_recovery_group().strip().upper() != expected:
        io.show_error("恢复码校验失败，请重新设置")
        return None
    return {"password": password, "recovery_code": code}


def apply_setup(cfg: dict, result: dict) -> dict:
    cfg["password_hash"] = hash_secret(result["password"])
    cfg["recovery_hash"] = hash_secret(normalize_recovery(result["recovery_code"]))
    return cfg


class TkSetupIO:
    """极简 tkinter 三页向导。"""

    def __init__(self):
        import tkinter as tk
        from tkinter import messagebox

        self._tk = tk
        self._mb = messagebox
        self.root = tk.Tk()
        self.root.title("学习守护 · 首次设置")
        self.root.geometry("520x360")
        self.root.attributes("-topmost", True)

    def _ask(self, title: str, prompt: str, show: str | None = None) -> str:
        from tkinter import simpledialog

        return simpledialog.askstring(title, prompt, show=show,
                                      parent=self.root) or ""

    def ask_password(self) -> str:
        return self._ask("设置口令", "请输入退出/关闭用的口令（至少 8 位）", show="*")

    def ask_confirm(self) -> str:
        return self._ask("设置口令", "请再输入一遍口令", show="*")

    def show_recovery(self, code: str) -> None:
        self._mb.showwarning(
            "请抄写恢复码",
            f"恢复码：{code}\n\n请抄在纸上或手机里。\n程序只保存哈希，无法找回原文。",
            parent=self.root,
        )

    def ask_recovery_group(self) -> str:
        return self._ask("校验恢复码", "请输入恢复码的第 2 组（4 位）")

    def show_error(self, message: str) -> None:
        self._mb.showerror("无法继续", message, parent=self.root)

    def close(self) -> None:
        self.root.destroy()


def run_setup_tk() -> dict | None:
    io = TkSetupIO()
    try:
        return run_setup(io)
    finally:
        io.close()
