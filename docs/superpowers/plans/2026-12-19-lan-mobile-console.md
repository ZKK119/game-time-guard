# 局域网手机控制台实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 在桌面检测到游戏时启动 HTTPS 局域网手机控制台，支持家长登录、实时/今日记录、桌面进程强制结束和网页游戏标签关闭。

**架构：** `desktop/Guard.cs` 内增加按需启动的 HTTPS `SslStream` 服务。服务只接受私有 LAN 地址，使用桌面生成并由 DPAPI 保护的本地 CA/服务器证书。手机页面由桌面服务提供，扩展通过现有 loopback bridge 上报活动标签并领取一次性关闭命令；桌面端仍是策略和账本唯一权威。

**技术栈：** C# 5、.NET Framework 4.8 WinForms、`TcpListener` + `SslStream`、`X509Certificate2`/`CertificateRequest`、DPAPI、Manifest V3、Node 测试、隔离 ASCII 临时目录。

---

## 文件与职责

- 修改：`desktop/Guard.cs`
  - 增加 LAN 活动目标状态、HTTPS 证书生成/保护、服务生命周期、手机 API、session/CSRF、进程关闭确认票据、网页命令队列。
  - 不把家长口令、session cookie、CA 私钥写日志。
- 创建：`desktop/mobile.html`
  - A 方案手机页面：登录、当前游戏优先、今日摘要、控制按钮、二次确认弹层。
- 创建：`desktop/mobile.css`
  - 手机宽度响应式样式、状态颜色、按钮和确认框样式。
- 创建：`desktop/mobile.js`
  - 页面轮询、登录 session、目标卡片、今日记录、确认提交和错误展示。
- 修改：`desktop/安装.cmd`
  - 将 `mobile.html/css/js` 复制到安装目录；不覆盖运行时凭据。
- 修改：`extension/background.js`
  - 上报活动游戏标签；轮询并领取桌面一次性关闭命令；严格校验 tabId、generation、host/URL 后关闭标签。
- 修改：`extension/lib/shared-client.js`
  - 增加 activity/command 响应校验纯函数，不授予策略写权限。
- 创建：`tests/mobile-service.test.js`
  - HTTPS 服务、证书、私有地址过滤、登录/session/CSRF、状态和控制 API。
- 修改：`tests/background.test.js`
  - 活动标签上报、关闭命令成功/失败/标签变化拒绝。
- 创建：`tests/mobile-e2e.test.js`
  - 隔离桌面 host + 扩展 stub + 手机 API 的端到端验收。
- 修改：`tests/BridgeContractHost.cs`
  - 暴露活动标签和手机测试夹具所需的隔离桥接状态。

### 任务 1：建立手机服务的失败测试与最小协议

**文件：** 创建 `tests/mobile-service.test.js`，修改 `desktop/Guard.cs` 的测试入口或增加可测试的纯函数。

- [ ] 写失败测试：私有 IPv4/IPv6 地址允许，公网和 loopback 之外的非法地址拒绝；空活动目标不启动服务。
- [ ] 写失败测试：活动桌面进程/网页标签出现时服务状态变为 running，目标全部消失 30 秒后 stopped。
- [ ] 写失败测试：`/mobile/state` 未登录返回 401，未知路由返回 404，超大 body 返回 400。
- [ ] 运行：`node tests/mobile-service.test.js`
- [ ] 预期：FAIL，报告手机服务类型/纯函数尚未存在。
- [ ] Commit：`test(手机控制台): 定义局域网服务协议失败用例`

### 任务 2：实现 HTTPS 证书与按需 listener

**文件：** 修改 `desktop/Guard.cs`，必要时新增 `desktop/mobile.html/css/js` 的最小占位文件。

- [ ] 实现 `MobileLanService`：`TcpListener` 绑定私有 LAN 地址，接入后使用 `SslStream`，TLS 证书从 DPAPI 保护的 PFX 加载。
- [ ] 首次没有证书时用 `CertificateRequest` 生成本地 CA 和带当前 LAN IP SAN 的 server certificate；私钥用 `ProtectedData.Protect` 存储。
- [ ] 提供证书 SHA-256 指纹和 Android/iOS 证书安装说明数据；绝不把 CA 私钥、家长口令或 session cookie放入 JSON/日志。
- [ ] 加入 start/refresh/stop lifecycle，空闲宽限 30 秒后停止；停止时清理手机 session 和网页关闭命令。
- [ ] 运行：`node tests/mobile-service.test.js`、`powershell -NoProfile -ExecutionPolicy Bypass -File C:/tmp/sg-task8/build.ps1`
- [ ] 预期：证书、地址过滤、服务生命周期测试通过；桌面 SelfTest 无回归。
- [ ] Commit：`feat(手机控制台): 增加局域网 HTTPS 服务生命周期`

### 任务 3：实现口令登录、手机首页和今日数据

**文件：** 创建 `desktop/mobile.html/css/js`，修改 `desktop/Guard.cs`。

- [ ] 先写登录测试：正确家长口令创建 Secure/HttpOnly/SameSite session；错误口令限速；服务停止后 session 失效。
- [ ] 实现 `/mobile/login-info`、`/mobile/login`、`/mobile/logout`、`/mobile/state`、`/mobile/today`。
- [ ] 页面按 A 方案实现：当前桌面进程和网页标签卡片在上，今日已用/剩余和今日按目标汇总在下；轮询默认 5 秒，页面不可见时 30 秒。
- [ ] 对页面所有文本使用 DOM textContent/HTML 编码；不要把 token、口令或路径拼入不可信 HTML。
- [ ] 运行：`node tests/mobile-service.test.js`。
- [ ] 预期：登录、状态、今日记录和手机页面静态检查通过。
- [ ] Commit：`feat(手机界面): 增加实时游戏与今日记录首页`

### 任务 4：实现桌面进程二次确认与强制结束

**文件：** 修改 `desktop/Guard.cs`、`desktop/mobile.html/js`、`tests/mobile-service.test.js`。

- [ ] 写失败测试：prepare 返回目标摘要、进程 PID/StartTime 和一次性确认 ID；confirm 过期、重复、PID 复用或 StartTime 变化必须拒绝。
- [ ] 实现 `/mobile/process/prepare` 和 `/mobile/process/confirm`；确认后直接结束选定进程，返回权限不足/目标退出/成功等明确结果。
- [ ] 手机确认框写明目标进程和“可能丢失未保存内容”；服务端不依赖客户端传来的进程名作为身份。
- [ ] 运行隔离 fake process 测试、桌面 SelfTest。
- [ ] Commit：`feat(手机控制): 支持确认后强制结束桌面进程`

### 任务 5：实现网页游戏活动上报与指定标签关闭

**文件：** 修改 `extension/background.js`、`extension/lib/shared-client.js`、`desktop/Guard.cs`、`desktop/mobile.html/js`、`tests/background.test.js`、`tests/mobile-e2e.test.js`。

- [ ] 写失败测试：扩展只上报已识别游戏标签；tabId/generation/host/URL；非游戏页不报；桌面下发错误身份 command 时扩展拒绝。
- [ ] 增加 `/sg/v2/activity`：仅验证配对 token、记录当前标签内存状态、用于手机服务生命周期和显示，不写策略、不改账本。
- [ ] 实现一次性 `/mobile/tab/prepare`、`/mobile/tab/confirm` 和扩展 command polling/result；二次确认后只关闭匹配 tab，不关闭整个浏览器窗口。
- [ ] 防止 stale command：页面 URL、host、tabId、generation 任一改变都返回拒绝；commandId 重放幂等。
- [ ] 运行：`node tests/background.test.js`、`node tests/mobile-e2e.test.js`、`node tests/e2e-acceptance.test.js`。
- [ ] Commit：`feat(手机控制): 支持确认关闭网页游戏标签`

### 任务 6：实现手机策略操作和完整权限边界

**文件：** 修改 `desktop/Guard.cs`、`desktop/mobile.html/js`、测试。

- [ ] 写测试：手机 session 可修改额度/时段并递增 revision；临时放行/紧急锁定调用现有桌面逻辑；pairing token 不能调用手机写接口。
- [ ] 实现 `/mobile/policy`、`/mobile/allow`、`/mobile/emergency-lock`，全部要求登录 session + CSRF + 一次性确认。
- [ ] 登录 session 不能访问进程/标签控制接口以外的未授权路由；每个危险操作显示目标和结果。
- [ ] 运行所有手机服务测试与桌面 SelfTest。
- [ ] Commit：`feat(手机控制): 接入桌面策略操作与权限校验`

### 任务 7：接入服务 lifecycle、安装文件和资源检查

**文件：** 修改 `desktop/Guard.cs`、`desktop/安装.cmd`、安装说明、测试。

- [ ] 将桌面进程 snapshot 和扩展 activity 状态接入服务 start/stop 计数；桌面列表为空但网页游戏存在时仍启动。
- [ ] 让 `mobile.html/css/js` 随桌面安装复制；只复制产品文件，不复制 `guard.auth/config.json/usage.json/usage.log`。
- [ ] 写资源测试：安装目录必需文件存在，运行时凭据文件不被安装源覆盖；移动 IP/证书指纹变化有明确处理。
- [ ] 运行安装脚本静态检查和隔离服务测试，不写 Program Files 的真实安装目录。
- [ ] Commit：`feat(手机控制台): 接入按需启动与安装资源`

### 任务 8：完整跨端验收、性能检查和本地候选包

**文件：** `tests/mobile-e2e.test.js`、`tests/mobile-service.test.js`、`desktop/Guard.cs`、`tools/package.py`、报告。

- [ ] 隔离 ASCII 目录、随机端口、测试证书、测试口令和 fake process/browser profile；不读真实 auth/config/usage。
- [ ] 覆盖：无游戏服务关闭、桌面游戏启动服务、只有网页游戏启动服务、HTTPS 登录、证书指纹、Android/iOS 提示、实时/今日记录、额度修改、临时放行、紧急锁定、强制结束进程、关闭标签、重放/过期/身份变化拒绝。
- [ ] 跑 Node 全套、`python -m pytest -q`、桌面编译/selftest、候选包文件完整性和 SHA256。
- [ ] 用固定小数据确认手机查询不全量重算历史，不改变既有计时和幂等结果。
- [ ] 生成本地候选包和升级步骤；不 push、不发布、不合并 master。
- [ ] Commit：`test(手机控制台): 完成局域网手机端跨端验收`
