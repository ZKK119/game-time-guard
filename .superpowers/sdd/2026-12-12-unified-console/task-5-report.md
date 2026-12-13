# Task 5 报告：按目标进程存活产生桌面时间区间

## 实现

- `TimerMode=running` 以匹配进程快照为计时依据；前台状态、窗口可见性和 `IdleSeconds` 不再暂停 running 计时。`foreground` 仍要求前台目标；`visible` 只接受有未最小化窗口的目标。
- 每个目标进程按 PID 与 `Process.StartTime` 的 UTC ticks 构造生命周期 `SessionId`。单次 tick 的区间起点取 `max(previousTick, processStartTime)`，避免进程在两个 poll 之间启动时把启动前时间记给它。
- 超过 `IdleSeconds` 的 tick gap 仍整体丢弃，不补记；短于限制的区间在 UTC 下持久化。进程退出后后续扫描不再生成区间。
- 多目标在同一 tick 由 `AddEventsAndSave` 克隆一次、追加多个事件并原子保存一次。不同进程分别保留 Source/Target/SessionId 归因，`DailySummary` 仍由 `IntervalLedger` 对区间取并集，不按进程数增加总额度。持久化失败不替换当前内存 Usage；调用点仅在保存成功后更新 `_usage`。
- 起始时间不可读时记录诊断并跳过该进程本 tick。没有采用 PID-only 的前台 fallback：无法获得生命周期 identity 时继续记账会破坏“PID 复用不得合并生命周期”的约束，这是有意的安全边界。
- 扫描每 tick 枚举一次系统进程（O(系统进程数)）；只对名称/目录匹配项查询 StartTime 和窗口状态。目录目标复用现有 5 秒缓存的 WMI 路径表，避免每秒对所有进程读取 `MainModule`。窗口状态只影响 visible 档。

## RED / GREEN 证据

- RED：先加入针对计时口径、identity、区间边界、后台进程和批量账本的断言，再开始生产实现；实现前编译因 `ProcessAccounting` / `UsageIntervalEvent` / `AddEventsAndSave` 尚未定义而失败。这是编译级 RED 证据。没有保存一份旧生产实现下的完整行为测试日志，因此不声称已有完整行为 RED 结果。
- GREEN：隔离编译输出为 `C:\tmp\sg-task5\SoftwareGuard.exe`；桌面 SelfTest 进程退出码 `0`，日志为 **66 passed, 0 failed**。
- SelfTest 真实子进程集成：启动隔离 exe 的 `--timer-fixture-child`，CreateNoWindow 后作为后台、无可见窗口目标；扫描识别目标，`foreground=false` 时 running 规则仍选择该目标，按真实 `StartTime` 生成 interval 并写入唯一临时 usage 文件，重载后账本 `UsedMs > 0`；结束子进程后再次真实扫描确认该 PID 已不存在。日志对应两项 PASS。
- RED/GREEN 边界测试覆盖：poll 间启动截断、超长 tick gap 不补记、running 不依赖 idle/可见窗口、visible/foreground 判定、PID 相同而 StartTime 不同生成不同 session identity、多进程重叠并集、批量提交失败不更新文件或内存。

## 验证结果

- Desktop C# Framework 编译（csc，输出到 ASCII 隔离目录）：通过。
- `C:\tmp\sg-task5\SoftwareGuard.exe --selftest`：**66 passed, 0 failed**。
- `node tests/bridge-contract.test.js`：PASS（真实 BridgeServer HTTP contract）。
- `node tests/background.test.js`：**27/27 passed**。
- `git diff --check`：通过。
- 所有自检 Usage 文件和真实子进程测试账本均位于 `%TEMP%` 唯一临时目录，并在结束时清理；没有从隔离 exe 访问真实桌面 usage/auth 文件。

## 已知边界

- 进程快照是轮询采样：进程在两次采样间启动时只从可读取的 `StartTime` 开始计；进程在上一采样后、当前采样前退出，轮询机制无法精确还原退出时刻，最多只记到采样边界。超过配置 gap 则整段不记。
- 若系统拒绝读取匹配进程的 StartTime，则为了避免 PID reuse 错归因，本次不记该进程并输出诊断；当前实现未对这种异常情形做前台 fallback。
- 目录目标的路径表沿用既有缓存机制，缓存更新周期为 5 秒。系统进程枚举仍每个桌面 tick 执行一次；在极端大量进程环境下存在枚举成本，但未引入更长缓存以避免进程启动/退出响应额外变慢。
- SelfTest 的前台/visible/running 判定是纯函数实断言；后台真实进程集成专门验证 running 模式，不通过 GUI 自动化验证真实前台焦点切换或最小化窗口行为。

## 交付

本报告与 `desktop/Guard.cs` 一同提交。