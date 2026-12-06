# 家庭游戏时间守护 · game-time-guard

管住家里的游戏时间，**网页游戏和桌面客户端一起管**，两边共用同一份额度。

- **浏览器扩展**：自动识别网页游戏，非开放时段 / 额度用完就拦
- **桌面守护**：管客户端游戏、启动器、云游戏客户端，到点提示 → 最小化 → 结束进程

纯本地运行，不联网、不上传任何数据、不需要注册账号。

> 它挡得住「随手开游戏」，挡不住「懂电脑的人」。管理员账户可以直接卸载它。
> 想真正管用，孩子必须用**标准用户账户**。详见文末「已知限制」。

---

## 两个部件

| | 浏览器扩展 | 桌面守护 |
|---|---|---|
| 管什么 | 网页游戏（4399、7k7k、poki、ruffle 引擎、WebGPU、云游戏页面…） | 你手动加进列表的 exe / 整个文件夹 |
| 怎么运行 | 装在浏览器里，Manifest V3 | 一个 145 KB 的 exe，.NET Framework 4.8（系统自带） |
| 数据存哪 | 扩展自己的本地存储 | exe 同目录的加密文件 |
| 需要后台程序吗 | 不需要 | 它就是那个程序（无外部依赖） |

两者通过 `127.0.0.1:17866` 上的一条本机接口通信：桌面端是**账本**，扩展只汇报「这一刻在玩游戏」并读取剩余时间。所以：

- 桌面端在跑 → 网页和客户端**共用同一份额度**
- 桌面端没跑 → 扩展自己独立计时（仍生效，只是不共享）
- 扩展没装 → 桌面端管不到网页游戏

---

## 快速开始

下载 [Releases](../../releases) 里的 `family-guard-bundle-*.zip`，解压后：

**1. 装桌面端**
右键 `FamilyGuard\安装.cmd` → 以管理员身份运行。
它会装到 `C:\Program Files\SoftwareGuard`、建开机自启（最高权限）、把扩展复制到
`...\SoftwareGuard\browser-extension` 并把该路径放进剪贴板。

**2. 设家长口令**（至少 6 位，程序没有后门，忘了只能重置）

**3. 装扩展**（浏览器不允许程序自动装，只能手点一次）
`edge://extensions` → 打开「开发人员模式」→「加载解压缩的扩展」→ 文件夹框里 `Ctrl+V` → 回车

**4. 配对**
桌面端：托盘图标右键 →「设置」→「共享与插件」，记下端口和 8 位配对码
扩展：图标 →「家长设置」→「共享」，填 `http://127.0.0.1:17866` + 配对码 →「测试连接」

**5. 设规则**
「时间规则」选每日 / 每周额度 + 每天开放时段（有「按国标预设」一键填）
「管控的程序」加 exe；**启动器 / 云游戏用「添加文件夹…」选安装目录**
「到时行为」设先提示几秒、再等几秒、是否结束进程

**6. 验证**
打开被管的程序 → 右上角出现秒级角标 + 中间弹开场提示；两边同时玩，剩余时间一起减少。

---

## 判定逻辑

### 网页游戏怎么认出来

按顺序，命中即停：

1. 白名单（`bilibili`、`lichess` 等学习/观看站点直接放行）
2. 禁止名单
3. 游戏域名名单
4. 标题关键词
5. **特征打分**：canvas / 持续 raf 帧率 / 游戏引擎（Ruffle、EmulatorJS）/ WebGL / Pointer Lock /
   禁止滚动 / WebRTC 入站视频 / 全屏视频 + 输入 / keyboard.lock / WebGPU / `.swf` 嵌入
   权重累加，达到阈值 40 判定为游戏

识别会**跨 iframe 采样**（跨域 iframe 也认），并按信号分级缓存：有强特征缓存 5 分钟，只见过 iframe 的缓存 15 秒。

### 时间怎么算

只在这三个条件同时成立时计时：

```
被管程序（或游戏页面）在前台  +  最近 120 秒有键鼠输入  +  当前在开放时段内且额度未用完
```

- 用时间戳差值累计，**休眠 / 关机不补记**
- 断档超过阈值的那一段直接丢弃，不补
- 每周额度按**自然周**（周一 00:00 – 周日 24:00）累计，不是滚动 7 天
- 额度是上限、时段是窗口，两个是「同时满足」关系

---

## 已知限制（请先读这段）

1. **独占全屏画不上角标**。真独占全屏（Exclusive Fullscreen）由游戏直接接管显示输出，
   DWM 不再参与合成，任何普通窗口都盖不上去。能在上面画东西的只有显卡驱动层 overlay
   （要签名驱动）或注入游戏进程 hook DirectX（会被反作弊判成外挂）。
   对策：游戏里改用「无边框窗口 / 窗口化全屏」，或在设置里打开「全屏时也尝试显示角标」，
   否则退化为**声音提醒**（剩余 N 分钟响一声、剩 1 分钟再响）。到点会自动最小化，
   最小化会打破全屏，提示卡片这时一定能看到。
2. **管理员账户能绕过一切**。守护是用户态程序，管理员可以卸载它、结束它。
   请让孩子使用**标准用户账户**。
3. **扩展必须手装一次**。浏览器不允许程序静默安装扩展，除非有企业策略 + 已签名的 CRX。
4. **口令没有后门**。忘了就删 `guard.auth`（和注册表 `HKCU\Software\SoftwareGuard`）重置，
   设置和用量会回到默认。

---

## 数据与隐私

- 全程离线，不发任何网络请求（唯一监听的端口是 `127.0.0.1:17866`，只接受本机配对码校验过的请求）
- 桌面端配置用 AES 加密存 `config.json`，并用 HMAC-SHA256 防篡改；改动会被发现并回退默认
- 家长口令我以 PBKDF2-SHA1（12 万次迭代）+ 随机盐摘要保存，**不存明文**
- 仓库里不含任何口令、配置、用量记录（已在 `.gitignore` 中排除，历史里也已清除）

---

## 目录结构

```
extension/            浏览器扩展（当前版本，Manifest V3）
  lib/                判定、计时、规则、存储、记录模块
  pages/              家长设置、判定记录、拦截页
desktop/              桌面守护（当前版本，C# 单文件 WinForms）
  Guard.cs            全部源码（约 2400 行）
  build.cmd           用系统自带 csc.exe 编译（C# 5 语法）
  SoftwareGuard.exe   编译产物（1.8.0）
dist/                 安装包（本地构建，不入库）
tests/                扩展的 Node 测试 + 桌面端的 pytest 包装
tools/                打包、图标、诊断脚本
```

> `agent/`、`tests/test_*.py` 里的 Python 实现是 3.7 之前的旧版本，已弃用，
> 保留仅为历史参考（tag `legacy-python-v3.7.2`）。当前版本是纯扩展 + 单文件 exe。

---

## 开发

**扩展**（无构建步骤，改完在 `edge://extensions` 点「重新加载」）

```bash
node tests/extension_background.test.js      # 27 项
node tests/gametime_core.test.js             # 25 项
node tests/gametime_rules_auth.test.js       # 20 项
node tests/hud.test.js tests/judge.test.js tests/probe.test.js \
     tests/records.test.js tests/store.test.js tests/watch.test.js
```

**桌面端**（不需要 Visual Studio，系统自带编译器）

```bash
cd desktop
build.cmd                                     # 或直接调：
MSYS_NO_PATHCONV=1 /c/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe \
  /nologo /target:winexe /out:SoftwareGuard.exe /win32icon:guard.ico \
  /r:System.dll /r:System.Core.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll \
  /r:System.Management.dll /r:System.Web.Extensions.dll Guard.cs

SoftwareGuard.exe --selftest                  # 自检 23 项，结果写 selftest.log
SoftwareGuard.exe --dump-layout               # 导出所有控件坐标，检查版面
```

注意：`csc.exe` 只支持 **C# 5** 语法（无属性初始化器、无字符串插值、无 `?.`、无 `nameof`）。

---

## 版本

当前：**桌面端 1.8.0 + 扩展 1.8.4**

1.8.0 修掉的问题：每日/每周额度单选按钮没被加进页面（等于不能切周额度）、
提示卡片倒计时跟着 3 秒轮询跳、到点提示抢焦点导致违规计时被重置、
执行限制时可能把守护自己杀掉、全屏时角标一律不显示。

---

## 许可证

未附许可证，保留所有权利。要开源请先在这里选定一个许可证（MIT / Apache-2.0 / GPL-3.0）。
