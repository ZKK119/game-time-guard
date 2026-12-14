# 桌面家庭控制台 UI 重构复审报告

## 用户确认的设计决策

- 用户要求：将设置并入概览、遵循已批准的 A 草图、修复遮挡/不齐/显示不全。
- 用户明确选择「同窗导航」而不是把所有表单堆成长页。
- 视觉参照已批准规格 `docs/superpowers/specs/2026-12-12-family-guard-unified-console-design.md`：浅灰背景、白色卡片、深蓝灰文字、蓝色主操作。

## 实现

- 不再创建独立 `OverviewForm` 主窗体和模态 `SettingsForm` 弹窗。桌面启动、托盘概览和托盘设置现在都由**同一个 `SettingsForm` 家庭控制台窗口**承载。
- 同一窗口中有 1 个概览页 + 原 7 个设置页侧边导航；概览默认页，托盘「设置…」直接选择设置页，不再再开一窗。已有的每页设置控件、保存校验、修改口令、例外日、CSV/桥接等逻辑均复用，不删减功能。
- 窗口改为可调大小（最小外框 940×640），DPI Autoscale；原有页面容器启用滚动；长控件按视口宽度扩展，避免旧固定 548px 内容列挤在宽窗口左边。
- 概览改为响应式双列 `TableLayoutPanel` 卡片（宽度/高度随容器），进程列表随项目数增高但最多显示 10 行并给出汇总提示；不再把长列表塞进单行省略号。
- 保持 A 方案浅色卡片/蓝色主按钮；表格应用统一 `Theme.Grid`，侧边按钮和常用操作统一 `Theme.Button`；保存结果显示在窗口底栏，不用单独弹窗。
- 到时行为页删除三档前台/窗口/运行单选框与“切走就暂停”的旧说明，改为明确显示已确认口径：「目标进程/游戏标签存在即计时；切后台、最小化、键鼠闲置继续；睡眠/关机断档不补记」。保存配置强制 `TimerMode=running`。

## 验收与验证

- 桌面 `--selftest`：**127 passed, 0 failed**。新增检查：单 Form 包含概览+7页、概览双列卡片、最小尺寸下边界、所有页面可切换且有有效滚动视口、时间规则宽度适配、切页不新增 Form。
- 用 Orca Computer Use 启动了**仅使用假配置的隔离 ConsolePreviewScope**，人工查看了真实 WinForms 概览、时间规则页和管控范围页截图。
- 全部 Node：**241 passed, 0 failed**；`bridge-contract` PASS；`e2e-policy` PASS；跨端验收 **10/10**；pytest **1 passed**（有原 AnyIO deprecation warning）。
- `git diff --check` 通过。

## 候选文件

- `C:\tmp\sg-candidate\SoftwareGuard.exe`：273,408 B，SHA256 `b1f82d95a0d95f97362a072c9b2e53452f5debb65277c466fda58b1289323912`；`--selftest` 全绿。
- 扩展端没有新增改动；现有 `dist/game-time-1.9.0.zip` 保持之前构建版本。

## 说明

- `OverviewForm` 类仍保留作旧布局自检/布局 dump 的测试辅助类型，但**GuardApp 运行路径不再实例化它**。运行主界面只有一个家庭控制台窗口，`SettingsForm` 是这个窗口内的表单容器，不会再弹第二个顶层设置窗口。
- 工程所有设置控件仍来自旧固定坐标页面，已加滚动和宽度适配，但真实高 DPI 显示器/不同系统缩放尚未人工测试。
- 尚未 merge master、push 或发布。
