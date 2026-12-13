# Task 7 报告：桌面家庭控制台可调整布局骨架

## 变更

- `desktop/Guard.cs` 新增 `OverviewSnapshot`：只持有配置摘要、用量/剩余、周模式、进程摘要、桥接/权限/状态文字；不保存 `Config` 或其他可写业务状态，进程摘要复制为只读集合。
- 新增独立 `OverviewForm`：可缩放、`AutoScaleMode.Dpi`，最小窗口尺寸、Dock 侧栏/顶部/内容/底部状态区；内容容器启用滚动。概览页只展示快照，设置入口通过回调转到既有 `SettingsForm`。
- `GuardApp` 从现有 `_cfg`、`_usage`、进程扫描结果、桥接实例及权限计算只读快照；没有复制策略计算或规则状态。托盘新增“概览”，双击托盘图标打开概览，概览打开需口令；设置保存后刷新概览，取消/关闭不写配置。
- 仅在首次 `SetInitialPassword()` 成功后显示概览。口令初始化取消仍退出；已有账号的后续启动不弹窗，保留 tray-only 行为。
- 原 `SettingsForm` 七页、固定布局、保存/取消收集流程未改动；SelfTest 仍检查七页且通过。浏览器桥接协议和 Task6 计时/锁定策略未改。

## TDD 与验证

- **RED**：扩展 SelfTest 后、实现 OverviewForm 前，使用 C# 5 编译器对目标 worktree 源码成功编译并运行隔离 exe；结果为 `94 passed, 1 failed`，唯一失败为“概览窗口骨架存在且可独立构造”（类型缺失）。先前的一次 `CS0136` 变量名冲突是测试代码编译错误，不计作 RED；修正后才确认以上功能性 RED。
- **GREEN**：编译后运行 `--selftest`，`101 passed, 0 failed`。新增检查覆盖只读快照、表单独立构造、最小和放大尺寸边界、resize 后边界、DPI Autoscale 配置/滚动区、Tab 导航到设置回调、回调恰触发一次及原 Config 未变化。
- **布局 dump**：`--dump-layout` 实际结果：
  - 最小尺寸等效布局，`client={Width=940, Height=640}`：Sidebar `{X=0,Y=68,Width=210,Height=528}`；Header `{X=0,Y=0,Width=940,Height=68}`；Content `{X=210,Y=68,Width=730,Height=528}`；Status `{X=0,Y=596,Width=940,Height=44}`；ScrollContent `{X=232,Y=86,Width=686,Height=492}`。全部 `insideClient=True`。
  - 加大尺寸等效布局，`client={Width=1280, Height=900}`：Sidebar `{X=0,Y=68,Width=210,Height=788}`；Header `{X=0,Y=0,Width=1280,Height=68}`；Content `{X=210,Y=68,Width=1070,Height=788}`；Status `{X=0,Y=856,Width=1280,Height=44}`；ScrollContent `{X=232,Y=86,Width=1026,Height=752}`。全部 `insideClient=True`。
  - 这是 100%/150% **DPI等效窗口尺寸**布局自检，验证了 WinForms `AutoScaleMode.Dpi` 配置，但没有改变系统DPI，也不声称验证了真实系统DPI切换或高DPI显示器行为。
- Node `tests/bridge-contract.test.js`：`PASS bridge contract: real BridgeServer HTTP endpoints`。
- Node `tests/background.test.js`：`27/27 passed`。
- `git diff --check`：通过。
- C# 编译及 GUI 自检产物隔离在 `C:\tmp\sg-task7\`；Node bridge 编译临时目录也通过 `TEMP/TMP=C:\tmp\sg-task7\node-temp` 指向 ASCII 路径。没有触碰主工作区 `OOOSplat` 或真实 auth/config/usage/exe。

## 旧版与启动兼容

- Settings 保持原七页和原保存入口；`OpenSettings()` 仍仅在 `DialogResult.OK` 且 `Result != null` 时保存，Cancel/关闭不会写配置。通过概览回调进入设置，保存后再用 GuardApp 当前状态刷新概览。
- 既有安装升级/Windows 开机启动没有自动弹出概览；首次口令创建成功后才显示。托盘右键或双击可由家长主动打开。

## 验证命令/实现范围说明

- C#：独立 PowerShell UTF-8/BOM 脚本 `C:\tmp\sg-task7\run-red.ps1`，从目标 `desktop` 编译绝对源码，输出 `C:\tmp\sg-task7\SoftwareGuard.exe`，随后运行 SelfTest。
- 布局：`C:\tmp\sg-task7\run-dump.ps1`。
- 浏览器桥接与后台：`C:\tmp\sg-task7\run-node-tests.ps1`。
- 本任务仍是控制台布局骨架，不实现 Task8 菜单动作或填满概览数据卡片。

## 审查修复：最小化还原与窗口所有者

独立审查指出，初始 bounds 自检把 `MinimumSize` 赋给了 `ClientSize`，并未验证实际最小外框；从托盘再次打开已最小化的 Overview 也只 `Activate()`，未显式恢复窗口。

- SelfTest 改为设置 `Form.Size = Form.MinimumSize`，再检查实际 Client bounds；也覆盖放大后返回最小外框。
- `OverviewForm.RestoreForActivation()` 先显示隐藏窗口，再将 Minimized 还原为 Normal，最后 Activate。托盘重用 Overview 实例改调该方法。
- 从 Overview 打开设置时将 Overview 设为 dialog owner；没有 Overview 时保持原无 owner `ShowDialog()`。口令验证和 OK/Cancel 保存条件未变。
- SelfTest 新增两个最小化+隐藏恢复检查；Tab 焦点移动在执行按钮 callback 前单独断言，callback 次数和 Config 不变另行断言。

复验前的真实 SelfTest 为 **100 passed, 3 failed**，失败分别暴露窗口还原与焦点断言耦合。实现后隔离编译 `CSC_EXIT=0`；隔离 SelfTest `SELFTEST_EXIT=0`，**104 passed, 0 failed**；bridge contract PASS，background 27/27，`git diff --check` 通过。复审报告对实际最小外框、Restore 行为与 owner 路径检查为 PASS。真实系统 DPI 仍未切换测试，继续仅声明 DPI 等效尺寸验证。
