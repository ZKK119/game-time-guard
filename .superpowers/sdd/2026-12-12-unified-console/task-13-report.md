# Task 13 报告：家长设置分组与共享只读说明

## 变更

### 新增 `extension/pages/dashboard-model.js`（`SG.DASHBOARD_MODEL`，纯函数）

- `GROUPS`：五个分组 `overview / identify / display / records / security`，标签为「概要 / 网页识别 / 网页显示 / 记录与诊断 / 安全」。
- `DESKTOP_FIELDS`（桌面权威：额度、时段、例外日、计时口径、紧急锁定、临时放行）与 `WEB_FIELDS`（网页识别/显示专属）。
- `sourceInfo({state})`：`connected` / `offline` / `unpaired` 三态文案**互不相同**，且都不冒充「已同步」。
- `fieldPermissions({state})`：
  - 在线 → 桌面字段 `readonly`，网页字段 `editable`；
  - 离线/未配对 → 全部 `local-scope`（明确仅本浏览器）。
- `localEmergencyAttempt({state})`：在线时**禁止**本地锁定并提示去桌面端；离线时允许但标注「仅本浏览器生效」。
- `overviewInfo()`：桌面 revision、同步时长、离线队列条数、策略来源。
- `quotaTerms({mode})`：`本周/今日`、`每周额度/每日额度`、重置措辞统一。
- `diagnose(error)`：`bad-token` / `unsupported-version` / `unavailable` 各给**可执行**建议，而非只抛错误码。

### `extension/pages/dashboard.html`

- 导航从 7 个平铺标签重组为 **5 个分组 + 退出**。
- 新增 `#view-overview`：策略来源、桌面 revision、同步状态、离线队列、额度口径、已用/额度/剩余、重置、当前状态、诊断区。
- 原有的「每周开放时段 / 额度与识别」收进概览页的 `<details>`，标签文案不变（`days` / `f-daily` / `f-threshold` / `save-rules` / `reset-rules` 全部保留）。
- 「今日与紧急」合并进概览；紧急按钮文案改为「立即锁定所有游戏」，并新增 `#lock-scope` 说明作用域。
- `view-lists` → `view-identify`（名单/关键词/白名单原样保留）；`view-texts` → `view-display`。
- 新增脚本引用 `shared-client.js` / `policy-cache.js` / `dashboard-model.js`。

### `extension/pages/dashboard.js`

- 抽出 `switchView(name)`，修正原先 `view-today` 已被合并却仍被引用的隐患。
- 新增 `refreshSharedHeader()`：读取 `sg.policyCache` / `sg.outbox` / `sg.desktopLastOkAt` 渲染概览；与 popup 使用**同一套**在线判定（90 秒新鲜度），不再各自猜。
- 作用域说明按 `fieldPermissions` 结果动态切换（在线只读 / 离线仅本浏览器）。
- 保留 `恢复码`、`导出`、`CSV`、`口令` 全部既有能力。

## TDD 与验证

- **RED（真实）**：先写 `tests/dashboard.test.js`，在改造前运行 —— 14/16 失败（缺分组、缺 `view-overview`、缺 `dashboard-model.js`）。失败原因是结构与实现缺失。
- **GREEN**：模型层实现后 11/16；HTML/JS 重构后 **16/16**。
- 测试同时覆盖**结构**（解析真实 HTML 的 nav 与 view）与**行为**（执行真实 `dashboard-model.js`），不是只数元素个数。
- **变异验证**：
  - 把在线桌面字段改成 `editable` → 3 条失败；
  - 删掉「在线禁止本地紧急锁定」分支 → 1 条失败。
  共 `12/16`，已还原。
- 全套 15 个 Node 文件 **214 passed, 0 failed**。
- `bridge-contract` PASS、`e2e-policy` PASS、`git diff --check` 通过。

## 已知边界（如实说明）

- 本次是**分组与权限口径**的重构，`dashboard.js` 的既有表单读取/保存逻辑保持原样调用，未逐页重写；`view-today` / `view-shared` 作为 `data-legacy` 隐藏节点保留，避免打断既有 `reload()` 依赖，后续可安全删除。
- 概览里的「在线/离线」仍依赖后台 90 秒新鲜度窗口，不是长连接。
- 没有在真实浏览器里做视觉回归（260px popup 之外的 dashboard 布局）；`div.kv` 等新样式沿用现有 CSS 变量，若视觉需要微调留待 Task 15 手工验收。
