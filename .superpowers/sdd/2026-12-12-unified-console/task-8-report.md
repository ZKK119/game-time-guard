# Task 8 报告：概览卡片、托盘与统一状态操作

## 变更

- `OverviewSnapshot` 新增只读字段：`PolicySource`（策略来源）、`QuotaText`（当日/本周真实额度与剩余）、`ResetText`（重置时刻）、`ActionText`（临时放行剩余/紧急锁定，均不称“暂停”）、`PendingSyncText` + `PendingSyncCount`。旧 8 参构造保留并转调新构造，既有调用点与自检无需改动。
- 新增纯函数 `UsageSummary`（`DayText`/`WeekText`/`ResetText`）与 `BridgeConnectionText.Describe`，把“今日/本周取数”“重置时刻”“桥接三态”从界面里抽出来，可被自检直接验证。
- 新增 `LayoutCardWidths`：概览卡片宽度跟随滚动区可视宽度（扣除竖向滚动条），避免最小窗口下多出横向滚动条。
- `OverviewForm` 卡片从 5 张增到 9 张：策略来源、规则摘要、时长用量、额度重置、正在计时的程序、浏览器桥接、离线待同步、家长操作状态、运行权限。
- `BridgeServer` 新增内存态 `LastSuccessUtcTicks`：只在 200 成功应答后由 `Interlocked.Exchange` 更新（policy/interval/status/legacy add 四处），不写文件，扩展频繁轮询不产生磁盘 IO。
- `BuildOverviewSnapshot()` 改为填真实值：额度口径、重置时刻、桥接三态（未启用/已启用未启动/尚无浏览器连接/浏览器最近连接 HH:mm:ss）、临时放行剩余分钟与截止时刻、紧急锁定状态。
- 托盘“今日用量”改为“今日/本周用量…”，`ShowUsage()` 同时显示当日账本与 `Quota.WeekUsed` 真实周累计，不再把每日当周；仍沿用原有无口令弹窗行为（不新增口令门槛）。

## 待同步语义（重要）

本版本**尚无离线补交队列**。`PendingSyncCount` 传 `null`，界面显示“离线待同步：队列尚未启用（本版本无离线补交）”，不写成“0 条”。Task 10 接入队列后再传真实条数，显示“离线待同步 N 条”。

## TDD 与验证

- 先写自检并编译：新断言覆盖今日/本周取数不同、重置时刻、桥接四态、快照字段、只读不存 `Config`、待同步 null 与真实条数两种分支、旧 8 参构造兼容、卡片宽度不超可视区、桥接成功才打点。
- 变异测试确认断言有效（不是恒真）：
  - 把周累计改成读当日账本 + 把待同步写成恒定值 → `97 passed, 3 failed`；
  - 移除 `MarkSuccess()` → `112 passed, 1 failed`。
  - 两处变异均已还原。
- 最终隔离编译 `C:\tmp\sg-task8\SoftwareGuard.exe`：`CSC_EXIT=0`，`--selftest` **113 passed, 0 failed**。
- `node tests/bridge-contract.test.js`：PASS（真实 BridgeServer HTTP 端点）。
- `node tests/background.test.js`：27/27。
- `git diff --check`：通过。
- `--dump-layout`：最小外框 940×640 与加大 1280×900 下 Sidebar/Header/Content/Status/ScrollContent 全部 `insideClient=True`，重叠检查“无”。

## 已知边界

- 仅验证 `AutoScaleMode.Dpi` 配置与 100%/150% **等效窗口尺寸**布局，未切换真实系统 DPI，不声称验证高 DPI 显示器行为。
- `ShowUsage()` 保持原无口令行为；如需家长口令门槛应另立任务，本任务未擅自加。
- 桥接“最近连接”是内存态，桌面进程重启后清零，属预期。

## 审查修复（独立复审 NEEDS FIXES → 已修）

独立复审提出 2 项 Important、5 项 Minor。已核实并处理：

1. **用量卡片整句重复（Important，确认成立）**：`RefreshSnapshot` 先拼「已用/剩余」再叠加 `QuotaText`，而两者同源，渲染成「今日已用 10 分钟；剩余 50 分钟；今日已用 10 分钟；剩余 50 分钟（额度 60 分钟）」。改为：有 `QuotaText` 时只显示它，旧拼段仅作空值兜底。新增 `OverviewForm.UsageCardText` 与断言「`已用` 只出现 1 次且等于 `weekText`」，变异回旧写法可复现失败。
2. **桥接打点自检只覆盖 policy 一条路径（Important，确认成立）**：原测试只打 `/sg/v2/policy`，删掉 `/sg/status`、`/sg/add`、`/sg/v2/intervals` 任一处 `MarkSuccess()` 都测不出。改为依次请求四个成功端点并断言 tick 单调递增（`afterStatus > afterPolicy > afterAdd > afterInterval` 链式）。变异删掉 status 打点 → 该断言失败。
3. **`PolicySource` 与桥接关闭态矛盾（Minor，确认成立）**：桥接关闭时扩展不读本策略，原文案仍写「浏览器端只读本策略快照」。改为按 `_cfg.BridgeEnabled` 分流。
4. **「已启用但本机接口未启动」未区分启动失败（Minor，确认成立）**：文案改为「已启用但本机接口未启动（或启动失败，详见日志）」；原因已写日志。
5. **「状态时间戳可能冻结」（Minor，经核实不成立）**：`TickCore` 每秒调用 `_overview.RefreshSnapshot(BuildOverviewSnapshot())`（Guard.cs:2799），`DateTime.Now` 每 tick 重取，不冻结。未改代码。
6. **`LayoutCardWidths` 冗余赋值（Minor，部分成立但不改）**：`stack.Width` 受 Dock 布局回写属冗余，但 Label 宽度在 `AutoScroll` 容器内不会自动跟随，保留递归设置是必要的；删除整个处理器会让卡片在窗口放大后仍停在窄宽度。保留，已知冗余。
7. **自检端口探测窗口（Minor，不改）**：仅本机自检，失败会以 `FAIL` 显示而非静默通过，可接受。

复核：隔离编译 `CSC_EXIT=0`，`--selftest` **115 passed, 0 failed**（新增 2 条断言）；`bridge-contract` PASS；`background` 27/27；`git diff --check` 通过；变异测试两处均能触发对应失败后已还原。
