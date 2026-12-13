# 审计问题修复报告

## 已修复

1. **在线扩展控件只读真正生效**
   - `DASHBOARD_MODEL.controlAccess()` 统一提供控件权限。
   - `refreshSharedHeader()` 在线时禁用桌面规则编辑器、追加/清空额度、本地紧急锁定按钮。
   - 所有对应写 handler 再检查一次权限（不仅依赖 HTML `disabled`），防止脚本/旧 DOM 触发绕过。
   - 离线和未配对时，网页设置仍可用，桌面规则操作明确标为「仅本浏览器」。
   - 本地锁定文案改为「本浏览器」作用域，不再暗示锁住桌面游戏。

2. **概览重复 ID 和空字段**
   - 移除隐藏旧视图中的重复 ID，改名为 `legacy-*`；当前 HTML 所有 ID 唯一。
   - 概览 `ov-usage / ov-left / ov-status / ov-reset` 现在绑定真实数据：在线用桌面快照，离线显示缓存值/本地值并区分来源。
   - 初次打开面板及重载后都会刷新共享状态。

3. **计时边界统一跟随桌面策略**
   - 桌面开放时段允许后，将桌面窗口结束时刻放入 `decision.desktopWindowEndAt`，计时器不再用本地扩展窗口提前截断。
   - 桌面临时放行设置 `remainingMs = 截止 UTC 时刻 - 当前时刻`，绕过已耗尽额度但仍持续计时，到截止点停止。
   - 有 V2 快照时，不再由旧 `/sg/status` 的 `remainingMs` 再次覆盖桌面判定。
   - 在线临时放行即使旧共享状态返回 `remainingMs=0`，也不会在 popup/HUD 的第二次检查中被拦。

4. **记录页深色主题可读性**
   - 记录条形图轨道、数值、日志时间/内容改为深色主题高对比颜色。
   - 小屏导航支持换行，概览卡片改为单列；加了键盘 focus-visible 样式。

## 验证

- `dashboard.test.js`：**19/19**（新增唯一 ID、状态绑定、控件禁用行为/handler 防护、深色可读样式断言）。
- `background.test.js`：**36/36**（新增桌面窗口结束点和额度已耗尽时临时放行仍计时的测试）。
- 全套 Node 16 文件：**239 passed, 0 failed**。
- `bridge-contract.test.js` PASS；`e2e-policy.test.js` PASS；`e2e-acceptance.test.js` **10/10**。
- `pytest`：**1 passed**（原 AnyIO deprecation warning 仍存在）。
- 桌面 `--selftest`：**121 passed, 0 failed**。
- `git diff --check`：通过；HTML ID 机器检查无重复。
- 用 Orca 内置浏览器做了 dashboard 与记录页静态渲染截图检查：版面未溢出，深色主题记录数据对比度已调整。该预览是普通 HTTP 页面，不是已安装的真实扩展运行环境；真实 Chromium 扩展权限/完整在线流程仍属人工安装验收范围。

## 最新本地候选产物

- `dist/game-time-1.9.0.zip`：95,991 B，SHA256 `c0b726ba1d7aca4717091bc684cf375da1a77e9b44a06f4fe6625ed3e0d097ac`，不含运行时凭据。
- `C:\tmp\sg-candidate\SoftwareGuard.exe`：264,704 B，SHA256 `a62fc5c4675378e3f8932fdcfee5fc717539e767c68381b1db2ade2c3dcb46d1`，`--selftest` 全绿。

未 push、未发布、未合并 master。
