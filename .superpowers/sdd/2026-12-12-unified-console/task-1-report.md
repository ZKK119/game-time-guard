# Task 1 报告：共享策略快照 V2 契约

## 结论

Task 1 已完成。共享策略快照采用独立的 `schemaVersion: 2` 与 `revision`；JS 客户端验证快照并映射错误为 `bad-token`、`unsupported-version`、`unavailable`。未修改现有 HTTP handler、endpoint、1.8.2 bridge contract，也未添加桌面策略写入接口。

## 开始前核实

- worktree：`C:/Users/Kiran/orca/workspaces/学习守护/unified-console`
- 分支：`unified-console`
- 初始 HEAD：`020493f22332b0136273bbd4623688dd0561121c`
- 初始工作区状态与用户说明一致：`desktop/Guard.cs` 已修改；`extension/lib/shared-client.js`、`tests/shared-client.test.js` 为未跟踪文件。
- 检查了已有 `desktop/selftest.log`：其中已有快照序列化 PASS 和 `25 passed, 0 failed`。之后重新编译并重新运行自检，得到相同结果，见下文。

## 聚焦自审与修正

自审发现客户端验证器此前对 `quotaMinutes` 只检查有限数值，因而会接受与 C# DTO 的 `int` 类型不一致的小数；并且 `timerMode` 和 `windows` / `overrides` 的内部结构校验不足。测试此前主要覆盖了正常快照、版本缺失/未知及错误映射，不能证明这些畸形快照会被拒绝。

先在 `tests/shared-client.test.js` 加入畸形快照用例，再运行 RED；RED 指向小数 `quotaMinutes` 被错误接受。随后在 `extension/lib/shared-client.js` 补充整数额度、受支持的计时模式、星期/日期键以及时间区间结构校验；新增缺失字段测试。无效快照返回 `invalid-snapshot`，缺失/不支持 schema 版本返回 `unsupported-version`。

### RED 实际命令与输出

命令：

```text
node 'C:/Users/Kiran/orca/workspaces/学习守护/unified-console/tests/shared-client.test.js'
```

关键实际输出（退出码 1）：

```text
AssertionError [ERR_ASSERTION]: quotaMinutes must be an integer

true !== false

    at Object.<anonymous> (C:\Users\Kiran\orca\workspaces\学习守护\unified-console\tests\shared-client.test.js:51:10)
...
Node.js v24.16.0
```

失败证明旧实现接受 `quotaMinutes: 60.5`，即预期的功能缺陷。

### GREEN 实际命令与输出

最终测试命令：

```text
cd 'C:/Users/Kiran/orca/workspaces/学习守护/unified-console' && node tests/shared-client.test.js
```

输出：

```text
PASS shared client snapshot V2 contract
```

该测试覆盖 schemaVersion 缺失/未知、必需字段缺失、非法 quota 类型、未知 timerMode、非法时间区间、无效日期，以及三类客户端错误映射。

## 桌面编译与自检

使用 `desktop/build.cmd` 中相同的系统 C# 编译器和参数执行（PowerShell 输出明确退出码）：

```text
powershell.exe -NoLogo -NoProfile -Command "Set-Location -LiteralPath 'C:\Users\Kiran\orca\workspaces\学习守护\unified-console\desktop'; & \"\$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe\" /nologo /target:winexe /out:SoftwareGuard.exe /win32icon:guard.ico /r:System.dll /r:System.Core.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /r:System.Management.dll /r:System.Web.Extensions.dll Guard.cs; \$code=\$LASTEXITCODE; Write-Output ('csc exit: ' + \$code); exit \$code"
```

输出：

```text
csc exit: 0
```

自检命令执行结果：`SoftwareGuard.exe --selftest`，进程退出码 0；`desktop/selftest.log` 以 UTF-8 读取的完整结果如下：

```text
PASS  正确口令能通过
PASS  错误口令被拒绝
PASS  空口令被拒绝
PASS  配置能解密还原
PASS  策略快照序列化包含独立 schemaVersion/revision 和共享字段
PASS  篡改配置会导致 MAC 对不上
PASS  非法例外日期被丢弃
PASS  设置窗口构造成功且有 7 个页面
PASS  所有页签内容不超出可视区域
PASS  角标窗口能构造并设置数值
PASS  提示窗能构造并套用自定义文案
PASS  提示窗位置/缩放生效
PASS  提示窗允许文案留空
PASS  所有页签无控件重叠
PASS  口令窗口无控件重叠
PASS  改口令后旧密钥解不开
PASS  改口令后新密钥能解开
PASS  开始提示窗可构造
PASS  改口令对话框可构造且无重叠
PASS  周起点算到周一
PASS  周一当天周起点是自己
PASS  本周累计只算周一起
PASS  按名字匹配命中
PASS  按文件夹匹配命中
PASS  文件夹外不命中

25 passed, 0 failed
```

PowerShell 直接捕获子进程 stdout 时中文显示为乱码；以 UTF-8 读取自检日志可确认上述文字及结果。进程退出码为 0。

## 修改文件

- `tests/shared-client.test.js`：共享快照 V2 正常、版本、畸形字段/结构和错误映射验证。
- `extension/lib/shared-client.js`：纯 JS 快照契约验证/规范化输出及客户端错误码映射；无网络调用。
- `desktop/Guard.cs`：加入 `SharedPolicySnapshotV2` DTO，并在 `SelfTest` 序列化校验字段与版本。
- `.superpowers/sdd/2026-12-12-unified-console/task-1-report.md`：本报告。

## 自审与疑虑

- C# DTO 和 JS 校验字段名一致：`schemaVersion`、`revision`、`mode`、`quotaMinutes`、`usedMs`、`remainingMs`、`windows`、`overrides`、`timerMode`、`emergencyLocked`、`temporaryAllowUntilUtc`、`extensionEnabled`。
- 桌面端数值字段与客户端校验对齐：`revision` / `quotaMinutes` 为整数，已用与剩余额度为有限非负数；布尔和字符串字段分别校验。
- `windows` / `overrides` 按扩展已有规则数据格式验证：星期/日期键映射到 `null` 或 `{start, end}` 分钟区间；不将错误策略静默归一化成“每日”。
- `temporaryAllowUntilUtc` 当前仅验证为 `null` 或字符串，没有做严格 ISO-8601/UTC 日期解析；本任务简报没有规定时间字符串的精确格式，需后续接口任务明确格式后再加强验证。
- `revision` 目前是 DTO 中独立的修订号字段，默认值为 0；本任务没有引入修订号生成/递增机制或连接 HTTP bridge，因为本任务仅定义和验证模型。
- 未改动 HTTP handler/endpoints；未添加凭配对 token 修改桌面规则或紧急锁定的接口；未读实施计划；未运行全套测试。

## 提交

提交标题：`feat(桥接): 定义策略快照 V2 契约`
