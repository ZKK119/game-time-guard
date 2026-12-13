# Task 5 报告：按目标进程存活产生桌面时间区间

## 实现

- `TimerMode=running` 以匹配进程快照为计时依据；不要求进程前台、窗口可见或最近有键鼠输入。`foreground` 仍要求实际前台 HWND 对应 PID；`visible` 要求至少一个目标窗口可见且未最小化。
- 每个进程生命周期使用 PID + `Process.StartTime` UTC ticks 构造稳定 SessionId；同名多进程只将 foreground 模式计时归属到 HWND 的确切 PID，不按 exe 名随意选一个。
- 区间起点取 `max(previousTick, processStartTime)`，不把进程启动前时间记入；超过 IdleSeconds 的长 tick gap 作为休眠/断档丢弃，不补记。进程退出后下一轮扫描不生成新事件。
- 同一 tick 的多个目标用 `AddEventsAndSave` 一次持久化；总额度的 DailySummary/UsedMs/History 取全部区间并集，不随进程数倍增。ByTarget 归因定义为按 `(Source, Target, LocalDate)` 区间并集：同目标重叠只算一次；不同目标重叠可分别显示各自墙钟归因，但不能把 attribution 总和当成总额度。
- 旧 ByTarget 明细迁移为 LegacyByTarget；从有 session 明细的旧来源金额中扣除对应 session 残量，避免新归因双算。保存失败不替换内存 Usage。
- 进程枚举每 tick 一次；仅匹配名称/路径的进程读取 StartTime 和窗口。文件夹路径沿用 5 秒 WMI 缓存。

## TDD 与修复历史

### 初次实现

先加入计时口径、PID/StartTime identity、进程启动截断、长 gap、多目标 union 和隔离子进程测试；实现前编译因 `ProcessAccounting` / `UsageIntervalEvent` / `AddEventsAndSave` 未定义失败（编译级 RED）。没有保存旧实现下所有行为测试的完整失败日志，因此不声称该轮有完整行为 RED。

实现后隔离编译成功，初始 SelfTest 66/66，真实后台子进程集成通过：子进程没有可见窗口、不是前台，running 模式仍将其区间写入隔离 Usage；子进程退出后扫描移除 PID。

### 第一次独立审查及修复

审查指出 foreground 同名进程可能错归属、ByTarget 口径不清、匹配进程异常每秒诊断。修复提交 `7993fdd`：foreground 改按 HWND PID 精确选择；同名进程无 PID 命中不 fallback；ByTarget 口径改为每 source/target/local-day 的区间并集；身份与窗口错误提供 PID/name 诊断。

### 第二次独立审查及诊断限频修复

审查发现持续扫描异常仍可能日志洪水。修复提交 `8f241dd`：

- `DiagnosticRateLimiter` 以 PID、进程名、失败类别及可读 StartTime 生命周期组成 key；每个 key 60 秒最多产生一条用户日志。
- 限频状态 10 分钟清理，硬上限 1024 条，达到上限淘汰最旧 key；状态读写使用锁保护。
- 扫描状态查询区分 `Running`、`Exited`、`Unknown`；只有 Running 进入用户可见限频日志。Exited/Unknown 仅 Trace，不触发用户可见回调；SelfTest 覆盖 `HasExited` 查询抛错的 Unknown 分支。
- SelfTest 覆盖同 key t0/t+10/t+61、不同 key、过期清理、1024 上限、退出和未知退出状态。

对于 StartTime 本身无法读取的进程，操作系统未提供可用的生命周期标识；此时限频 best-effort 使用 PID/name/failure key，PID 恰好被复用时新进程可能与旧 key 共享最多 60 秒节流窗口。该限制不影响计时归属：身份不可读仍不生成可计时 snapshot；紧急锁定路径对未知 StartTime 保守处理。

## 最终验证

最后一次隔离编译 SelfTest：**89 passed, 0 failed**。隔离 csc 输出目录为 `C:\tmp\sg-task3-audit`；没有覆盖仓库中的 `SoftwareGuard.exe`。

- `node tests/bridge-contract.test.js`：PASS（真实 BridgeServer contract）。
- `node tests/background.test.js`：27/27 passed。
- `git diff --check`：通过。

独立定向复审（`review-8f241dd..7293023.diff`）：未知/退出状态仅 Trace、Running 经过 rate limiter、SelfTest 转换和回调边界均 ADDRESSED；无新增 Important/Critical，结果 PASS。
- 子进程集成、PID精确前台选择、多个目标重叠归因、保存失败事务、自检诊断限频均在 SelfTest 中断言。

## 已知边界

- 桌面进程状态按 poll 采样；进程在采样间退出时最多记到最后一次可观测的采样边界。超长 gap 整段丢弃。
- StartTime 不可读时为避免 PID reuse 错归因，普通计时不记该进程；紧急锁定时将其视作身份未知的新目标并立即处理。
- 桌面真实 GUI 的前台/最小化动作没有自动化端到端测试；foreground 精确 PID、visible 状态与窗口扫描错误通过纯函数/SelfTest覆盖，后台 running 通过真实隔离子进程集成验证。

## 交付

- Task5 实现：`9e6f5b6 fix(计时): 进程存活口径不受前台和空闲影响`
- 前台/归因审查修复：`7993fdd fix(计时): 按前台进程ID归属并明确多目标统计`
- 扫描诊断限频复审修复：`8f241dd fix(计时): 限频匹配进程诊断避免日志洪水`
