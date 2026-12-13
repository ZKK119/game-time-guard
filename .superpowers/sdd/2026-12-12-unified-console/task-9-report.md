# Task 9 报告：扩展跟踪全部游戏标签并为重叠时长去重

## 变更

- 新增 `extension/lib/session-tracker.js`（`SG.SESSIONS`）：按 `tabId` 维护独立会话，记录 `sessionId / tabId / target / source / startUtcMs / lastSeenUtcMs`。
  - `touch`：标签此刻是游戏则延续会话；同一标签换到另一个游戏时在 `now` 处切段（不重复计时）。
  - `remove` / `leave`：标签关闭或导航到非游戏页时结束该标签会话。
  - `closeAll`：桌面端关掉插件时收掉全部活动会话。
  - `sweep`：按 `liveTabIds` 清理 Worker 重启后残留的幽灵会话；超过 `maxGapMs`（默认 120 秒）视为休眠/关机断档，结束在**最后一次确认活着的时刻**，断档期间一秒不补，并写 `anomalies`。
  - `serialize` / `deserialize`：会话可持久化并在浏览器重启后恢复。
  - `unionMs` / `unionByTarget`：UTC 半开区间并集（与桌面端 `IntervalLedger` 同口径）；按 target 归因只作明细，不相加冒充总量。
- `extension/background.js`：
  - 新增 `gameTabsNow()`：改为查询**全部**标签，而非过去的单个 `activeTab()`；非当前活动的标签不做特征采样（省 CPU），但在名单/关键词命中时直接判定。
  - `tickOnce` 改为多标签流程：逐标签 `touch` → 非游戏标签 `leave` → `sweep` 清幽灵/断档 → 关闭的区间写入当日归档。
  - 计时口径改为**存在即计时**：`SG.TIMER.accrue` 的 `focused`/`idle` 恒为 `true`，只有"没有任何游戏标签"才停表。多标签并存时按单份墙钟累加，天然不会倍增。
  - 当前前台不是游戏、但别的标签在玩时：只结算并更新角标，**不跳转拦截**，避免打断正常浏览。
  - 无游戏标签的普通浏览不再每个 tick 落盘（恢复"几乎零 IO"）。
  - 新增 `sg.workSessions` 持久化与 `loadTracker()` 恢复。
- `manifest.json` **未改**：`tabs` 权限原本已声明，无需新增。

## TDD 与验证

- **RED（真实）**：先写 `tests/multitab.test.js`，此时 `session-tracker.js` 不存在，11 条断言全部失败（`0/11 passed`），失败原因是缺少实现而非环境错误。
- **GREEN**：实现后 `tests/multitab.test.js` **11/11 passed**。
- **background 集成**：新增 2 条真实桩环境断言（不是纯函数）：
  - 两个游戏标签同时开着时两个 tabId 都被跟踪；
  - 关掉其中一个后只剩另一个仍在跟踪。
  这两条在"退回单标签扫描"的变异下会失败（`28/29`），已还原。
- 全套 Node 套件（12 个文件）：**159 passed, 0 failed**。
- `git diff --check`：通过。

## 已知边界

- 会话追踪的**总账**仍走原来的单份墙钟累加；`unionMs` 目前用于自检与后续 Task 10/11 的区间上报，尚未替换当日账本口径（避免与既有 `TIMER` 语义冲突）。
- 非活动标签不做特征采样，因此"名单/关键词没命中、只靠 canvas/FPS 才认得出"的站点，在后台标签状态不会被识别为游戏；活动状态下会正常识别。这是有意的 CPU 取舍，Task 11 再按需调整。
- 断档判定依赖 tick 间隔；浏览器被完全挂起时，恢复后第一个 tick 按 `lastSeenUtcMs` 截断。
