# Task 11 报告：浏览器按桌面权威策略拦截与计时

## 变更

本任务主要是**验证 + 收口**，代码改动集中在 Task 10 已落地的 `applyDesktopPolicy`，本任务新增端到端契约测试并把口径钉死。

- `extension/background.js`
  - `applyDesktopPolicy(decision, effective, now)` 在每次判定后覆盖本地结论，优先级：**紧急锁定 > 临时放行 > 时段窗口 > 额度**。
  - 回填 `policySource` / `policyNote` / `offlineOnly` / `desktopRevision`，离线时 `offlineOnly=true`。
  - 判定原因直接进拦截页 URL 的 `reason`（`emergency-lock` / `outside-window` / `quota-exhausted` / `temporary-allow`），家长能看到真实原因。
  - 桌面策略不可用时**不修改**本地判定，只标注"仅本浏览器"；绝不用缓存反写桌面规则。
- 新增 `tests/e2e-policy.test.js`：真实编译 `desktop/Guard.cs` + `tests/BridgeContractHost.cs` 起 HTTP bridge，再用真实 `extension/background.js` 在 `vm` 里跑，通过 `fetch` 直连该 bridge。

## 端到端验证覆盖（全部真实 HTTP，不是桩）

1. **桌面紧急锁定 → 扩展拦**：桌面 `emergencyLocked=true` 时打开 4399，拦截页 URL 必须含 `emergency-lock`，且**不上传用量**（`usedMs` 不变）。
2. **非游戏页面不上传**：只开 Python 文档页并推进 60 秒，桌面账本 `usedMs` 必须完全不变。
3. **配对码不能写策略**：拿正确 token 对 `/sg/v2/policy`、`/sg/v2/config`、`/sg/v2/rules`、`/sg/v2/unlock` 依次 POST 想关掉锁定/改额度，**全部必须 ≥400**；之后 `emergencyLocked`、`quotaMinutes`、`revision` 三项都必须与之前完全一致。
4. **错 token 不能读策略**：`/sg/v2/policy` 必须 401。
5. **在线缓存快照**：连上后 `sg.policyCache` 有快照，`revision` 与桌面一致，且 JSON **不含配对码**。
6. **离线兜底 + 队列**：桌面不可达时用缓存快照判定；推进两轮 tick 后用量必须落进 `sg.outbox` 或本地账本，区间 `end > start`，队列不含配对码。

## TDD 与验证

- 端到端测试先跑通前 5 组，第 6 组初版失败（`outbox=undefined used=0`）。原因是**测试写错**：第一轮 tick 只是开会话、`delta=0`，没有推进时间所以没有区间。修正测试（推进两轮）后通过，不是放宽断言。
- **变异验证**：注释掉 `applyDesktopPolicy(...)` 后，第 1 组立即失败，实测拦截原因变成 `quota-exhausted` 而非桌面的 `emergency-lock`，证明该断言真的能发现"扩展没用桌面策略"。已还原。
- 全套 13 个 Node 文件：**185 passed, 0 failed**。
- `node tests/bridge-contract.test.js`：PASS。
- `node tests/e2e-policy.test.js`：PASS。
- `git diff --check`：通过。

## 已知边界

- 端到端主机（`BridgeContractHost.cs`）是测试夹具，固定 `revision=17`、`emergencyLocked=true`、`sat 09:00–10:00`、`overrides["2026-12-12"]=null`，因此"时段放行"分支在本夹具下无法单独验证；时段判定本身由 `offline-queue.test.js` 的纯函数断言覆盖。
- 时段判定用浏览器**本地时区**的星期/分钟数，与桌面 `DayRule` 同口径；`overrides` 目前用 UTC 日期键，跨时区的例外日可能差一天，留待 Task 15 跨端验收确认。
- 本任务没有新增任何桌面写策略接口；配对码权限仍严格限于「读策略 + 上报用量」。
