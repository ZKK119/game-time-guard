# Task 14 报告：配置迁移、升级提示与文档

## 变更

### 桌面 `desktop/Guard.cs`

- **`Config.Normalize()` 迁移**：`if (TimerMode != "running") TimerMode = "running";`
  旧版 `foreground` / `visible` 以及任何未知值，一律升级为用户已确认的「运行即计时」。
- **新增迁移自检 6 条**（在 `SelfTest` 内，用真实 `JavaScriptSerializer` 反序列化旧 JSON）：
  1. 旧 `foreground` / `visible` → `running`，且已有 `DailyMinutes` 不丢；
  2. 未知口径也落到 `running`；
  3. 旧「暂停 1 小时」（`TemporaryAllowUntilUtc`）仍是 `TemporarilyAllowed`，**不是**紧急锁定；
  4. 旧 `paused` / `emergencyPaused` 不会被误当成 `EmergencyLocked`；
  5. 过期的临时放行被清除，不复活成永久放行；
  6. 缺新字段的稀疏旧配置可安全迁移。

### 扩展 `extension/lib/migrate.js`（`SG.MIGRATE`）

- `migrateStorage(raw, now)`：
  - **规则原样保留**（名单、关键词、阈值、角标位置等一个不丢）；
  - **用量与历史记录原样保留**（`usedMs` / `bonusMs` / `sg.records`，不重置当天进度）；
  - 旧 `paused` 降级为 `pausedMigrationNote` 文案，**不承担锁定职责**；
  - 旧 `emergencyPaused` 保留但标记 `emergencyScope: "browser-only"`；
  - 配对信息保留并标记 `authority: "read-only"`；
  - 写入 `sg.schemaVersion = 2`；
  - **剥离 `sg.auth` / `sg.admin` / `token` 等认证字段**；
  - 空/损坏输入返回可用默认值，不抛异常；**幂等**。
- `authorityInfo(bridge)`：已配对 → `desktop`；未配对 → `local`。
- `background.js` 的 `boot()` 先跑 `migrateIfNeeded()`（版本号已达则跳过）。

### 文档

- `README.md`：重写「两个部件」通信说明（桌面唯一权威、配对码只读、离线兜底与补交）；新增「计时口径（统一）」「两个不同的动作」表格；新增「从 1.8.x 升级」迁移对照表。
- `desktop/使用说明.txt`：新增「统一计时口径」「临时放行 vs 紧急锁定」「从旧版本升级」三节。

## TDD 与验证

- **RED（真实）**：先写 `tests/migrate.test.js`，`migrate.js` 不存在 → `0/9 passed`。
- **GREEN**：实现后 **9/9**；桌面迁移自检使 SelfTest 从 115 → **121 passed**。
- 桌面迁移自检同时验证了「旧暂停 ≠ 紧急锁定」这条关键语义。
- 全套 16 个 Node 文件 **223 passed, 0 failed**；`bridge-contract` PASS；`e2e-policy` PASS。
- `git diff --check` 通过。

## 自查发现并修复的两个不稳定断言（我自己的问题）

1. **桥接四路径打点**用 `LastSuccessUtcTicks` 比较大小。同一毫秒内的连续请求 `Ticks` 相同，`afterStatus > afterPolicy` 偶发失败（实际观察到 1 次）。已改为新增单调计数器 `SuccessCount`，断言 `+1/+2/+3/+4`。变异删掉 `/sg/status` 的打点后能稳定复现失败（`120/1`）。
2. **popup 测试**用 `new Date().toISOString().slice(0,10)` 取日期键（UTC），而 popup 用本地日期。跨本地午夜时差一天，导致「正在计时」断言间歇失败。已改为本地日期键，与生产逻辑一致。

两处都是**测试写错**，不是放宽断言；修复后各连续跑 3–6 次稳定通过。

## 已知边界

- 桌面迁移只处理 `config.json` 的字段语义；带公式的旧 `usage.json` 迁移由 Task 3 的 `UsagePersistence` 负责（`LegacyAdjustments` + `MigrationCutoverUtc`），本任务不重复实现。
- 扩展 `emergencyPaused` 采取「保留 + 标注作用域」策略而非直接清除，避免升级瞬间放松孩子端；这是偏保守的选择。
- 真实旧版本数据文件的端到端升级演练放在 Task 15。
