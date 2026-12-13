

## 复审修复：扫描诊断限频

独立复审指出匹配进程持续无法读取身份/窗口状态时，每个 tick 都可能向用户日志报错，形成日志洪水。

**修复：**新增 `DiagnosticRateLimiter`，按 PID、进程名、失败类别和可读的 StartTime 生命周期组成 key；同一 key 最多每 60 秒写一条用户可见诊断。限频表 10 分钟清理一次过期项，最多 1024 条，满时淘汰最旧项。不同 PID 或新进程生命周期独立报告。进程在扫描期间正常退出的竞态仅进入 Trace，不触发用户可见回调。

**TDD 证据：**先在 SelfTest 增加同 key 60 秒节流、61 秒可重新报告、不同 key 独立报告、退出竞态不调用诊断回调的断言；实现前临时 csc 编译失败，报告缺少 `DiagnosticRateLimiter` 和 `TryReportScanDiagnostic`（RED）。实现后隔离编译成功；SelfTest **85 passed, 0 failed**（GREEN）。

**最终复验：**
- `node tests/bridge-contract.test.js`：PASS。
- `node tests/background.test.js`：27/27 passed。
- 桌面 SelfTest：85/85 passed。
- `git diff --check`：通过。
