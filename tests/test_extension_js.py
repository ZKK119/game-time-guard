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


STUDY_HOST_JS = r"""
const fs = require('fs'), vm = require('vm');
const ctx = { self: {}, URLSearchParams, URL };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(process.argv[1], 'utf8'), ctx);
const f = ctx.self.studyGuardIsStudyHost;
const d = ['basic.smartedu.cn', 'smartedu.cn'];
console.log(JSON.stringify({
  exact:  f('basic.smartedu.cn', d),
  sub:    f('www.basic.smartedu.cn', d),
  parent: f('smartedu.cn', d),
  evil:   f('basic.smartedu.cn.evil.com', d),
  other:  f('4399.com', d),
  empty:  f('', d)
}));
"""


def test_study_host_matching_rejects_lookalikes():
    if not NODE:
        pytest.skip("node 不可用")
    out = subprocess.run([NODE, "-e", STUDY_HOST_JS,
                          str(ROOT / "extension" / "policy.js")],
                         capture_output=True, text=True, encoding="utf-8",
                         errors="replace", check=True).stdout
    r = json.loads(out)
    assert r["exact"] and r["sub"] and r["parent"]
    assert r["evil"] is False      # 域名后缀伪装不能算
    assert r["other"] is False
    assert r["empty"] is False
