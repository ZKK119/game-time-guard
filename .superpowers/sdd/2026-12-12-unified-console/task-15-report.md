# Task 15 报告：跨端验收与本地候选包

## 变更

- 新增 `tests/e2e-acceptance.test.js`：真实编译 `desktop/Guard.cs` 并在**隔离 ASCII 临时目录**里跑完整跨端验收。
- `tests/test_gametime_js.py`：修正断言——原来要求每个 Node 套件输出中必须含 `passed`，而 `bridge-contract.test.js` / `e2e-policy.test.js` 成功时只打印一行 `PASS ...`。现接受两种成功输出格式。修好后 pytest 从「只跑 1 个 wrapper 且误报」变成**真正覆盖全部 16 个 Node 套件**。
- `extension/manifest.json` 与 `desktop/Guard.cs` 版本统一升到 **1.9.0**。
- `tools/package.py`：安装说明补齐「概要分组」「与桌面端配对后桌面为唯一权威」「计时口径」「离线补交」。
- 生成候选包（`dist/` 已 gitignore，不入库）。

## 跨端验收覆盖（全部真实，非桩）

| # | 验收项 | 结果 |
|---|---|---|
| 1 | 桌面端从干净源码独立编译出 exe | PASS（264,704 B） |
| 2 | 桌面 `--selftest` 全绿（含迁移/计时/锁定/桥接打点） | **121 passed, 0 failed** |
| 3 | 真实 bridge 的 V2 策略满足扩展校验器 | PASS |
| 4 | 错配对码不能读策略 | 401 PASS |
| 5 | 同一区间重复上报幂等，不重复计时 | PASS |
| 6 | 重叠但不同事件只按并集计一份（重叠 15 秒只增 15 秒） | PASS |
| 7 | 同一 eventId 不同 payload → 409 | PASS |
| 8 | 配对码不能写策略/解锁（三条写路径全失败且状态不变） | PASS |
| 9 | 非零时区偏移的区间被拒（UTC 契约） | 400 PASS |
| 10 | 被 git 跟踪的文件里没有运行时凭据 | PASS |

## 全套测试结果

- Node 套件（16 个文件，含 e2e-acceptance）：**233 passed, 0 failed**
- `bridge-contract.test.js`：PASS
- `e2e-policy.test.js`：PASS
- `python -m pytest -q`：**1 passed**（该 wrapper 现在遍历全部 `tests/*.test.js`）
- `git diff --check`：通过

## 候选包

| 产物 | 大小 | SHA256 |
|---|---|---|
| `dist/game-time-1.9.0.zip`（浏览器扩展） | 93,926 B | `b827045544365d539f7d7305e2132788e06c996d728077d4d9cba5f49805cc8f` |
| `C:\tmp\sg-candidate\SoftwareGuard.exe`（桌面端） | 264,704 B | `38f0501e493d42fb705a0c5011a3bc1b37df2b6f048bfbeb014ee57b13dad176` |

包内容校验：36 个条目，含 `manifest.json` 与全部新模块（`policy-cache` / `offline-queue` / `session-tracker` / `migrate` / `dashboard-model`），**不含** `guard.auth` / `config.json` / `usage.json` / 任何 `.log`。

## 自查发现并修复的问题

1. **我的验收脚本 token 写错**：fixture `BridgeContractHost.cs` 固定用 `TESTTOKEN`，我写了 `ACCEPTTOKEN`，导致 3 条断言 401。已对齐（不是放宽断言）。
2. **凭据扫描用扫磁盘而不是看 git 跟踪清单**：`desktop/selftest.log` 存在于磁盘（已 gitignore，不会入包），却被误判为「仓库有凭据文件」。已改为用 `git ls-files` 判定，语义也更准确——真正决定"会不会被发布"的是 git 跟踪状态。
3. **pytest wrapper 之前形同虚设**：只断言输出含 `passed`，新套件格式不同就会误报失败。已修正为接受两种成功格式。

## 尚未做（需用户另行确认）

- **未** `git push`、**未**创建 GitHub Release、**未**合并到 `master`。
- 未在真实高 DPI 显示器、真实浏览器配置文件、真实家长账号下做人工点击验收。
- 独占全屏（DirectX）下角标可见性仍无法保证，仍依赖声音提醒。

## 已知边界

- 跨端验收使用测试夹具（固定 `revision=17`、`emergencyLocked=true`），因此「时段放行成功」分支在该夹具下无法单独走通；时段判定由 `offline-queue.test.js` 与 `e2e-policy.test.js` 覆盖。
- 30 秒窗口内的重叠断言依赖 fixture 的 UTC 基准时间，不依赖当前时钟。
