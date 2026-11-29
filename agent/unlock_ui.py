from __future__ import annotations


class TkUnlockPrompt:
    """输入口令或恢复码并选择动作。返回 {"secret", "action"} 或 None。"""

    def __call__(self) -> dict | None:
        import tkinter as tk
        from tkinter import messagebox, simpledialog

        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        try:
            secret = simpledialog.askstring(
                "学习守护", "输入口令或恢复码", show="*", parent=root) or ""
            if not secret:
                return None
            choice = messagebox.askyesnocancel(
                "学习守护",
                "是：临时放行 60 分钟\n否：关闭拦截直到守护退出\n取消：什么也不做",
                parent=root,
            )
            if choice is None:
                return None
            return {"secret": secret,
                    "action": "release" if choice else "quit"}
        finally:
            root.destroy()
