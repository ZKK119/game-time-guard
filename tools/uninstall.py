from __future__ import annotations

import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tools.install import unregister


def main() -> int:
    base = Path(__file__).resolve().parents[1]
    removed = unregister()
    print("已删除注册表键:", removed or "（无）")
    for name in ("edge-profile", "state"):
        target = base / name
        if target.exists():
            shutil.rmtree(target, ignore_errors=True)
            print("已删除:", target)
    for name in ("run_host.bat", "com.studyguard.host.json"):
        target = base / "native_host" / name
        if target.exists():
            target.unlink()
            print("已删除:", target)
    print("扩展请手动在 edge://extensions 移除；程序目录请手动删除。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
