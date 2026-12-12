# Task 2 报告：墙钟区间并集纯函数

## 结果

已实现按 UTC 绝对时间轴计算半开区间 `[start, end)` 并集时长的纯逻辑。重叠、相同及相邻区间只计一次；不同来源的区间统一纳入并集。此实现不做自然日或自然周分桶，跨午夜归属留给后续 Usage task。

## TDD 记录

### RED

在新增 Node oracle 前，从目标工作树运行 `node tests/intervals.test.js`。工作目录与仓库根确认如下：

```text
/c/Users/Kiran/orca/workspaces/学习守护/unified-console
C:/Users/Kiran/orca/workspaces/学习守护/unified-console
```

五个测试均因 `unionMs` 尚未定义失败，确认是预期 RED：

```text
FAIL  重叠区间按并集计算  -> unionMs is not defined
FAIL  完全相同区间只计算一次  -> unionMs is not defined
FAIL  相邻区间连续计算且无重复  -> unionMs is not defined
FAIL  UTC 午夜边界前后按绝对时间区间并集  -> unionMs is not defined
FAIL  不同来源的重叠区间只计算一次  -> unionMs is not defined

0/5 passed
```

### GREEN：Node oracle

在 `tests/intervals.test.js` 中加入独立 `unionMs` oracle（按毫秒端点排序、合并区间），不依赖或冒充 C# 生产实现。最终输出：

```text
PASS  重叠区间按并集计算
PASS  完全相同区间只计算一次
PASS  相邻区间连续计算且无重复
PASS  UTC 午夜边界前后按绝对时间区间并集
PASS  不同来源的重叠区间只计算一次

5/5 passed
```

### 编译与生产 SelfTest

按 `desktop/build.cmd` 中的目标、图标和引用参数调用 .NET Framework 4.8 `csc.exe` 编译 `desktop/Guard.cs`，实际状态：

```text
CSC_EXIT=0
```

运行生成的 `desktop/SoftwareGuard.exe --selftest`：

```text
SELFTEST_EXIT=0
```

`desktop/selftest.log` 的生产 C# `IntervalLedger` 检查：

```text
PASS  区间并集：部分重叠
PASS  区间并集：相同区间重复
PASS  区间并集：相邻区间
PASS  区间并集：UTC 午夜跨日绝对时长
PASS  区间并集：不同来源重叠
```

该文件完整汇总为 `30 passed, 0 failed`（含原有 SelfTest）。

## 文件

- `tests/intervals.test.js`：独立 Node 算法 oracle 与五个边界用例。
- `desktop/Guard.cs`：`UtcInterval` 输入类型、纯函数式 `IntervalLedger.UnionMilliseconds`，以及 SelfTest 对应的五个生产实现检查。

没有新增依赖；未改动旧 bridge contract 或策略 DTO。编译产物和 SelfTest 日志位于 `.gitignore` 规则下，不纳入提交。

## 自审与边界

- C# API 要求端点 `DateTime.Kind == Utc`，拒绝本地时间或未标记时区的值，避免机器本地时区影响计时。
- 区间语义是半开 `[start, end)`；零长度区间不产生用量，结束早于开始时构造区间会抛出 `ArgumentException`。
- 结果单位是整毫秒：内部按 DateTime ticks 合并，再转换为毫秒；不足 1 毫秒的最终余数不计入返回值。Node oracle 与指定样例使用毫秒整数端点。
- 午夜样例验证跨日绝对时长，不决定每日/每周分桶归属；这些规则不在 Task 2 中实现。
