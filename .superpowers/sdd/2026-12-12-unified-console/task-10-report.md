# Task 10 报告：扩展策略缓存与离线用量队列

## 变更

### 新增 `extension/lib/policy-cache.js`（`SG.POLICY_CACHE`）

- `save(cache, snapshot, now)`：写入桌面快照，带三条保护：
  - `revision` 变小 → `stale-revision`，**拒绝**（不能静默回退到旧的宽松策略）；
  - `revision` 相同但策略内容不同 → `revision-conflict`，拒绝并留痕；
  - `revision` 相同、只有定时字段（`usedMs`/`remainingMs`/`emergencyLocked`/`temporaryAllowUntilUtc`/`extensionEnabled`）变化 → 正常接受，这是轮询更新。
- `effective(cache, liveSnapshot, now)`：三态来源
  - `desktop`：桌面端在线，权威；
  - `desktop-cached`：离线，用最后有效快照，`note` 明确写「仅本浏览器生效」并带上快照时间；
  - `local`：从未连上，仅本地规则，同样标注仅本浏览器。
- `serialize`/`deserialize` 且**剥离 `token`/`bridgeToken`/`password`/`pairingCode` 等字段**，缓存里不留配对码。

### 新增 `extension/lib/offline-queue.js`（`SG.OUTBOX`）

- 持久 outbox：`enqueue` / `pending` / `ack` / `fail` / `dueAt` / `stats` / `serialize` / `deserialize`。
- **幂等**：同 `eventId` 不重复入队；已 `ack` 的 `eventId` 记在 `acked` 里，重启后也不会"复活"。
- **乱序 ack 安全**：按 id 移除，不按位置截断。
- **退避**：`fail` 按 `base * 2^(attempts-1)` 指数增长，封顶 `capMs`（默认 300 秒）；未到期的条目 `pending(now)` 不返回。
- **上限**：默认 500 条，超出丢最旧的并计入 `stats.dropped`。
- **只持久 6 个业务字段**，token/口令一律不落盘；非法 UTC 区间（`end <= start`）直接拒绝入队。

### `extension/background.js`

- 引入 `shared-client.js` / `policy-cache.js` / `offline-queue.js`。
- 每个 tick 拉 `/sg/v2/policy`：校验通过才 `POLICY_CACHE.save`；冲突/回退写入 `sg.policyConflicts` 留痕，且**继续用旧缓存**，不覆盖。
- 新增 `applyDesktopPolicy()`：按「紧急锁定 > 临时放行 > 时段窗口 > 额度」用桌面快照覆盖本地判定，并回填 `policySource` / `policyNote` / `offlineOnly` / `desktopRevision`。
- 在线时 `flushOutbox()` 按 eventId 幂等补交；失败按退避重排。
- 桌面离线且本 tick 有实际用时，把该区间 `enqueue` 进 outbox（不再直接丢弃）。
- `sg.policyCache` / `sg.outbox` 随 tick 持久化，`boot()` 时恢复。

## TDD 与验证

- **RED（真实）**：先写 `tests/offline-queue.test.js`，两个 lib 都不存在，20 条断言全失败（`0/20`），失败原因是缺少实现。
- **GREEN**：实现后 `offline-queue.test.js` **20/20**。
- **background 真实桩集成**新增 4 条（不是纯函数）：
  - 桌面 V2 说「周六时段关闭」→ 即使本地默认放行也拦，URL 含 `outside-window`；
  - 桌面 `emergencyLocked` → 拦且 URL 含 `emergency-lock`；
  - 在线时快照被缓存，且缓存 JSON **不含配对码**；
  - 离线时用量进入 `sg.outbox`，字段完整、`end > start`、不含配对码。
- **变异测试**：注释掉 `applyDesktopPolicy(...)` 与离线 `enqueue(...)` 后，对应 3 条断言失败（`30/33`），已还原。
- 全套 13 个 Node 文件：**185 passed, 0 failed**。
- `git diff --check`：通过。

## 已知边界与自纠

- 测试初版有 2 条我自己写错：把「本地规则」当成在线快照传给 `effective`，以及跨 `vm` realm 用 `deepStrictEqual` 比较数组（原型不同）。已改为正确的在线快照与 `JSON.stringify` 比较，不是放宽断言。
- 时段窗口判定按**本地时区**的星期与分钟数，与桌面端 `DayRule` 的口径一致；`overrides` 暂用 UTC 日期键，跨时区的例外日可能差一天，需在 Task 11 端到端验收时确认。
- 离线队列目前只排 `web` 来源区间；桌面端已有的 `interval` 幂等（eventId + payload fingerprint、不同 payload 409）复用它，未新增写策略接口。
