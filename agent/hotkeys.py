from __future__ import annotations

import ctypes
import ctypes.wintypes as wt
import threading

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

WH_KEYBOARD_LL = 13
WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
WM_SYSKEYDOWN = 0x0104
WM_SYSKEYUP = 0x0105
WM_QUIT = 0x0012
VK_LWIN, VK_RWIN = 0x5B, 0x5C

VK_NAMES = {
    0x73: "F4", 0x09: "TAB", 0x1B: "ESC", 0x44: "D", 0x52: "R",
    0x5B: "WIN", 0x51: "Q", 0x43: "C", 0x0D: "ENTER",
}
MOD_ORDER = ("CTRL", "ALT", "SHIFT", "WIN")

user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
user32.GetAsyncKeyState.restype = ctypes.c_short
user32.SetWindowsHookExW.restype = ctypes.c_void_p
user32.CallNextHookEx.restype = ctypes.c_ssize_t
user32.UnhookWindowsHookEx.argtypes = [ctypes.c_void_p]
user32.GetMessageW.argtypes = [ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT]
user32.GetMessageW.restype = ctypes.c_int
user32.TranslateMessage.argtypes = [ctypes.POINTER(wt.MSG)]
user32.DispatchMessageW.argtypes = [ctypes.POINTER(wt.MSG)]
user32.PostThreadMessageW.argtypes = [wt.DWORD, wt.UINT, wt.WPARAM, wt.LPARAM]
kernel32.GetCurrentThreadId.restype = wt.DWORD


def key_id(vk: int, mods: frozenset[str]) -> str | None:
    if vk in (VK_LWIN, VK_RWIN):
        return "WIN"
    name = VK_NAMES.get(vk)
    if name is None:
        return None
    if "WIN" in mods:
        prefix = ["WIN"] + [m for m in MOD_ORDER if m in mods and m != "WIN"]
    else:
        prefix = [m for m in MOD_ORDER if m in mods]
    if not prefix:
        return None
    return "+".join(prefix + [name])


class _KBDLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [("vkCode", wt.DWORD), ("scanCode", wt.DWORD),
                ("flags", wt.DWORD), ("time", wt.DWORD),
                ("dwExtraInfo", ctypes.POINTER(wt.ULONG))]


_HOOKPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_int, wt.WPARAM, wt.LPARAM)


class KeyboardBlocker:
    """锁定期吞掉指定组合键；解锁后卸载钩子，不留常驻开销。"""

    PANIC_VK = 0x51          # Q

    def __init__(self, names: set[str]):
        self.names = {n.upper() for n in names}
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._thread_id = 0
        self._hook = None
        self._proc = None
        self._blocked: list[str] = []

    @property
    def active(self) -> bool:
        return self._hook is not None

    def install(self, timeout: float = 2.0) -> bool:
        if self._thread:
            return True
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()
        self._thread.join(timeout=0.3)
        return True

    def _current_mods(self) -> frozenset[str]:
        mods = set()
        if user32.GetAsyncKeyState(0x11) & 0x8000:
            mods.add("CTRL")
        if user32.GetAsyncKeyState(0x12) & 0x8000:
            mods.add("ALT")
        if user32.GetAsyncKeyState(0x10) & 0x8000:
            mods.add("SHIFT")
        if (user32.GetAsyncKeyState(VK_LWIN) | user32.GetAsyncKeyState(VK_RWIN)) & 0x8000:
            mods.add("WIN")
        return frozenset(mods)

    def panic_pressed(self) -> bool:
        """Ctrl+Alt+Shift+Q 是否同时按下（按住多久由 HoldTracker 判定）。"""
        mods = self._current_mods()
        if not {"CTRL", "ALT", "SHIFT"} <= mods:
            return False
        return bool(user32.GetAsyncKeyState(self.PANIC_VK) & 0x8000)

    def _run(self) -> None:
        self._thread_id = kernel32.GetCurrentThreadId()

        def _cb(code, wparam, lparam):
            if code >= 0 and wparam in (WM_KEYDOWN, WM_SYSKEYDOWN):
                kb = ctypes.cast(lparam, ctypes.POINTER(_KBDLLHOOKSTRUCT)).contents
                ident = key_id(int(kb.vkCode), self._current_mods())
                if ident and ident in self.names:
                    self._blocked.append(ident)
                    return 1
            return user32.CallNextHookEx(None, code, wparam, lparam)

        self._proc = _HOOKPROC(_cb)
        self._hook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, self._proc, None, 0)
        msg = wt.MSG()
        while not self._stop.is_set() and user32.GetMessageW(
                ctypes.byref(msg), 0, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))

    def take_blocked(self) -> list[str]:
        out, self._blocked = self._blocked, []
        return out

    def uninstall(self) -> None:
        self._stop.set()
        if self._thread_id:
            user32.PostThreadMessageW(self._thread_id, WM_QUIT, 0, 0)
        if self._hook:
            user32.UnhookWindowsHookEx(self._hook)
            self._hook = None
        if self._thread:
            self._thread.join(timeout=2)
            self._thread = None
