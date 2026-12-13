# 家庭游戏守护统一控制台实现计划

> **面向 AI 代理的工作者：** 逐任务使用 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans` 执行；每个步骤完成后运行指定测试并更新此清单。

**目标：** 桌面端成为共享策略权威，重构为家庭控制台；浏览器扩展作为网页执行端与桌面策略一致，使用同一每日/每周额度、开放时段、锁定/放行状态及按目标存在计时的规则。

**架构：** 不合并两个进程。桌面 WinForms 守护持有策略与账本；扩展保留网页游戏判定和本机离线兜底。版本化本机桥接读取策略、上传带来源会话 ID 的 UTC 时间区间；桌面账本对区间取并集、持久去重。在线时扩展不凭配对码修改桌面策略；临时放行/紧急锁定只在桌面端家长控制台操作。离线时扩展只做明确标记的本浏览器本地操作。

**技术栈：** C# 5 / WinForms / .NET Framework 4.8 / `csc.exe`；Manifest V3 JavaScript；Node 直接运行测试；不新增依赖，不使用云端或游戏进程注入。

---

## 文件与职责

- 修改 `desktop/Guard.cs`：桌面策略快照、区间账本/迁移、桥接 V2、目标进程会话、控制状态、概览与设置窗口。
- 修改 `extension/background.js`：共享策略判定、全游戏标签集合、定时同步与离线恢复。
- 创建 `extension/lib/shared-client.js`：版本化桌面快照读取、接口错误映射和提交客户端区间。
- 创建 `extension/lib/session-tracker.js`：按标签 ID 管理游戏会话区间，重复事件/导航幂等。
- 创建 `extension/lib/offline-queue.js`：离线区间持久队列、确认游标、重连补交。
- 修改 `extension/pages/popup.html/js` 与 CSS：状态优先的小弹窗，不再把周额度显示成每日额度。
- 修改 `extension/pages/dashboard.html/js/css`：扩展端共享状态与网页专属设置分区；在线时只读桌面策略。
- 修改 `tests/background.test.js` 等并新增 `tests/intervals.test.js`、`tests/shared-client.test.js`、`tests/offline-queue.test.js`、`tests/multitab.test.js`。
- 修改 `README.md`、`desktop/使用说明.txt`、`tools/package.py`（只涉及实际包结构/文案时）；生成 `dist/` 测试包，不把运行时口令或配置加入版本库。

## 阶段 1：账本与策略协议（先测、先定语义）

### 任务 1：定义共享策略快照与拒绝原因

**文件：** 创建 `tests/shared-client.test.js`；创建 `extension/lib/shared-client.js`；修改 `desktop/Guard.cs` 桥接状态 DTO 和 `SelfTest`。

- [ ] 编写测试：V2 快照必须有 `schemaVersion: 2`（协议/数据结构版本）与 `revision`（策略修订号，两者独立）；字段含 `mode`、`quotaMinutes`、`usedMs`、`remainingMs`、`windows`、`overrides`、`timerMode`、`emergencyLocked`、`temporaryAllowUntilUtc`、`extensionEnabled`。缺少 `schemaVersion` 或未知版本必须报告不兼容，不能静默回退成“每日”。
- [ ] 运行 `node tests/shared-client.test.js`，确认因模块/字段缺失而失败。
- [ ] 实现纯 JS 快照验证/归一化；C# 序列化相同 DTO 并在 SelfTest 验字段与 schemaVersion。客户端错误映射分别返回 `bad-token`（HTTP 401）、`unsupported-version`（快照版本错误）、`unavailable`（网络失败/桌面服务未开）；本任务不改 HTTP handler 或现有 401 响应，不实现新 endpoint。
- [ ] 运行 `node tests/shared-client.test.js` 与 `desktop/SoftwareGuard.exe --selftest`，确认通过。
- [ ] Commit：`feat(桥接): 定义共享策略快照 V2 契约`。

### 任务 2：实现墙钟区间并集纯函数

**文件：** 创建 `tests/intervals.test.js`；在 `desktop/Guard.cs` 新增纯 `IntervalLedger` 逻辑。

- [ ] 先写以下测试：相同区间重复、部分重叠、相邻、不同日期午夜边界、不同来源重叠；期望总用量只取并集长度。

```js
assert.equal(unionMs([[0, 10000], [5000, 15000]]), 15000);
assert.equal(unionMs([[0, 10000], [0, 10000]]), 10000);
```

- [ ] 运行 `node tests/intervals.test.js`，确认 `unionMs` 未定义/结果失败。
- [ ] 在 C# 纯逻辑实现按 UTC 排序、合并重叠/相邻区间；在 Node 测试实现独立 oracle，仅用于交叉校验，不复制生产策略接口。
- [ ] C# `--selftest` 增加相同边界样例，比较期望值。
- [ ] 运行 `node tests/intervals.test.js` 和桌面自检。
- [ ] Commit：`feat(账本): 按 UTC 区间并集计算墙钟用量`。

### 任务 3：持久化区间、事件幂等与旧用量迁移

**文件：** `desktop/Guard.cs`（Usage schema、读写、原子保存）；新增 `tests/usage-migration.test.js` 或桌面 `SelfTest`。

- [ ] 先写旧格式迁移测试：旧 `Date/UsedMs/ByTarget/History` 能读；新 `Usage` 包含 `schemaVersion=2`、`MigrationCutoverUtc`、`LegacyAdjustments`（本地日期键→毫秒）、会话区间及 eventId 去重集合、每日汇总。
- [ ] 迁移策略：旧 `History` 按原本地日期键逐日复制到 `LegacyAdjustments`；当前 `Date/UsedMs` 覆盖当前日期的旧调整值（不与同日 History 相加）；不伪造旧 UTC 会话区间。记录一次 `MigrationCutoverUtc`，从切点之后只写新 UTC interval；migration marker 使旧调整只导入一次。
- [ ] 新区间按该次计时所在的 Windows 本地日边界切片汇总；自然周仍按本地周一 00:00 起计算。旧日期调整保留原日/周语义；跨端区间只对切点后的真实区间做并集去重。
- [ ] 验证测试在迁移代码前失败。
- [ ] 实现一次性迁移标记；写临时文件后原子替换；写入失败保留旧文件并日志报错。重复 eventId 返回同一确认，不增加额度；重复加载/迁移不改变旧调整总额。
- [ ] 自检覆盖文件缺失、损坏、重复迁移、旧当前日与 History 同日覆盖、跨午夜本地分桶和写入失败保留旧文件；确认不读取/覆盖 `guard.auth`。
- [ ] 运行桌面 `--selftest` 并检查用量文件 JSON 可读性与迁移前后每日/周总量。
- [ ] Commit：`feat(账本): 持久化区间并迁移旧用量`。

### 任务 4：版本化桥接读策略与上报区间

**文件：** `desktop/Guard.cs` `BridgeServer`；`extension/lib/shared-client.js`；新建 `tests/bridge-contract.test.js`。

- [ ] 先写协议测试：`GET /sg/v2/policy` 返回 V2 快照；`POST /sg/v2/intervals` 接收 `eventId/sessionId/startUtc/endUtc/source/target`；重复 eventId 幂等；坏码 401；坏 JSON 400；旧 `/sg/status`、`/sg/add` 仍兼容。
- [ ] 运行协议测试确认端点不存在/当前返回 404。
- [ ] 实现 V2 只读策略端点和区间上报端点；桥接仍只绑定 loopback。**不得**增加能凭八位配对码修改桌面策略的远程命令端点。
- [ ] 加 C# 真实 `BridgeServer` 自检或 PowerShell 本机 HTTP 测试覆盖鉴权、CORS preflight、限制 body、错误响应与旧接口回归。
- [ ] 运行桥接测试、旧 `tests/background.test.js`、桌面自检。
- [ ] Commit：`feat(桥接): 添加只读策略与幂等区间同步 V2`。

## 阶段 2：桌面计时、控制与家庭控制台

### 任务 5：按目标进程存活产生桌面时间区间

**文件：** `desktop/Guard.cs` 目标扫描与 `TickCore`；桌面 `SelfTest`。

- [ ] 测试：前台/后台/最小化的被控进程都产生同一墙钟区间；进程退出停止；多个目标重叠不倍增；IdleSeconds 不得挡住 `TimerMode=running`；睡眠断档不补。
- [ ] 确认上述测试在现有前台+空闲逻辑下失败。
- [ ] 实现被控进程快照与 sessionId；对进程 PID 复用和短暂查询失败作安全处理；桌面 tick 产出区间并送入 `IntervalLedger`。
- [ ] C# 自检覆盖多个进程重叠、最小化状态和 `IdleSeconds`。
- [ ] 编译并运行 `SoftwareGuard.exe --selftest`；用隔离测试进程验证后台进程仍增长账本。
- [ ] Commit：`fix(计时): 进程存活口径不受前台和空闲影响`。

### 任务 6：持久临时放行与紧急锁定优先级

**文件：** `desktop/Guard.cs` Config/Allowed/Tick/托盘操作；SelfTest。

- [ ] 先写状态矩阵测试：正常、临时放行、紧急锁定、两者同时、临时放行到期、解除锁定后放行未过期、重启恢复。
- [ ] 验证当前 `_pausedUntil` 一状态同时表达放行/暂停，测试无法通过。
- [ ] 新增持久化的 `TemporaryAllowUntilUtc` 与 `EmergencyLocked`（并记录 `EmergencyLockSinceUtc` 以区分锁定前已运行目标/锁定后新启动目标）；决策优先级固定为紧急锁定 > 临时放行 > 正常时段/额度。临时放行绕过额度/时段但仍计时，到期恢复；锁定不累计。锁定前已运行目标沿用到时提示/宽限/处理流程；锁定后新出现的目标在下一次轮询立即拦截/处理，不再等待普通宽限。
- [ ] 将旧 volatile `_pausedUntil` 迁移为持久临时放行截止；旧配置无 EmergencyLocked 视为未锁定。处理 UTC 时间戳无效、过期、系统时钟回拨；锁定必须由家长认证后显式解除，状态跨重启保持。
- [ ] 运行桌面自检：保存/重启/恢复、锁定前后目标、两状态优先级和时间边界。
- [ ] Commit：`feat(控制): 分离临时放行与紧急锁定`。

### 任务 7：建立桌面控制台可调整布局骨架

**文件：** `desktop/Guard.cs` SettingsForm / 新 OverviewForm（同单文件类）；自检布局。

- [ ] 先加布局自检：主窗最小/最大尺寸下概览关键区域都在 client bounds 内，按钮有键盘焦点顺序。
- [ ] 在现有 7 页固定布局里运行测试确认没有概览页/窗口不能 resize 的反例。
- [ ] 新增可调整大小的主窗容器：侧栏、顶栏、主内容、底部状态区；首页绑定只读 overview model；旧规则页迁入导航，不复制策略状态。
- [ ] 100%/150% DPI 自检覆盖尺寸边界、缩放字号和滚动容器。
- [ ] 编译、`--selftest`、`--dump-layout`；确认旧保存配置不变。
- [ ] Commit：`feat(桌面): 增加家庭控制台与响应式布局`。

### 任务 8：概览卡片、托盘与统一状态操作

**文件：** `desktop/Guard.cs` OverviewForm、NotifyIcon 菜单、状态 binding；SelfTest。

- [ ] 写测试/模型校验：概览显示策略来源、周/日额度、剩余、重置时刻、权限、正在计时目标、在线/离线、待同步；临时放行与紧急锁定文案不能同叫“暂停”。
- [ ] 验证当前 tray 菜单只有“暂停 1 小时”等模糊项。
- [ ] 实现首次设置完成后打开概览、以后开机驻留托盘、双击托盘开概览；右键提供独立“临时放行 1 小时”“紧急锁定/解除”“今日/本周用量”“概览”“退出”。
- [ ] 所有桌面策略写操作先通过家长口令 session；桥接状态不提供写入命令。
- [ ] 自检覆盖操作权限、控件结果和状态更新；手动 GUI 验证托盘及键盘可达性。
- [ ] Commit：`feat(桌面): 完成概览卡片与明确控制操作`。

## 阶段 3：浏览器多标签计时、桥接与离线

### 任务 9：扩展跟踪全部游戏标签会话

**文件：** 新建 `extension/lib/session-tracker.js`、修改 `extension/background.js`、`manifest.json`（仅当需要 tabs 生命周期权限时）；新增 `tests/multitab.test.js`。

- [ ] 先写测试：两个活动游戏标签重叠 10 秒仅产出 10 秒并集；一个关闭另一个继续；最后一个关闭会话结束；非游戏导航结束对应 session；后台/非活动标签仍保留。
- [ ] 运行 Node 测试确认当前 `activeTab()` 单活动 tab 测试桩不能满足全部游戏标签。
- [ ] 实现 tabId + generation/sessionId 生命周期追踪，注册导航、关闭、恢复事件；每轮重查存活 tabs 防 Worker 重启遗留幽灵会话。
- [ ] MV3 alarm 唤醒后重建 sessions；时间戳算区间，不靠每次 tick 递增。最小权限原则，不加 `<all_urls>` 之外权限除非测试/实现证明需要。
- [ ] 运行 `node tests/multitab.test.js`、背景测试、游戏识别测试。
- [ ] Commit：`feat(扩展): 跟踪所有网页游戏标签并合并重叠时长`。

### 任务 10：扩展在线策略读取与离线事件队列

**文件：** `extension/lib/shared-client.js`、`extension/lib/offline-queue.js`、`background.js`、新建 `tests/offline-queue.test.js`。

- [ ] 先写测试：在线 V2 快照的周额度/时段/紧急锁定优先桌面本地规则；离线时使用最后有效 snapshot；重复/乱序 interval retry 不重复；策略 revision 冲突不能静默覆盖。
- [ ] 运行测试确认现有共享只以 `remainingMs` 覆盖 quota、仍用本地时段/紧急暂停。
- [ ] 实现 snapshot cache、不可变 interval event IDs、持久 outbox、ack cursor、超时退避及上限。持久事件不包含 token/password；浏览器重启后队列可恢复。
- [ ] 重连不自动写桌面规则；离线本地规则改动展示 diff，等待用户在桌面批准后再应用；离线紧急锁定明确局限当前浏览器。
- [ ] 运行离线队列、共享客户端和 background 测试，构造 desktop unavailable/invalid token/schema mismatch。
- [ ] Commit：`feat(扩展): 增加策略缓存与离线用量队列`。

### 任务 11：接入桌面 authoritative policy 和锁定状态

**文件：** `extension/background.js`、`shared-client.js`、desktop `BridgeServer` / `PolicySnapshot`、bridge tests。

- [ ] 先写端到端契约测试：桌面 weekly + closed window + emergency lock；扩展页面 verdict=game 后应使用 desktop decision；非游戏页面不上传；扩展开关关闭只禁网页执行但不清总账。
- [ ] 验证现有扩展在桌面 `paused=true` 时仍可能继续放行（当前未消费该字段）。
- [ ] V2 policy endpoint返回完整策略+revision；extension 对 game verdict 查询策略并在明确 offline fallback 状态才使用 cached policy；interval sync 上传标签会话区间。
- [ ] 锁定变化/配置 revision 通过短期 polling + MV3 alarms 边界处理；任何桌面 API 写控制操作不通过 pairing token 暴露。
- [ ] 运行 C# bridge tests、background tests、multi-tab tests。
- [ ] Commit：`feat(策略): 浏览器按桌面权威策略拦截与计时`。

## 阶段 4：两端 UI、升级与验收

### 任务 12：扩展 popup 改为共享状态首页

**文件：** `extension/pages/popup.html/js`（必要时新增 CSS）及 popup tests。

- [ ] 先写 render tests：在线 weekly 显示“本周已用/额度/剩余/周一重置”；offline 显示“本浏览器离线模式”；当前页面状态区分游戏计时/非游戏/紧急锁定。
- [ ] 运行测试确认当前 popup 总是显示“每日额度”。
- [ ] 实现状态卡与操作入口：在线仅显示桌面策略状态并提示去桌面端操作；离线的本地锁定显示“仅本浏览器”标签；不要显示含糊的成功 badge。
- [ ] 检查 260px popup 宽度、键盘 focus 和空/加载/错误态。
- [ ] 运行 popup 与 extension tests。
- [ ] Commit：`feat(扩展界面): 显示统一额度和明确连接状态`。

### 任务 13：扩展家长设置分组与共享只读说明

**文件：** `extension/pages/dashboard.html/js/css`、相关 Node DOM/model tests。

- [ ] 测试 shared connected、offline、not paired 三状态下可编辑项/按钮策略：在线桌面策略项只读；网页名单/文案仍可改；离线操作显示 local scope；在线不显示本地 emergency lock 成功状态。
- [ ] 重构标签为“概览/网页识别/网页显示/记录与诊断/安全”；逐步迁移旧 tab state/localStorage key，保留既有扩展规则与口令。
- [ ] 共享概览显示桌面 revision、sync age、offline queue count、每日/每周术语与策略源；错误显示可执行的诊断建议。
- [ ] 验证 admin session、恢复码、名单编辑、CSV、文案预览全部未回归。
- [ ] 运行对应 DOM tests + 143 项基础 Node tests。
- [ ] Commit：`feat(扩展界面): 重组家长设置并标明共享策略来源`。

### 任务 14：配置迁移、升级提示与文档

**文件：** `desktop/Guard.cs` migration；`extension/lib/schema.js` / store migration；`README.md`、`desktop/使用说明.txt`。

- [ ] 先写从 desktop 1.8.2 (`TimerMode` foreground/visible/running、旧 `_pausedUntil`、无 ledger schema) 和 extension 1.8.4 (`sg.bridge`, `sg.rules`, `sg.state`) 到新 schema 的迁移测试。
- [ ] 运行迁移测试确认“运行口径”按用户已确认决策变为 `running`，旧桌面“暂停 1 小时”映射为临时放行，旧 `paused` 不误当 emergency lock；扩展在线配对时保留本地规则快照但标记 inactive authority。
- [ ] 迁移实现必须备份前检查写入路径、写 temp+atomic replace；损坏配置不静默覆盖，恢复/回退路径写入日志。
- [ ] 更新 README、离线/同步/锁定说明；不在文档或仓库加入任何用户口令/运行时配置。
- [ ] 运行 selftest、migration tests、pytest。
- [ ] Commit：`feat(迁移): 保留旧配置并切换统一策略`。

### 任务 15：跨端端到端与发布候选包

**文件：** 新增 `tests/bridge-e2e.ps1` 或桌面 selftest harness；`tools/` 打包脚本；`dist/` 生成物（ignored）；安装说明。

- [ ] 用临时 ASCII 测试目录、隔离浏览器 profile 和随机端口启动桌面守护/扩展 harness；不要读写当前家长真实 `guard.auth/config/usage`。
- [ ] 端到端覆盖：running mode 后台桌面游戏计时、后台浏览器 game tab 计时、跨端重叠区间并集、weekly rollover、临时放行仍计时、紧急锁定新旧目标行为、offline local lock scope、重连重复上传幂等、旧客户端版本诊断。
- [ ] 运行所有 9 个 Node suites、`python -m pytest -q`、桌面 build 与 `--selftest`；对包检查 manifest、exe、安装说明，无运行时凭据文件。
- [ ] 生成本地 Release candidate 包、hash 和升级步骤；**推 GitHub / 创建公开 Release 前再向用户确认**。
- [ ] Commit：`test(集成): 验证桌面扩展统一策略与恢复流程`。

## 验证命令

```text
node tests/background.test.js
node tests/gametime_core.test.js
node tests/gametime_rules_auth.test.js
node tests/hud.test.js
node tests/judge.test.js
node tests/probe.test.js
node tests/records.test.js
node tests/store.test.js
node tests/watch.test.js
python -m pytest -q
cd desktop && build.cmd
SoftwareGuard.exe --selftest
SoftwareGuard.exe --dump-layout
```

基线（本次规划前实跑）：9 个 Node suites 合计 143/143；`python -m pytest -q` 为 1 passed（另有 Python/AnyIO 的 pytest deprecation warning）。当前 pytest wrapper 覆盖有限，计划新增的 C#/Node 交叉端验证不可由该 1 项替代。

## 风险与边界

- 跨端时间区间并集与断网补同步是本次最大逻辑风险；先完成纯函数和迁移测试，再接 UI。
- 每日/每周自然日归属以桌面 Windows 系统本地时区为唯一标准；UTC 只用于区间传输/去重。
- 浏览器扩展无法在后台服务完全关闭时终止系统桌面进程；它只能本地拦网页，桌面端回来后再合账。
- 桥接配对码不是家长口令，不授予桌面策略写权限；政策写操作仅在桌面家长认证会话中执行。
- 管控范围由家长明确添加；启动器/渲染进程可能需要添加文件夹或真实进程名，UI 必须暴露实际命中记录。
- 未经用户另行明确授权，不执行 GitHub push、公开 Release 或破坏性清理。
