# 学习守护 StudyGuard

在 Windows 上把「先学后玩」变成硬约束：浏览器一开游戏页，就把页面踢掉、全屏播放一条本地学习视频；
**实播到 95%** 才发通行证，通行证内可以随便玩。

> **本程序是自控工具，不是安全软件。它挡得住「随手开游戏」，挡不住「知道自己在干什么的人」。**
>
> 具体来说，下列操作都能绕过它：禁用/卸载浏览器扩展、换一个没装扩展的浏览器、用管理员权限结束 `pythonw.exe`、
> 删掉程序目录、安全模式。请把它当成「给自己加的一道坎」，而不是「别人装不进来的锁」。

---

## 一、安装（3 步，不需要管理员权限）

### 1. 装 mpv（播放器）

```bat
winget install --id shinchiro.mpv -e
```

装完确认存在：`C:\Program Files\MPV Player\mpv.exe`

### 2. 注册本地守护

双击 `安装.cmd`。它会：

- 检查 mpv 是否存在；
- 生成 `native_host/run_host.bat`（里面是绝对路径，换电脑要重跑）；
- 写两条 HKCU 注册表键，告诉 Edge/Chrome 这个本地程序的存在；
- 打印扩展 ID（固定为 `oleeahioopcbodemmdikcipldhchiggc`）。

### 3. 加载扩展

1. Edge 打开 `edge://extensions`
2. 打开右上角「开发者模式」
3. 点「加载解压缩的扩展」→ 选本目录下的 `extension` 文件夹
4. 确认扩展 ID 与第 2 步打印的一致

扩展会在浏览器启动时自动拉起本地守护；浏览器关掉，守护自动退出（锁定期除外，见下）。

### 4. 放视频

把学习视频直接丢进 `videos\`（可以建子文件夹）。支持 mp4 / mkv / avi / rmvb / wmv / flv / webm / mov —— mpv 自带解码，不用转码。

---

## 二、跑起来是什么样

1. 打开游戏网站 → 该标签页被跳到 `about:blank`；
2. 全屏 mpv 窗口弹出，开始播视频；
3. 期间 `Alt+F4`、`Alt+Tab`、`Win`、`Ctrl+Shift+Esc` 等被吞掉；视频没有控制条、不能拖拽、不能改倍速；
4. 实播到 95% → 播放窗口关闭，快捷键恢复，发 20 分钟通行证；
5. 通行证到期后，下次再开游戏重新锁。

**观察模式（默认开启 3 天）**：只记日志、不拦截。先跑几天，翻 `logs\guard-*.log` 看有没有误判，
再把 `config.json` 里的 `"mode"` 改成 `"enforce"`，或者等 3 天自动切换。

---

## 三、想改规则

### 游戏名单 `rules\game-domains.txt`

```
// 这行是注释
4399.com            # 整个域名（含子域名）
*.poki.com          # 通配
#4399小游戏          # 井号开头 = 窗口标题关键词（扩展掉线时的降级匹配用）
```

### 白名单 `rules\allow-domains.txt`

一行一个域名，优先于黑名单。你自己学习用的 canvas 网站记得加进来。

### `config.json` 常用字段

| 字段 | 含义 |
|---|---|
| `mode` | `observe` 只记日志；`enforce` 真拦截 |
| `scoreThreshold` | 页面特征打分阈值，默认 40，容易被误判就调高 |
| `passMinutes` | 过关后通行证时长，默认 20 分钟 |
| `completeRatio` | 看多少算过关，默认 0.95 |
| `minVideoSeconds` | 视频最短时长（秒），默认 300；短于它的一律跳过 |
| `videoAllowlist` | 只允许播放列表里的视频；空数组 = 不限制（建议用 `tools/approve_videos.py --write` 生成） |
| `blockedHotkeys` | 锁定期要吞掉的键 |
| `panic.holdMs` | 紧急解锁需要按住多少毫秒 |

---

## 四、口令与恢复码（重要）

第一次被触发锁定时会弹设置向导：

- 输入退出用的口令（至少 8 位）；
- 程序生成 **16 位恢复码**（形如 `ABCD-EFGH-2345-6789`），**只能抄在纸上或存手机里**；
- 程序只保存两者的 PBKDF2 哈希，**自己也无法还原原文，没有找回功能**。

### 紧急解锁

按住 `Ctrl+Alt+Shift+Q` **5 秒** → 输入口令或恢复码 → 三选一：

- 临时放行 60 分钟
- 关闭拦截直到守护退出
- 完全退出守护

恢复码用一次就作废，下次启动会强制重置口令并生成新码。

### 口令彻底忘了怎么办

| 场景 | 做法 |
|---|---|
| 还能进桌面 | 在程序目录新建空文件 `panic.flag`，重启浏览器后不启用拦截 |
| 已被锁、进不去桌面 | 安全模式下拦截不生效，直接删 `native_host` 注册表键或整个目录 |
| 想彻底清掉 | 双击 `卸载.cmd`，再在 `edge://extensions` 移除扩展 |

---

## 四·五、防「塞短视频」的两道闸

孩子如果发现 `videos\` 可以直接写，最容易的绕法是丢一个 10 秒的短片进去 —— 因为程序优先放「没看过的视频」。
现在有两道闸：

1. **最短时长**：`minVideoSeconds`（默认 300 秒）。视频播起来后会读到真实时长，短于此值立刻跳过并换下一个；
   全部候选都太短 → 解锁（宁可放过，不可锁死）。
2. **白名单**：`videoAllowlist` 非空时，只有列表里的文件会被播放。

维护白名单：

```bat
python tools\approve_videos.py          :: 只看当前清单和已知时长
python tools\approve_videos.py --write  :: 写入白名单
```

加完新视频后重跑一次 `--write` 即可。

> 注意：白名单是路径级，不防「把白名单里的文件内容换成别的视频」——后者由最短时长拦住。

## 五、已知限制

1. **禁用/卸载扩展 = 拦截消失**。扩展是拉起守护的唯一入口，也是唯一检测通道。
2. **关闭主浏览器 = 守护退出**。之后用任何浏览器都不再受管（若正在锁定期，会先把这一轮锁完再退出）。
3. **换用没装扩展的浏览器**：主浏览器还开着时能靠窗口标题降级拦截；主浏览器关掉后就抓不到。
4. 用户可以用管理员权限结束 `pythonw.exe`、改 `config.json`、删程序目录。
5. 安全模式、PE、卸载重装、断网离线都无法防。
6. 全新未知游戏站可能漏判；重度使用 canvas 的正常网站可能误判。
7. 独占全屏（DirectX）游戏不受影响。本工具只管浏览器里的游戏。
8. 未上架扩展商店，走开发者模式加载；浏览器可能提示或自动禁用开发者扩展，需手动重新启用。

---

## 六、出问题怎么查

| 现象 | 检查顺序 |
|---|---|
| 浏览器里没有拦截 | `edge://extensions` 看扩展是否启用、ID 是否一致；任务管理器是否有 `pythonw.exe` |
| `pythonw.exe` 不起来 | `reg query "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\com.studyguard.host"`；手动双击 `native_host\run_host.bat` 看是否有报错 |
| 锁定了但不出画面 | `winget list shinchiro.mpv`；`state\mpv-snapshot.json` 是否在更新 |
| 误判太多 | 把 `config.json` 的 `mode` 改回 `observe`，看 `logs` 里的打分再调阈值/白名单 |
| 想看程序在干什么 | `查看日志.cmd` |

日志在 `logs\guard-YYYYMMDD.log`，每行包含判定原因、分数、命中项。

---

## 七、卸载

1. 双击 `卸载.cmd`（删注册表键、state、生成的 host 文件）
2. `edge://extensions` 里移除扩展
3. 删掉整个程序目录

`videos\` 里的视频不会被删。

---

## 八、目录结构

```
学习守护/
├─ agent/            守护进程（Python，仅标准库）
├─ extension/        Edge/Chrome MV3 扩展
├─ player/           sg_progress.lua（mpv 进度快照脚本）
├─ rules/            游戏名单、白名单、特征权重
├─ videos/           你的学习视频
├─ state/            进度与通行证（自动生成）
├─ logs/             日志（自动生成）
├─ native_host/      安装时生成的 host 清单与启动 bat
├─ tests/            单元测试（python -m pytest）
└─ 安装.cmd 卸载.cmd 查看日志.cmd 测试-模拟游戏网站.cmd
```

开发与设计文档在 `docs/superpowers/`。
