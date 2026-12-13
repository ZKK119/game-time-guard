# Task 5 报告：按目标进程存活产生桌面时间区间

## 实现

- `TimerMode=running` 以匹配进程快照为计时依据；前台状态、窗口可见性和 `IdleSeconds` 不再暂停 running 计时。`foreground` 仍要求前台目标；`visible` 只接受有未最小化窗口的目标。
- 每个目标进程按 PID 与 `Process.StartTime` 的 UTC ticks 构造生命周期 `SessionId`。单次 tick 的区间起点取 `max(previousTick, processStartTime)`，避免进程在两个 poll 之间启动时把启动前时间记给它。
- 超过 `IdleSeconds` 的 tick gap 仍整体丢弃，不补记；短于限制的区间在 UTC 下持久化。进程退出后后续扫描不再生成区间。
- 多目标在同一 tick 由 `AddEventsAndSave` 克隆一次、追加多个事件并原子保存一次。`DailySummary`/`UsedMs`/`History` 按日期对全部 interval 取 union；`ByTarget` 按 `(Source, Target, LocalDate)` 取 union 后跨日期累加。同一 source/target 的重叠只计一次；不同 target 同时运行时可分别显示各自墙钟时长，但不能把各目标 attribution 相加作为总额度。旧 `ByTarget` 迁移到 `LegacyByTarget` 保留为 legacy attribution，并从旧 source 汇总中扣除已有 session 明细，避免双加。
- 持久化失败不替换当前内存 Usage；调用点仅在保存成功后更新 `_usage`。
- 起始时间不可读时记录诊断并跳过该进程本 tick。没有采用 PID-only 的前台 fallback：无法获得生命周期 identity 时继续记账会破坏“PID 复用不得合并生命周期”的约束，这是有意的安全边界。
- 扫描每 tick 枚举一次系统进程（O(系统进程数)）；只对名称/目录匹配项查询 StartTime 和窗口状态。目录目标复用现有 5 秒缓存的 WMI 路径表，避免每秒对所有进程读取 `MainModule`。窗口状态只影响 visible 档。

## 原 Task 5 RED / GREEN 证据

- RED：先加入计时口径、identity、区间边界、后台进程和批量账本断言，再开始生产实现；实现前编译因 `ProcessAccounting` / `UsageIntervalEvent` / `AddEventsAndSave` 尚未定义而失败。这是编译级 RED 证据。没有保存旧生产实现下完整行为测试日志，因此不声称已有完整行为 RED 结果。
- GREEN：隔离 csc 编译输出到 `C:\tmp\sg-task5\SoftwareGuard.exe`；Desktop SelfTest 进程退出码 `0`，日志为 **66 passed, 0 failed**。
- SelfTest 真实子进程集成：启动隔离 exe 的 `--timer-fixture-child`，CreateNoWindow 后作为后台、无可见窗口目标；扫描识别目标，`foreground=false` 时 running 规则仍选择该目标，按真实 `StartTime` 生成 interval 并写入唯一临时 usage 文件，重载后账本 `UsedMs > 0`；结束子进程后再次真实扫描确认该 PID 已不存在。

## Independent reviewer 修复

### RED / GREEN

- RED：先加入同名进程 PID 选择、source/target attribution union、legacy attribution、不可信 identity/窗口读取诊断等自检断言，再改生产代码。实现前编译报告 `SelectForegroundTarget`、`TryCreateTargetSnapshot`、`AttributionKey` 尚未定义；另外首次运行暴露自检 JSON 字符串转义错误，修正后才进入 GREEN。没有声称旧生产实现上曾运行出这些行为测试失败。
- GREEN：隔离 csc 编译退出码 `0`；隔离 `--selftest` 退出码 `0`，日志 **72 passed, 0 failed**。新增 PASS 包括：不同 PID 同名目标只选 foreground PID 并保留该 PID 的 Source/SessionId；没有前台 PID 匹配时不回退同名进程；身份读取错误记录 PID/名称诊断且不返回 snapshot；窗口查询错误记录诊断且按不可见处理；同 source/target 重叠并集、不同 target 分别归因但总用量只计一次、旧 ByTarget session residual migration。
- `node tests/bridge-contract.test.js`：PASS（真实 BridgeServer HTTP endpoints）。
- `node tests/background.test.js`：**27/27 passed**。
- `git diff --check`：通过。

### 修复要点与剩余边界

- `FgInfo` 从实际 foreground HWND 调用 `GetWindowThreadProcessId` 保存 PID；foreground events 只通过 snapshot PID 精确匹配。不会再按 exe 同名 `Take(1)`，也不会同名 fallback。
- 扫描器仅针对匹配目标向诊断回调报告 identity/窗口异常，携带 PID/name；进程在采样中退出时走 Trace 诊断而非重复刷业务日志。StartTime 读取失败不产生 snapshot；窗口扫描失败虽不影响已验证的进程存活状态，但 visible 状态按不可见处理并记录诊断。
- 旧 V2 `ByTarget` 先减去已有 session 按来源的明细时长，剩余金额留在 `LegacyByTarget`；新明细则按 source/target/date 区间 union 重建。老格式没有 session 明细时，原 ByTarget 全额保留为 legacy attribution。
- 所有自检账本继续使用唯一 `%TEMP%` 路径；编译输出在 `C:\tmp\sg-task5\`，未触碰用户 usage/auth 文件。
- 若系统拒绝读取匹配进程的 StartTime，为避免 PID reuse 错归因，该进程当次不记并输出诊断；未实现这种异常情形下的前台 fallback。
- 进程快照是轮询采样：进程在上一采样后、当前采样前退出，无法精确还原退出时刻，最多记到采样边界；超过配置 gap 则整段不记。
- SelfTest 的 foreground/visible/running 判定与同名 PID 选择通过纯函数实断言；真实后台进程 integration 验证 running 模式，不通过 GUI 自动化验证真实焦点切换或窗口最小化。

## 验证结果

- Desktop C# Framework csc 编译：通过，产物在 ASCII 隔离目录。
- 隔离 `SoftwareGuard.exe --selftest`：**72 passed, 0 failed**。
- `node tests/bridge-contract.test.js`：PASS。
- `node tests/background.test.js`：**27/27 passed**。
- `git diff --check`：通过。

## 交付

本报告记录 Task 5 实现及 independent reviewer 修复验证；报告文件被 SDD 目录 ignore 规则排除，需显式加入版本控制。
