import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
NODE = shutil.which("node")

POLICY_JS = r"""
const fs = require('fs'), vm = require('vm');
const ctx = { self: {} };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(process.argv[1], 'utf8'), ctx);
const f = ctx.self.studyGuardShouldSample;
console.log(JSON.stringify({
  same_fresh:      f('a', 'a', 1000, 0),
  url_changed:     f('b', 'a', 1000, 0),
  interval_reached:f('a', 'a', 7000, 1000),
  interval_short:  f('a', 'a', 6999, 1000)
}));
"""


@pytest.fixture(scope="module")
def policy():
    if not NODE:
        pytest.skip("node 不可用")
    out = subprocess.run([NODE, "-e", POLICY_JS, str(ROOT / "extension" / "policy.js")],
                         capture_output=True, text=True, encoding="utf-8",
                         errors="replace", check=True)
    return json.loads(out.stdout)


def test_url_change_triggers_immediate_sample(policy):
    assert policy["url_changed"] is True


def test_same_url_does_not_resample_within_interval(policy):
    assert policy["same_fresh"] is False
    assert policy["interval_short"] is False


def test_same_url_resamples_after_interval(policy):
    """回归：特征只在 URL 变化时采一次，慢加载的游戏会永久漏判。"""
    assert policy["interval_reached"] is True


BLOCKED_URL_JS = r"""
const fs = require('fs'), vm = require('vm');
const ctx = { self: {}, URLSearchParams, URL };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(process.argv[1], 'utf8'), ctx);
console.log(ctx.self.studyGuardBlockedUrl(
  'chrome-extension://abc/blocked.html',
  { host: 'www.4399.com', at: 1733000000000, reason: 'domain' }));
"""


def test_blocked_url_carries_host_and_reason():
    if not NODE:
        pytest.skip("node 不可用")
    out = subprocess.run([NODE, "-e", BLOCKED_URL_JS,
                          str(ROOT / "extension" / "policy.js")],
                         capture_output=True, text=True, encoding="utf-8",
                         errors="replace", check=True).stdout.strip()
    assert out.startswith("chrome-extension://abc/blocked.html?")
    assert "host=www.4399.com" in out
    assert "reason=domain" in out
    assert "at=1733000000000" in out


COMBO_JS = r"""
const fs = require('fs'), vm = require('vm');
const ctx = { self: {}, URLSearchParams, URL };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(process.argv[1], 'utf8'), ctx);
const f = ctx.self.studyGuardIsUnlockCombo;
console.log(JSON.stringify({
  full:   f({ ctrlKey: true, altKey: true, shiftKey: true, key: 'U' }),
  lower:  f({ ctrlKey: true, altKey: true, shiftKey: true, key: 'u' }),
  noAlt:  f({ ctrlKey: true, altKey: false, shiftKey: true, key: 'u' }),
  wrongKey: f({ ctrlKey: true, altKey: true, shiftKey: true, key: 'i' }),
  plain:  f({ ctrlKey: false, altKey: false, shiftKey: false, key: 'u' })
}));
"""


def test_unlock_combo_requires_all_three_modifiers():
    if not NODE:
        pytest.skip("node 不可用")
    out = subprocess.run([NODE, "-e", COMBO_JS,
                          str(ROOT / "extension" / "policy.js")],
                         capture_output=True, text=True, encoding="utf-8",
                         errors="replace", check=True).stdout
    r = json.loads(out)
    assert r["full"] is True and r["lower"] is True
    assert r["noAlt"] is False
    assert r["wrongKey"] is False
    assert r["plain"] is False


PLAY_DELTA_JS = r"""
const fs = require('fs'), vm = require('vm');
const ctx = { self: {}, URLSearchParams, URL };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(process.argv[1], 'utf8'), ctx);
const f = ctx.self.studyGuardPlayDelta;
console.log(JSON.stringify({
  first:   f(1000000, 0),
  thirty:  f(1000000 + 30000, 1000000),
  short:   f(1000500, 1000000),
  long:    f(1000000 + 300000, 1000000),
  capped:  f(1000000 + 100000, 1000000),
  back:    f(1000000, 1000000 + 1000)
}));
"""


def test_play_delta_accounting():
    if not NODE:
        pytest.skip("node 不可用")
    out = subprocess.run([NODE, "-e", PLAY_DELTA_JS,
                          str(ROOT / "extension" / "policy.js")],
                         capture_output=True, text=True, encoding="utf-8",
                         errors="replace", check=True).stdout
    r = json.loads(out)
    assert r["first"] == 0            # 没有上一次时间戳
    assert r["thirty"] == 30
    assert r["short"] == 1            # 不足 1 秒按 1 秒
    assert r["long"] == 0             # 超过 2 分钟视为休眠，不补记
    assert r["capped"] == 90          # 单次上限 90 秒
    assert r["back"] == 0             # 时钟回拨


def test_admin_page_ids_exist():
    """后台脚本里 $('x') 引用的元素必须在 admin.html 里存在（防手滑）。"""
    import re
    html = (ROOT / "extension" / "admin.html").read_text(encoding="utf-8")
    js = (ROOT / "extension" / "admin.js").read_text(encoding="utf-8")
    ids = set(re.findall(r'id="([^"]+)"', html))
    used = set(re.findall(r'\$\("([^"]+)"\)', js))
    assert used <= ids, sorted(used - ids)


def test_admin_html_loads_local_assets_only():
    """后台页不能引外链（MV3 CSP 会拦，也会泄露）。"""
    html = (ROOT / "extension" / "admin.html").read_text(encoding="utf-8")
    assert "http://" not in html and "https://" not in html
    assert "admin.js" in html and "admin.css" in html
