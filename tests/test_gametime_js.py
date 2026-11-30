import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")
CORE_TEST = ROOT / "tests" / "gametime_core.test.js"


def test_gametime_core_suite_passes():
    """策略引擎 + 计时器的 24 条核心用例（时间窗口/额度/优先级/暂停/重启恢复）。"""
    if not NODE:
        pytest.skip("node 不可用")
    out = subprocess.run([NODE, str(CORE_TEST)], capture_output=True,
                         text=True, encoding="utf-8", errors="replace")
    if out.returncode != 0:
        pytest.fail(out.stdout + out.stderr)
    assert "24/24 passed" in out.stdout
