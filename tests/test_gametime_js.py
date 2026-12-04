import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")
SUITES = sorted(list((ROOT / "tests").glob("gametime_*.test.js"))
                + list((ROOT / "tests").glob("extension_*.test.js")))


def test_gametime_core_suite_passes():
    """核心用例：时间窗口/额度/优先级/暂停/重启恢复 + 规则校验/节假日/认证。"""
    if not NODE:
        pytest.skip("node 不可用")
    assert SUITES, "没有找到 node 用例"
    for suite in SUITES:
        out = subprocess.run(
            [NODE, str(suite)],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
        )
        if out.returncode != 0:
            pytest.fail(suite.name + "\n" + out.stdout + out.stderr)
        assert "passed" in out.stdout, suite.name
