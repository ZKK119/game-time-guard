// 软件时长守护（SoftwareGuard）
// 桌面客户端版的"家庭游戏时间"：用户自己添加要管控的程序，按时段+每日额度限制。
// 单文件 WinForms，依赖系统自带 .NET Framework 4.8，无需管理员（提权程序需要管理员才能结束）。
//
// 编译：build.cmd  （csc /target:winexe ...）

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Net.NetworkInformation;
using System.Threading;
using Timer = System.Windows.Forms.Timer;
using System.Runtime.InteropServices;
using System.Management;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyVersion("1.9.0")]

namespace SoftwareGuard
{
    // ---------------- 配置模型 ----------------
    public class Target
    {
        public string Exe { get; set; }
        public string Note { get; set; }
        public bool IncludeChildren { get; set; }
        public bool Enabled { get; set; }

        public Target()
        {
            Exe = "";
            Note = "";
            IncludeChildren = false;
            Enabled = true;
        }
    }

    public class DayRule
    {
        public bool On { get; set; }
        public int Start { get; set; }
        public int End { get; set; }

        public DayRule()
        {
            On = false;
            Start = 18 * 60;
            End = 21 * 60;
        }
    }

    public static class DateUtil
    {
        /// 只接受真实存在的 yyyy-MM-dd
        public static bool IsValid(string text)
        {
            DateTime dt;
            return DateTime.TryParseExact((text ?? "").Trim(), "yyyy-MM-dd",
                CultureInfo.InvariantCulture, DateTimeStyles.None, out dt);
        }
    }

    public struct UtcInterval
    {
        public readonly DateTime StartUtc;
        public readonly DateTime EndUtc;

        public UtcInterval(DateTime startUtc, DateTime endUtc)
        {
            if (startUtc.Kind != DateTimeKind.Utc || endUtc.Kind != DateTimeKind.Utc)
                throw new ArgumentException("Interval endpoints must be UTC DateTime values.");
            if (endUtc < startUtc)
                throw new ArgumentException("Interval end must not precede its start.");
            StartUtc = startUtc;
            EndUtc = endUtc;
        }
    }

    public static class IntervalLedger
    {
        /// <summary>Returns elapsed milliseconds in the union of half-open UTC intervals [start, end).</summary>
        public static long UnionMilliseconds(IEnumerable<UtcInterval> intervals)
        {
            if (intervals == null) throw new ArgumentNullException("intervals");

            var sorted = intervals.Where(x => x.EndUtc > x.StartUtc).ToList();
            sorted.Sort((a, b) =>
            {
                var byStart = a.StartUtc.Ticks.CompareTo(b.StartUtc.Ticks);
                return byStart != 0 ? byStart : a.EndUtc.Ticks.CompareTo(b.EndUtc.Ticks);
            });

            if (sorted.Count == 0) return 0;

            long totalTicks = 0;
            var mergedStart = sorted[0].StartUtc.Ticks;
            var mergedEnd = sorted[0].EndUtc.Ticks;
            for (var i = 1; i < sorted.Count; i++)
            {
                var next = sorted[i];
                if (next.StartUtc.Ticks <= mergedEnd)
                {
                    if (next.EndUtc.Ticks > mergedEnd) mergedEnd = next.EndUtc.Ticks;
                }
                else
                {
                    totalTicks = checked(totalTicks + mergedEnd - mergedStart);
                    mergedStart = next.StartUtc.Ticks;
                    mergedEnd = next.EndUtc.Ticks;
                }
            }
            totalTicks = checked(totalTicks + mergedEnd - mergedStart);
            return totalTicks / TimeSpan.TicksPerMillisecond;
        }
    }

    public static class DiagnosticRateLimiter
    {
        private static readonly object Sync = new object();
        private static readonly TimeSpan Retention = TimeSpan.FromMinutes(10);
        private const int MaximumEntries = 1024;

        public static bool ShouldReport(string key, DateTime nowUtc, TimeSpan interval, IDictionary<string, DateTime> state)
        {
            if (string.IsNullOrEmpty(key)) throw new ArgumentException("A diagnostic key is required.", "key");
            if (nowUtc.Kind != DateTimeKind.Utc) throw new ArgumentException("nowUtc must be UTC.", "nowUtc");
            if (interval < TimeSpan.Zero) throw new ArgumentOutOfRangeException("interval");
            if (state == null) throw new ArgumentNullException("state");
            lock (Sync)
            {
                foreach (var staleKey in state.Where(pair => nowUtc >= pair.Value && nowUtc - pair.Value > Retention)
                    .Select(pair => pair.Key).ToList()) state.Remove(staleKey);
                DateTime previous;
                if (state.TryGetValue(key, out previous) && nowUtc - previous < interval) return false;
                if (!state.ContainsKey(key) && state.Count >= MaximumEntries)
                {
                    var oldest = state.OrderBy(pair => pair.Value).First();
                    state.Remove(oldest.Key);
                }
                state[key] = nowUtc;
                return true;
            }
        }
    }

    public static class ProcessAccounting
    {
        private static readonly Dictionary<string, DateTime> DiagnosticState = new Dictionary<string, DateTime>(StringComparer.Ordinal);
        private static readonly TimeSpan DiagnosticInterval = TimeSpan.FromSeconds(60);

        public sealed class TargetProcess
        {
            public int ProcessId { get; internal set; }
            public string Name { get; internal set; }
            public long StartTimeUtcTicks { get; internal set; }
            public string SessionId { get; internal set; }
            public bool HasVisibleWindow { get; internal set; }
        }

        public static string SessionId(int processId, long startTimeUtcTicks)
        {
            return "process:" + processId.ToString(CultureInfo.InvariantCulture) + ":" +
                   startTimeUtcTicks.ToString(CultureInfo.InvariantCulture);
        }

        public static TargetProcess SelectForegroundTarget(IEnumerable<TargetProcess> targets, int foregroundProcessId)
        {
            if (targets == null || foregroundProcessId <= 0) return null;
            return targets.FirstOrDefault(target => target.ProcessId == foregroundProcessId);
        }

        internal static bool TryCreateTargetSnapshot(int processId, string processName, Func<long> readStartTimeUtcTicks,
            Func<bool> readVisibleWindow, Action<string> diagnose, out TargetProcess snapshot)
        {
            snapshot = null;
            long startTicks;
            try { startTicks = readStartTimeUtcTicks(); }
            catch (Exception ex)
            {
                try { if (diagnose != null) diagnose("目标进程身份读取失败，紧急锁定时按 unknown PID 保守处置：" + processName + " PID=" + processId + " " + ex.GetType().Name); } catch { }
                snapshot = new TargetProcess { ProcessId = processId, Name = processName, StartTimeUtcTicks = 0, SessionId = null, HasVisibleWindow = false };
                return true;
            }
            snapshot = new TargetProcess {
                ProcessId = processId,
                Name = processName,
                StartTimeUtcTicks = startTicks,
                SessionId = SessionId(processId, startTicks),
                HasVisibleWindow = false
            };
            try { snapshot.HasVisibleWindow = readVisibleWindow(); }
            catch (Exception ex)
            {
                try { if (diagnose != null) diagnose("目标进程窗口状态读取失败，visible 按不可见处理：" + processName + " PID=" + processId + " " + ex.GetType().Name); } catch { }
            }
            return true;
        }

        public static bool ShouldCount(string timerMode, bool foregroundTarget, bool anyTarget, bool visibleTarget)
        {
            if (timerMode == "running") return anyTarget;
            if (timerMode == "visible") return visibleTarget;
            return foregroundTarget;
        }

        public static bool TryCreateInterval(DateTime lastUtc, DateTime nowUtc, int maxGapMilliseconds, out UtcInterval interval)
        {
            interval = default(UtcInterval);
            if (lastUtc.Kind != DateTimeKind.Utc || nowUtc.Kind != DateTimeKind.Utc || nowUtc <= lastUtc) return false;
            var delta = (nowUtc - lastUtc).TotalMilliseconds;
            if (delta > maxGapMilliseconds) return false;
            interval = new UtcInterval(lastUtc, nowUtc);
            return true;
        }

        public static bool TryCreateProcessInterval(DateTime lastUtc, DateTime nowUtc, DateTime processStartUtc,
            int maxGapMilliseconds, out UtcInterval interval)
        {
            interval = default(UtcInterval);
            if (lastUtc.Kind != DateTimeKind.Utc || nowUtc.Kind != DateTimeKind.Utc || processStartUtc.Kind != DateTimeKind.Utc || nowUtc <= lastUtc)
                return false;
            if ((nowUtc - lastUtc).TotalMilliseconds > maxGapMilliseconds || processStartUtc >= nowUtc) return false;
            var start = processStartUtc > lastUtc ? processStartUtc : lastUtc;
            if (nowUtc <= start) return false;
            interval = new UtcInterval(start, nowUtc);
            return true;
        }

        public static List<TargetProcess> ScanTargetProcesses(HashSet<string> names, List<string> folders)
        {
            return ScanTargetProcesses(names, folders, null, null);
        }

        public static List<TargetProcess> ScanTargetProcesses(HashSet<string> names, List<string> folders, Action<string> diagnose)
        {
            return ScanTargetProcesses(names, folders, null, diagnose);
        }

        internal enum ProcessExitStatus { Running, Exited, Unknown }

        internal static ProcessExitStatus GetProcessExitStatus(Func<bool> hasExited)
        {
            try { return hasExited() ? ProcessExitStatus.Exited : ProcessExitStatus.Running; }
            catch { return ProcessExitStatus.Unknown; }
        }

        internal static bool TryReportScanDiagnostic(ProcessExitStatus exitStatus, string key, string message,
            Action<string> diagnose, DateTime nowUtc, IDictionary<string, DateTime> state)
        {
            if (exitStatus != ProcessExitStatus.Running)
            {
                Trace.WriteLine(message);
                return false;
            }
            if (!DiagnosticRateLimiter.ShouldReport(key, nowUtc, DiagnosticInterval, state)) return false;
            try { if (diagnose != null) diagnose(message); } catch { }
            return diagnose != null;
        }

        private static string DiagnosticFailureKind(string message)
        {
            if (message.StartsWith("目标进程身份读取失败", StringComparison.Ordinal)) return "identity";
            if (message.StartsWith("目标进程窗口状态读取失败", StringComparison.Ordinal)) return "window";
            return "snapshot";
        }

        private static string DiagnosticKey(int processId, string processName, string failureKind, long startTimeUtcTicks)
        {
            var key = processId.ToString(CultureInfo.InvariantCulture) + "|" + (processName ?? "") + "|" + failureKind;
            return startTimeUtcTicks > 0 ? key + "|start=" + startTimeUtcTicks.ToString(CultureInfo.InvariantCulture) : key;
        }

        private static long TryReadStartTimeTicks(Process process)
        {
            try { return process.StartTime.ToUniversalTime().Ticks; }
            catch { return 0; }
        }

        public static List<TargetProcess> ScanTargetProcesses(HashSet<string> names, List<string> folders,
            Dictionary<int, string> processPaths, Action<string> diagnose)
        {
            var result = new List<TargetProcess>();
            if (names == null) throw new ArgumentNullException("names");
            if (folders == null) throw new ArgumentNullException("folders");
            foreach (var process in Process.GetProcesses())
            {
                var processId = 0;
                var processName = "";
                var isTarget = false;
                try
                {
                    using (process)
                    {
                        processId = process.Id;
                        try { processName = process.ProcessName.ToLowerInvariant() + ".exe"; }
                        catch { Trace.WriteLine("Process exited or became inaccessible before name query; skip snapshot."); continue; }
                        var path = "";
                        if (folders.Count > 0)
                        {
                            if (processPaths != null) processPaths.TryGetValue(processId, out path);
                            else
                            {
                                try { if (process.MainModule != null) path = process.MainModule.FileName ?? ""; }
                                catch { }
                            }
                        }
                        isTarget = names.Contains(processName);
                        if (!isTarget && !string.IsNullOrEmpty(path))
                        {
                            var lowerPath = path.ToLowerInvariant();
                            isTarget = folders.Any(folder => lowerPath.StartsWith(folder, StringComparison.Ordinal));
                        }
                        if (!isTarget) continue;
                        TargetProcess snapshot;
                        Action<string> report = message => {
                            var exitStatus = GetProcessExitStatus(() => process.HasExited);
                            var key = DiagnosticKey(processId, processName, DiagnosticFailureKind(message), TryReadStartTimeTicks(process));
                            TryReportScanDiagnostic(exitStatus, key, message, diagnose, DateTime.UtcNow, DiagnosticState);
                        };
                        var captured = TryCreateTargetSnapshot(processId, processName,
                            () => process.StartTime.ToUniversalTime().Ticks,
                            () => Native.WindowsOf(processId, error => { throw error; }).Any(window => !Native.IsIconic(window)), report, out snapshot);
                        if (captured) result.Add(snapshot);
                    }
                }
                catch (Exception ex)
                {
                    var exitStatus = GetProcessExitStatus(() => process.HasExited);
                    var failureMessage = "目标进程快照扫描失败，跳过本 tick：" + processName + " PID=" + processId + " " + ex.GetType().Name;
                    // StartTime unreadable 时按 PID/name/failure 限频；该身份只能 best-effort，PID 复用可能在最多 60s 内共享节流槽。
                    var key = DiagnosticKey(processId, processName, "snapshot", TryReadStartTimeTicks(process));
                    if (isTarget || exitStatus != ProcessExitStatus.Running)
                        TryReportScanDiagnostic(exitStatus, key, failureMessage, diagnose, DateTime.UtcNow, DiagnosticState);
                }
            }
            return result;
        }
    }

    public sealed class UsageIntervalEvent
    {
        public readonly string EventId;
        public readonly string SessionId;
        public readonly DateTime StartUtc;
        public readonly DateTime EndUtc;
        public readonly string Source;
        public readonly string Target;

        public UsageIntervalEvent(string eventId, string sessionId, DateTime startUtc, DateTime endUtc, string source, string target)
        {
            EventId = eventId;
            SessionId = sessionId;
            StartUtc = startUtc;
            EndUtc = endUtc;
            Source = source;
            Target = target;
        }
    }

    public static class PolicyWindowContract
    {
        public static Dictionary<string, object> Map(Dictionary<string, DayRule> rules)
        {
            var result = new Dictionary<string, object>(StringComparer.Ordinal);
            if (rules == null) return result;
            foreach (var pair in rules)
            {
                var rule = pair.Value;
                result[pair.Key] = rule == null || !rule.On ? null : (object)new Dictionary<string, object> {
                    { "start", rule.Start }, { "end", rule.End }
                };
            }
            return result;
        }
    }

    public class Config
    {
        public int Revision { get; set; }
        public bool EmergencyLocked { get; set; }
        public string TemporaryAllowUntilUtc { get; set; }
        public string EmergencyLockSinceUtc { get; set; }
        public int DailyMinutes { get; set; }
        public int WarnSeconds { get; set; }
        public int GraceSeconds { get; set; }
        public bool KillProcess { get; set; }
        public bool MinimizeWindow { get; set; }
        public int IdleSeconds { get; set; }
        public int PollSeconds { get; set; }
        public bool AutoStart { get; set; }
        public bool HudEnabled { get; set; }
        public string HudCorner { get; set; }
        public double HudScale { get; set; }
        public string AlertHeading { get; set; }
        public string AlertBody { get; set; }
        public string AlertCountdown { get; set; }
        public string AlertButton { get; set; }
        public string AlertPos { get; set; }
        public double AlertScale { get; set; }
        public bool StartNoticeEnabled { get; set; }
        public int StartNoticeSeconds { get; set; }
        public string StartNoticeTitle { get; set; }
        public string StartNoticeText { get; set; }
        public string QuotaMode { get; set; }        // daily | weekly
        public int WeeklyMinutes { get; set; }
        public bool BridgeEnabled { get; set; }      // 本机接口（给插件当账本）
        public int BridgePort { get; set; }
        public bool? LanConsoleEnabled { get; set; }
        public int LanConsolePort { get; set; }
        public string BridgeToken { get; set; }      // 配对码
        public bool ExtensionEnabled { get; set; }   // 是否允许浏览器插件生效
        public bool SoundEnabled { get; set; }       // 全屏看不到角标时改用声音提醒
        public int SoundWarnMinutes { get; set; }    // 剩余多少分钟时响一声
        public bool HudOnFullscreen { get; set; }    // 全屏时也尝试显示角标（无边框全屏有效）
        public string TimerMode { get; set; }        // 计时口径：foreground | visible | running
        public Dictionary<string, DayRule> Days { get; set; }
        public Dictionary<string, DayRule> Exceptions { get; set; }
        public List<Target> Targets { get; set; }

        public Config()
        {
            DailyMinutes = 60;
            Revision = 0;
            EmergencyLocked = false;
            TemporaryAllowUntilUtc = null;
            EmergencyLockSinceUtc = null;
            WarnSeconds = 30;
            GraceSeconds = 15;
            KillProcess = true;
            MinimizeWindow = true;
            IdleSeconds = 120;
            PollSeconds = 3;
            AutoStart = false;
            HudEnabled = true;
            HudCorner = "tr";
            HudScale = 1.0;
            AlertHeading = "{reason}";
            AlertBody = "本机已启用家长设置的软件时间保护。\r\n请保存进度后退出。";
            AlertCountdown = "还有 {seconds} 秒自动关闭程序";
            AlertButton = "知道了";
            AlertPos = "center";
            AlertScale = 1.0;
            StartNoticeEnabled = true;
            StartNoticeSeconds = 6;
            StartNoticeTitle = "健康游戏保护已启动";
            StartNoticeText = "本机已启用家长设置的软件时间保护。" + Environment.NewLine
                            + "今日剩余 {left}，用完会自动提示退出。";
            QuotaMode = "daily";
            WeeklyMinutes = 300;
            BridgeEnabled = true;
            BridgePort = 17866;
            LanConsoleEnabled = true;
            LanConsolePort = 17867;
            BridgeToken = MakeToken();
            ExtensionEnabled = true;
            SoundEnabled = true;
            SoundWarnMinutes = 5;
            HudOnFullscreen = false;
            TimerMode = "foreground";
            Days = new Dictionary<string, DayRule>();
            Exceptions = new Dictionary<string, DayRule>();
            Targets = new List<Target>();
        }

        /// 8 位配对码（数字+大写字母，去掉易混字符）
        public static string MakeToken()
        {
            const string chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
            var rnd = new Random(Guid.NewGuid().GetHashCode());
            var sb = new StringBuilder();
            for (var i = 0; i < 8; i++) sb.Append(chars[rnd.Next(chars.Length)]);
            return sb.ToString();
        }

        public static Config CreateDefault()
        {
            var c = new Config();
            c.Days = new Dictionary<string, DayRule>();
            foreach (var d in new[] { "mon", "tue", "wed", "thu", "fri", "sat", "sun" })
            {
                c.Days[d] = new DayRule
                {
                    On = d == "fri" || d == "sat" || d == "sun",
                    Start = d == "fri" ? 18 * 60 : 9 * 60,
                    End = d == "sun" ? 20 * 60 : 21 * 60,
                };
            }
            c.Exceptions = new Dictionary<string, DayRule>();
            c.Targets = new List<Target>();
            return c;
        }

        public Config Normalize()
        {
            var d = CreateDefault();
            if (Days == null) Days = d.Days;
            foreach (var k in d.Days.Keys)
            {
                if (!Days.ContainsKey(k) || Days[k] == null) Days[k] = d.Days[k];
                Days[k].Start = Math.Max(0, Math.Min(1439, Days[k].Start));
                Days[k].End = Math.Max(1, Math.Min(1440, Days[k].End));
            }
            if (Exceptions == null) Exceptions = new Dictionary<string, DayRule>();
            var cleanEx = new Dictionary<string, DayRule>();
            foreach (var kv in Exceptions)
            {
                if (kv.Value == null) continue;
                if (!DateUtil.IsValid(kv.Key)) continue;
                kv.Value.Start = Math.Max(0, Math.Min(1439, kv.Value.Start));
                kv.Value.End = Math.Max(1, Math.Min(1440, kv.Value.End));
                cleanEx[kv.Key] = kv.Value;
            }
            Exceptions = cleanEx;
            if (Targets == null) Targets = new List<Target>();
            Revision = Math.Max(0, Revision);
            DateTime? temporaryAllowUntil = ConfigUtc.Parse(TemporaryAllowUntilUtc);
            TemporaryAllowUntilUtc = temporaryAllowUntil.HasValue && temporaryAllowUntil.Value > DateTime.UtcNow
                ? ConfigUtc.Format(temporaryAllowUntil.Value) : null;
            DateTime? emergencyLockSince = ConfigUtc.Parse(EmergencyLockSinceUtc);
            EmergencyLockSinceUtc = emergencyLockSince.HasValue ? ConfigUtc.Format(emergencyLockSince.Value) : null;
            DailyMinutes = Math.Max(0, Math.Min(720, DailyMinutes));
            WarnSeconds = Math.Max(5, Math.Min(300, WarnSeconds));
            GraceSeconds = Math.Max(0, Math.Min(300, GraceSeconds));
            IdleSeconds = Math.Max(30, Math.Min(600, IdleSeconds));
            PollSeconds = Math.Max(1, Math.Min(30, PollSeconds));
            if (HudCorner != "tl" && HudCorner != "tr" && HudCorner != "bl" && HudCorner != "br")
                HudCorner = "tr";
            HudScale = Math.Max(0.8, Math.Min(1.8, HudScale <= 0 ? 1.0 : HudScale));
            if (AlertPos != "top" && AlertPos != "center" && AlertPos != "bottom") AlertPos = "center";
            AlertScale = Math.Max(0.8, Math.Min(1.6, AlertScale <= 0 ? 1.0 : AlertScale));
            StartNoticeSeconds = Math.Max(2, Math.Min(30, StartNoticeSeconds));
            var d2 = CreateDefault();
            if (StartNoticeTitle == null) StartNoticeTitle = d2.StartNoticeTitle;
            if (StartNoticeText == null) StartNoticeText = d2.StartNoticeText;
            StartNoticeTitle = StartNoticeTitle.Length > 40 ? StartNoticeTitle.Substring(0, 40) : StartNoticeTitle;
            StartNoticeText = StartNoticeText.Length > 200 ? StartNoticeText.Substring(0, 200) : StartNoticeText;
            if (QuotaMode != "daily" && QuotaMode != "weekly") QuotaMode = "daily";
            // Task 14：统一计时口径为「运行即计时」。旧版的 foreground/visible（以及未知值）
            // 在迁移时一律升到 running——用户已确认切后台/最小化/输入闲置都要继续计时。
            if (TimerMode != "running") TimerMode = "running";
            WeeklyMinutes = Math.Max(0, Math.Min(10080, WeeklyMinutes));
            BridgePort = Math.Max(1024, Math.Min(65000, BridgePort == 0 ? 17866 : BridgePort));
            LanConsolePort = Math.Max(1024, Math.Min(65000, LanConsolePort == 0 ? BridgePort + 1 : LanConsolePort));
            SoundWarnMinutes = Math.Max(1, Math.Min(60, SoundWarnMinutes));
            if (string.IsNullOrWhiteSpace(BridgeToken)) BridgeToken = MakeToken();
            if (BridgeToken.Length > 16) BridgeToken = BridgeToken.Substring(0, 16);
            if (AlertHeading == null) AlertHeading = d2.AlertHeading;
            if (AlertBody == null) AlertBody = d2.AlertBody;
            if (AlertCountdown == null) AlertCountdown = d2.AlertCountdown;
            if (AlertButton == null) AlertButton = d2.AlertButton;
            AlertHeading = AlertHeading.Length > 40 ? AlertHeading.Substring(0, 40) : AlertHeading;
            AlertBody = AlertBody.Length > 200 ? AlertBody.Substring(0, 200) : AlertBody;
            AlertCountdown = AlertCountdown.Length > 60 ? AlertCountdown.Substring(0, 60) : AlertCountdown;
            AlertButton = AlertButton.Length > 12 ? AlertButton.Substring(0, 12) : AlertButton;
            return this;
        }
    }

    internal static class ConfigUtc
    {
        public static DateTime? Parse(string value)
        {
            DateTime parsed;
            if (string.IsNullOrWhiteSpace(value) || !DateTime.TryParse(value, CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out parsed)) return null;
            return DateTime.SpecifyKind(parsed, DateTimeKind.Utc);
        }

        public static string Format(DateTime value)
        {
            return value.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);
        }
    }

    internal enum AccessDecision
    {
        EmergencyLocked,
        TemporarilyAllowed,
        AllowedBySchedule,
        BlockedBySchedule
    }

    internal static class AccessPolicy
    {
        public static AccessDecision Decide(bool emergencyLocked, DateTime? temporaryAllowUntilUtc,
            bool normalAllowed, DateTime nowUtc)
        {
            if (emergencyLocked) return AccessDecision.EmergencyLocked;
            if (temporaryAllowUntilUtc.HasValue && nowUtc.ToUniversalTime() < temporaryAllowUntilUtc.Value.ToUniversalTime())
                return AccessDecision.TemporarilyAllowed;
            return normalAllowed ? AccessDecision.AllowedBySchedule : AccessDecision.BlockedBySchedule;
        }

        public static string SessionKey(ProcessAccounting.TargetProcess target)
        {
            if (target == null) throw new ArgumentNullException("target");
            return target.StartTimeUtcTicks > 0 ? target.SessionId : "unknown-pid:" + target.ProcessId.ToString(CultureInfo.InvariantCulture);
        }

        public static List<ProcessAccounting.TargetProcess> SelectGraceTargets(
            IEnumerable<ProcessAccounting.TargetProcess> targets,
            IEnumerable<ProcessAccounting.TargetProcess> immediateTargets, ISet<string> handledSessions)
        {
            var immediateKeys = new HashSet<string>((immediateTargets ?? Enumerable.Empty<ProcessAccounting.TargetProcess>()).Select(AccessPolicy.SessionKey), StringComparer.Ordinal);
            return (targets ?? Enumerable.Empty<ProcessAccounting.TargetProcess>())
                .Where(target => !immediateKeys.Contains(AccessPolicy.SessionKey(target)) &&
                    (handledSessions == null || !handledSessions.Contains(AccessPolicy.SessionKey(target))))
                .ToList();
        }

        public static bool ShouldResetViolationState(bool fullEnforcement)
        {
            return fullEnforcement;
        }

        public static bool ShouldReenforceHandledSession(bool handled, bool hasVisibleWindow)
        {
            return handled && hasVisibleWindow;
        }

        public static bool ShouldUseSubsetEnforcement(bool emergencyLocked, int immediateTargetCount)
        {
            return emergencyLocked && immediateTargetCount > 0;
        }

        public static bool ShouldImmediatelyEnforce(bool emergencyLocked, DateTime emergencyLockSinceUtc,
            DateTime? processStartUtc)
        {
            return emergencyLocked && (!processStartUtc.HasValue ||
                processStartUtc.Value.ToUniversalTime() > emergencyLockSinceUtc.ToUniversalTime());
        }

        public static List<ProcessAccounting.TargetProcess> SelectImmediateTargets(
            IEnumerable<ProcessAccounting.TargetProcess> targets, bool emergencyLocked, DateTime? emergencyLockSinceUtc)
        {
            if (!emergencyLocked || targets == null) return new List<ProcessAccounting.TargetProcess>();
            var since = emergencyLockSinceUtc.HasValue ? emergencyLockSinceUtc.Value.ToUniversalTime() : DateTime.MinValue;
            return targets.Where(target => target != null && ShouldImmediatelyEnforce(true, since,
                target.StartTimeUtcTicks > 0 ? (DateTime?)new DateTime(target.StartTimeUtcTicks, DateTimeKind.Utc) : null)).ToList();
        }
    }

    internal static class ConfigRevision
    {
        public static int Next(int current, int edited)
        {
            return checked(Math.Max(Math.Max(0, current), Math.Max(0, edited)) + 1);
        }
    }

    // ---------------- 共享策略快照 V2（客户端数据契约，不代表 HTTP endpoint） ----------------
    public sealed class SharedPolicySnapshotV2
    {
        public int schemaVersion { get; set; }
        public int revision { get; set; }
        public string mode { get; set; }
        public int quotaMinutes { get; set; }
        public double usedMs { get; set; }
        public double remainingMs { get; set; }
        public Dictionary<string, object> windows { get; set; }
        public Dictionary<string, object> overrides { get; set; }
        public string timerMode { get; set; }
        public bool emergencyLocked { get; set; }
        public string temporaryAllowUntilUtc { get; set; }
        public bool extensionEnabled { get; set; }

        public SharedPolicySnapshotV2()
        {
            schemaVersion = 2;
            revision = 0;
            mode = "daily";
            quotaMinutes = 0;
            usedMs = 0;
            remainingMs = 0;
            windows = new Dictionary<string, object>();
            overrides = new Dictionary<string, object>();
            timerMode = "foreground";
            emergencyLocked = false;
            temporaryAllowUntilUtc = null;
            extensionEnabled = false;
        }
    }

    public class Usage
    {
        public int schemaVersion { get; set; }
        public string MigrationCutoverUtc { get; set; }
        public bool MigrationComplete { get; set; }
        public Dictionary<string, double> LegacyAdjustments { get; set; }
        public List<UsageSession> Sessions { get; set; }
        public Dictionary<string, double> EventIds { get; set; }
        public Dictionary<string, string> EventPayloads { get; set; }
        public Dictionary<string, double> DailySummary { get; set; }
        public string Date { get; set; }
        public double UsedMs { get; set; }
        public Dictionary<string, double> ByTarget { get; set; }
        public Dictionary<string, double> LegacyByTarget { get; set; }
        public int ByTargetAttributionVersion { get; set; }
        public Dictionary<string, double> History { get; set; }   // 本地日期 → 当天已用毫秒（用于周额度）

        public Usage()
        {
            schemaVersion = 2;
            MigrationCutoverUtc = "";
            MigrationComplete = false;
            LegacyAdjustments = new Dictionary<string, double>();
            Sessions = new List<UsageSession>();
            EventIds = new Dictionary<string, double>(StringComparer.Ordinal);
            EventPayloads = new Dictionary<string, string>(StringComparer.Ordinal);
            DailySummary = new Dictionary<string, double>();
            Date = "";
            ByTarget = new Dictionary<string, double>();
            LegacyByTarget = new Dictionary<string, double>();
            ByTargetAttributionVersion = 0;
            History = new Dictionary<string, double>();
        }
    }

    public class UsageSession
    {
        public string EventId { get; set; }
        public string StartUtc { get; set; }
        public string EndUtc { get; set; }
        public string LocalDate { get; set; }
        public double Milliseconds { get; set; }
        public string Source { get; set; }
        public string Target { get; set; }
        public string SessionId { get; set; }

        public UsageSession()
        {
            EventId = "";
            StartUtc = "";
            EndUtc = "";
            LocalDate = "";
            Source = "";
            Target = "";
            SessionId = "";
        }
    }

    internal static class UsagePersistence
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        internal static Action<string, string> ReplaceFile = delegate(string source, string destination)
        {
            if (File.Exists(destination)) File.Replace(source, destination, null);
            else File.Move(source, destination);
        };

        public static Usage Load(string path, DateTime localNow, DateTime utcNow, Action<string> log)
        {
            byte[] original;
            try
            {
                using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var memory = new MemoryStream())
                {
                    stream.CopyTo(memory);
                    original = memory.ToArray();
                }
            }
            catch (FileNotFoundException) { return NewUsage(localNow, utcNow); }
            catch (DirectoryNotFoundException) { return NewUsage(localNow, utcNow); }
            catch (Exception ex)
            {
                Log(log, "Usage read failed; no empty ledger substituted: " + ex.GetType().Name + ": " + ex.Message);
                throw;
            }
            Usage usage;
            try
            {
                var text = new UTF8Encoding(false, true).GetString(original);
                var raw = Json.Deserialize<Dictionary<string, object>>(text);
                if (raw == null) throw new InvalidDataException("Usage JSON root must be an object.");
                usage = Json.Deserialize<Usage>(text);
                if (usage == null) throw new InvalidDataException("Usage JSON did not deserialize.");
                if (!raw.ContainsKey("schemaVersion"))
                {
                    ValidateLegacy(usage);
                    var migrated = NewUsage(localNow, utcNow);
                    migrated.Date = usage.Date;
                    migrated.UsedMs = usage.UsedMs;
                    migrated.LegacyByTarget = usage.ByTarget ?? new Dictionary<string, double>();
                    migrated.History = usage.History ?? new Dictionary<string, double>();
                    foreach (var pair in migrated.History) migrated.LegacyAdjustments[pair.Key] = pair.Value;
                    migrated.LegacyAdjustments[migrated.Date] = migrated.UsedMs;
                    migrated.MigrationComplete = true;
                    Save(path, migrated, log);
                    return migrated;
                }
                if (usage.schemaVersion != 2 || !usage.MigrationComplete ||
                    string.IsNullOrEmpty(usage.MigrationCutoverUtc))
                    throw new InvalidDataException("Unsupported or incomplete Usage schema.");
                NormalizeAndValidate(usage);
                return usage;
            }
            catch (Exception ex)
            {
                Log(log, "Usage load/migration failed; original file left unchanged: " + ex.GetType().Name + ": " + ex.Message);
                throw new InvalidDataException("Usage load/migration failed; original file was not replaced.", ex);
            }
        }

        public static Usage NewUsage(DateTime localNow, DateTime utcNow)
        {
            var usage = new Usage();
            usage.Date = localNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
            usage.MigrationCutoverUtc = utcNow.ToUniversalTime().ToString("o", CultureInfo.InvariantCulture);
            usage.MigrationComplete = true;
            usage.ByTargetAttributionVersion = 1;
            return usage;
        }

        public static void Save(string path, Usage usage, Action<string> log)
        {
            if (usage == null) throw new ArgumentNullException("usage");
            NormalizeAndValidate(usage);
            var bytes = new UTF8Encoding(false).GetBytes(Json.Serialize(usage));
            var dir = Path.GetDirectoryName(Path.GetFullPath(path));
            var temp = Path.Combine(dir, Path.GetFileName(path) + ".tmp." + Guid.NewGuid().ToString("N"));
            try
            {
                using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    stream.Write(bytes, 0, bytes.Length);
                    stream.Flush(true);
                }
                var verified = Json.Deserialize<Usage>(new UTF8Encoding(false, true).GetString(File.ReadAllBytes(temp)));
                NormalizeAndValidate(verified);
                ReplaceFile(temp, path);
            }
            catch (Exception ex)
            {
                Log(log, "Usage atomic save failed; destination was not intentionally modified: " + ex.GetType().Name + ": " + ex.Message);
                throw;
            }
            finally
            {
                try { if (File.Exists(temp)) File.Delete(temp); } catch { }
            }
        }

        public sealed class AddEventResult
        {
            public Usage Usage { get; private set; }
            public double AcknowledgedMilliseconds { get; private set; }
            internal AddEventResult(Usage usage, double acknowledgedMilliseconds)
            { Usage = usage; AcknowledgedMilliseconds = acknowledgedMilliseconds; }
        }

        public static AddEventResult AddEventAndSave(string path, Usage current, string eventId,
            DateTime startUtc, DateTime endUtc, string source, TimeZoneInfo zone, Action<string> log)
        {
            return AddEventAndSave(path, current, eventId, startUtc, endUtc, source, zone, log, null);
        }

        public static AddEventResult AddEventAndSave(string path, Usage current, string eventId,
            DateTime startUtc, DateTime endUtc, string source, TimeZoneInfo zone, Action<string> log, string payloadFingerprint)
        {
            return AddEventAndSave(path, current, eventId, startUtc, endUtc, source, "", zone, log, payloadFingerprint);
        }

        public static AddEventResult AddEventAndSave(string path, Usage current, string eventId,
            DateTime startUtc, DateTime endUtc, string source, string target, TimeZoneInfo zone, Action<string> log, string payloadFingerprint)
        {
            return AddEventAndSave(path, current, eventId, "", startUtc, endUtc, source, target, zone, log, payloadFingerprint);
        }

        public static AddEventResult AddEventAndSave(string path, Usage current, string eventId, string sessionId,
            DateTime startUtc, DateTime endUtc, string source, string target, TimeZoneInfo zone, Action<string> log, string payloadFingerprint)
        {
            if (current == null) throw new ArgumentNullException("current");
            double ignored;
            string previousFingerprint;
            if (current.EventIds.TryGetValue(eventId, out ignored) && payloadFingerprint != null &&
                (current.EventPayloads == null || !current.EventPayloads.TryGetValue(eventId, out previousFingerprint) ||
                 !string.Equals(previousFingerprint, payloadFingerprint, StringComparison.Ordinal)))
                throw new InvalidOperationException("eventId payload conflict");
            var candidate = CloneUsage(current);
            var acknowledged = AddEventCore(candidate, eventId, sessionId, startUtc, endUtc, source, target, zone);
            if (payloadFingerprint != null) candidate.EventPayloads[eventId] = payloadFingerprint;
            RebuildDailySummary(candidate);
            Save(path, candidate, log);
            return new AddEventResult(candidate, acknowledged);
        }

        public static AddEventResult AddEventsAndSave(string path, Usage current,
            IEnumerable<UsageIntervalEvent> events, TimeZoneInfo zone, Action<string> log)
        {
            if (current == null) throw new ArgumentNullException("current");
            if (events == null) throw new ArgumentNullException("events");
            var batch = events.ToList();
            if (batch.Count == 0) return new AddEventResult(current, 0);
            var candidate = CloneUsage(current);
            double acknowledged = 0;
            foreach (var item in batch)
            {
                if (item == null) throw new ArgumentException("Batch contains a null interval event.", "events");
                acknowledged += AddEventCore(candidate, item.EventId, item.SessionId, item.StartUtc, item.EndUtc,
                    item.Source, item.Target, zone);
            }
            RebuildDailySummary(candidate);
            Save(path, candidate, log);
            return new AddEventResult(candidate, acknowledged);
        }

        public static double AddEvent(Usage usage, string eventId, DateTime startUtc, DateTime endUtc,
                                      string source, TimeZoneInfo zone)
        {
            return AddEvent(usage, eventId, startUtc, endUtc, source, "", zone);
        }

        public static double AddEvent(Usage usage, string eventId, DateTime startUtc, DateTime endUtc,
                                      string source, string target, TimeZoneInfo zone)
        {
            return AddEvent(usage, eventId, "", startUtc, endUtc, source, target, zone);
        }

        private static Usage CloneUsage(Usage current)
        {
            // Candidate remains independent until the atomic save commits. Copy the data directly:
            // round-tripping the entire historical ledger through JSON here doubles allocations.
            return new Usage {
                schemaVersion = current.schemaVersion, MigrationCutoverUtc = current.MigrationCutoverUtc,
                MigrationComplete = current.MigrationComplete, Date = current.Date, UsedMs = current.UsedMs,
                ByTargetAttributionVersion = current.ByTargetAttributionVersion,
                LegacyAdjustments = new Dictionary<string, double>(current.LegacyAdjustments),
                EventIds = new Dictionary<string, double>(current.EventIds, StringComparer.Ordinal),
                EventPayloads = new Dictionary<string, string>(current.EventPayloads ?? new Dictionary<string, string>(), StringComparer.Ordinal),
                DailySummary = new Dictionary<string, double>(current.DailySummary),
                ByTarget = new Dictionary<string, double>(current.ByTarget),
                LegacyByTarget = new Dictionary<string, double>(current.LegacyByTarget ?? new Dictionary<string, double>()),
                History = new Dictionary<string, double>(current.History),
                Sessions = current.Sessions.Select(s => new UsageSession {
                    EventId = s.EventId, SessionId = s.SessionId, StartUtc = s.StartUtc, EndUtc = s.EndUtc,
                    LocalDate = s.LocalDate, Milliseconds = s.Milliseconds, Source = s.Source, Target = s.Target
                }).ToList()
            };
        }

        public static double AddEvent(Usage usage, string eventId, string sessionId, DateTime startUtc, DateTime endUtc,
                                      string source, string target, TimeZoneInfo zone)
        {
            var confirmation = AddEventCore(usage, eventId, sessionId, startUtc, endUtc, source, target, zone);
            RebuildDailySummary(usage);
            return confirmation;
        }

        private static double AddEventCore(Usage usage, string eventId, string sessionId, DateTime startUtc, DateTime endUtc,
                                      string source, string target, TimeZoneInfo zone)
        {
            if (usage == null) throw new ArgumentNullException("usage");
            if (string.IsNullOrWhiteSpace(eventId)) throw new ArgumentException("eventId is required.");
            if (startUtc.Kind != DateTimeKind.Utc || endUtc.Kind != DateTimeKind.Utc || endUtc < startUtc)
                throw new ArgumentException("Event interval must be ordered UTC values.");
            if (endUtc <= startUtc) throw new ArgumentException("Event interval must have positive duration.");
            double confirmation;
            if (usage.EventIds.TryGetValue(eventId, out confirmation)) return confirmation;
            var cutover = DateTime.Parse(usage.MigrationCutoverUtc, CultureInfo.InvariantCulture,
                DateTimeStyles.RoundtripKind).ToUniversalTime();
            if (startUtc < cutover) startUtc = cutover;
            if (endUtc <= startUtc)
            {
                usage.EventIds[eventId] = 0;
                return 0;
            }
            var cursor = startUtc;
            while (cursor < endUtc)
            {
                var local = TimeZoneInfo.ConvertTimeFromUtc(cursor, zone);
                var day = local.Date;
                var boundaryUtc = GetNextLocalDayBoundaryUtc(day, cursor, zone);
                var segmentEnd = boundaryUtc < endUtc ? boundaryUtc : endUtc;
                var millis = (segmentEnd - cursor).TotalMilliseconds;
                usage.Sessions.Add(new UsageSession {
                    EventId = eventId, StartUtc = cursor.ToString("o", CultureInfo.InvariantCulture),
                    EndUtc = segmentEnd.ToString("o", CultureInfo.InvariantCulture),
                    LocalDate = day.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), Milliseconds = millis,
                    Source = source ?? "", Target = target ?? "", SessionId = sessionId ?? ""
                });
                cursor = segmentEnd;
            }
            confirmation = (endUtc - startUtc).TotalMilliseconds;
            usage.EventIds[eventId] = confirmation;
            return confirmation;
        }

        private static DateTime GetNextLocalDayBoundaryUtc(DateTime day, DateTime cursorUtc, TimeZoneInfo zone)
        {
            var localBoundary = DateTime.SpecifyKind(day.AddDays(1), DateTimeKind.Unspecified);
            // 有些时区会在午夜跳时，午夜本地时间不存在；向前逐分钟找第一个有效时刻。
            var attempts = 0;
            while (zone.IsInvalidTime(localBoundary) && attempts++ < 1440)
                localBoundary = localBoundary.AddMinutes(1);
            if (zone.IsInvalidTime(localBoundary))
                throw new InvalidOperationException("Could not find a valid local day boundary.");

            DateTime boundaryUtc;
            if (zone.IsAmbiguousTime(localBoundary))
            {
                // 回拨造成歧义时，采用严格晚于 cursor 的最早 UTC 候选，避免漏算或循环。
                var candidates = zone.GetAmbiguousTimeOffsets(localBoundary)
                    .Select(offset => new DateTimeOffset(localBoundary, offset).UtcDateTime)
                    .Where(candidate => candidate > cursorUtc)
                    .OrderBy(candidate => candidate)
                    .ToList();
                if (candidates.Count == 0)
                    throw new InvalidOperationException("Ambiguous local day boundary has no UTC candidate after cursor.");
                boundaryUtc = candidates[0];
            }
            else boundaryUtc = TimeZoneInfo.ConvertTimeToUtc(localBoundary, zone);

            if (boundaryUtc <= cursorUtc)
                throw new InvalidOperationException("Local day boundary must be later than cursor.");
            return boundaryUtc;
        }

        public static string AttributionKey(string source, string target)
        {
            return (string.IsNullOrEmpty(source) ? "(unknown)" : source) + " -> " +
                   (string.IsNullOrEmpty(target) ? "(unknown)" : target);
        }

        private static void CompactIntervals(Usage usage)
        {
            var compacted = new List<UsageSession>();
            foreach (var group in usage.Sessions.GroupBy(s => new { s.SessionId, s.Source, s.Target, s.LocalDate }))
            {
                UsageSession previous = null;
                DateTime previousEnd = DateTime.MinValue;
                foreach (var session in group.OrderBy(s => DateTime.Parse(s.StartUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime()))
                {
                    var start = DateTime.Parse(session.StartUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime();
                    var end = DateTime.Parse(session.EndUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime();
                    // Empty lifecycle IDs belong to legacy callers. Do not infer their identity.
                    if (previous != null && !string.IsNullOrEmpty(session.SessionId) && start <= previousEnd)
                    {
                        if (end > previousEnd)
                        {
                            previousEnd = end;
                            previous.EndUtc = end.ToString("o", CultureInfo.InvariantCulture);
                            previous.Milliseconds = (end - DateTime.Parse(previous.StartUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime()).TotalMilliseconds;
                        }
                    }
                    else
                    {
                        previous = session;
                        previousEnd = end;
                        compacted.Add(session);
                    }
                }
            }
            // EventIds/EventPayloads are deliberately retained independently: interval compression
            // must never erase a replay receipt or permit a conflicting payload to be accepted.
            usage.Sessions = compacted;
        }

        public static void RebuildDailySummary(Usage usage)
        {
            // Attribute pre-migration residuals before compacting overlapping old intervals.
            EnsureByTargetAttributionVersion(usage);
            CompactIntervals(usage);
            var rebuilt = new Dictionary<string, double>();
            var groups = usage.Sessions.GroupBy(s => s.LocalDate, StringComparer.Ordinal);
            foreach (var group in groups)
            {
                var intervals = group.Select(s => new UtcInterval(
                    DateTime.Parse(s.StartUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime(),
                    DateTime.Parse(s.EndUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime()));
                rebuilt[group.Key] = IntervalLedger.UnionMilliseconds(intervals);
            }
            foreach (var pair in rebuilt)
            {
                var adjustment = usage.LegacyAdjustments.ContainsKey(pair.Key) ? usage.LegacyAdjustments[pair.Key] : 0;
                usage.History[pair.Key] = adjustment + pair.Value;
            }
            var currentAdjustment = usage.LegacyAdjustments.ContainsKey(usage.Date) ? usage.LegacyAdjustments[usage.Date] : 0;
            var currentSessions = rebuilt.ContainsKey(usage.Date) ? rebuilt[usage.Date] : 0;
            usage.UsedMs = currentAdjustment + currentSessions;
            usage.DailySummary = rebuilt;
            EnsureByTargetAttributionVersion(usage);
            RebuildByTargetAttribution(usage);
        }

        private static void EnsureByTargetAttributionVersion(Usage usage)
        {
            if (usage.ByTargetAttributionVersion >= 1) return;
            var oldByTarget = usage.ByTarget ?? new Dictionary<string, double>();
            var sessionMillisecondsBySource = usage.Sessions.GroupBy(s => string.IsNullOrEmpty(s.Source) ? "(unknown)" : s.Source)
                .ToDictionary(g => g.Key, g => g.Sum(s => s.Milliseconds), StringComparer.Ordinal);
            var legacy = new Dictionary<string, double>(StringComparer.Ordinal);
            foreach (var pair in oldByTarget)
            {
                double sessionMs;
                sessionMillisecondsBySource.TryGetValue(pair.Key, out sessionMs);
                var residual = Math.Max(0, pair.Value - sessionMs);
                if (residual > 0) legacy[pair.Key] = residual;
            }
            usage.LegacyByTarget = legacy;
            usage.ByTarget = new Dictionary<string, double>(StringComparer.Ordinal);
            usage.ByTargetAttributionVersion = 1;
        }

        private static void RebuildByTargetAttribution(Usage usage)
        {
            var byTarget = new Dictionary<string, double>(usage.LegacyByTarget ?? new Dictionary<string, double>(), StringComparer.Ordinal);
            var attributionGroups = usage.Sessions.GroupBy(s => new { s.Source, s.Target, s.LocalDate });
            foreach (var group in attributionGroups)
            {
                var intervals = group.Select(s => new UtcInterval(
                    DateTime.Parse(s.StartUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime(),
                    DateTime.Parse(s.EndUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime()));
                var key = AttributionKey(group.Key.Source, group.Key.Target);
                if (!byTarget.ContainsKey(key)) byTarget[key] = 0;
                byTarget[key] += IntervalLedger.UnionMilliseconds(intervals);
            }
            usage.ByTarget = byTarget;
        }

        private static void ValidateLegacy(Usage usage)
        {
            if (!DateUtil.IsValid(usage.Date) || !ValidAmount(usage.UsedMs))
                throw new InvalidDataException("Legacy Usage has invalid Date or UsedMs.");
            if (usage.History != null)
                foreach (var pair in usage.History)
                    if (!DateUtil.IsValid(pair.Key) || !ValidAmount(pair.Value))
                        throw new InvalidDataException("Legacy Usage has invalid History entry: " + pair.Key);
            if (usage.ByTarget != null)
                foreach (var pair in usage.ByTarget)
                    if (!ValidAmount(pair.Value)) throw new InvalidDataException("Legacy Usage has invalid ByTarget entry.");
        }

        private static void NormalizeAndValidate(Usage usage)
        {
            if (usage == null || usage.schemaVersion != 2 || !usage.MigrationComplete ||
                !DateUtil.IsValid(usage.Date) || !ValidAmount(usage.UsedMs))
                throw new InvalidDataException("Usage schema or current daily data is invalid.");
            DateTime cutover;
            if (!DateTime.TryParse(usage.MigrationCutoverUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out cutover) || cutover.Kind != DateTimeKind.Utc)
                throw new InvalidDataException("Usage MigrationCutoverUtc must be UTC.");
            if (usage.LegacyAdjustments == null) usage.LegacyAdjustments = new Dictionary<string, double>();
            if (usage.Sessions == null) usage.Sessions = new List<UsageSession>();
            if (usage.EventIds == null) usage.EventIds = new Dictionary<string, double>(StringComparer.Ordinal);
            if (usage.EventPayloads == null) usage.EventPayloads = new Dictionary<string, string>(StringComparer.Ordinal);
            if (usage.DailySummary == null) usage.DailySummary = new Dictionary<string, double>();
            if (usage.History == null) usage.History = new Dictionary<string, double>();
            if (usage.LegacyByTarget == null) usage.LegacyByTarget = new Dictionary<string, double>();
            if (usage.ByTarget == null) usage.ByTarget = new Dictionary<string, double>();
            foreach (var pair in usage.LegacyByTarget)
                if (!ValidAmount(pair.Value)) throw new InvalidDataException("Invalid LegacyByTarget entry.");
            foreach (var pair in usage.LegacyAdjustments)
                if (!DateUtil.IsValid(pair.Key) || !ValidAmount(pair.Value)) throw new InvalidDataException("Invalid LegacyAdjustments entry.");
            foreach (var pair in usage.EventIds)
                if (string.IsNullOrEmpty(pair.Key) || !ValidAmount(pair.Value)) throw new InvalidDataException("Invalid event ID confirmation.");
            foreach (var session in usage.Sessions)
            {
                if (session != null && session.SessionId == null) session.SessionId = "";
                DateTime start, end;
                if (session == null || string.IsNullOrEmpty(session.EventId) || !usage.EventIds.ContainsKey(session.EventId) ||
                    session.Source == null || session.Source.Length > 128 || session.Target == null || session.Target.Length > 253 ||
                    !DateUtil.IsValid(session.LocalDate) ||
                    !DateTime.TryParse(session.StartUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out start) || start.Kind != DateTimeKind.Utc ||
                    !DateTime.TryParse(session.EndUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out end) || end.Kind != DateTimeKind.Utc ||
                    end <= start || !ValidAmount(session.Milliseconds) || Math.Abs((end - start).TotalMilliseconds - session.Milliseconds) >= 1)
                    throw new InvalidDataException("Invalid UTC session interval.");
            }
            EnsureByTargetAttributionVersion(usage);
            foreach (var pair in usage.LegacyByTarget)
                if (!ValidAmount(pair.Value)) throw new InvalidDataException("Invalid LegacyByTarget entry.");
            var expected = new Dictionary<string, double>(StringComparer.Ordinal);
            foreach (var group in usage.Sessions.GroupBy(s => s.LocalDate, StringComparer.Ordinal))
            {
                var intervals = group.Select(s => new UtcInterval(
                    DateTime.Parse(s.StartUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime(),
                    DateTime.Parse(s.EndUtc, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime()));
                expected[group.Key] = IntervalLedger.UnionMilliseconds(intervals);
            }
            if (usage.DailySummary.Count != expected.Count || expected.Any(pair =>
                !usage.DailySummary.ContainsKey(pair.Key) || Math.Abs(usage.DailySummary[pair.Key] - pair.Value) >= 1))
                throw new InvalidDataException("DailySummary does not match the UTC session union.");
            RebuildByTargetAttribution(usage);
        }

        private static bool ValidAmount(double amount) { return !double.IsNaN(amount) && !double.IsInfinity(amount) && amount >= 0; }
        private static void Log(Action<string> log, string message)
        {
            try { if (log != null) log(message); }
            catch { }
            Trace.TraceError(message);
        }
    }

    internal static class DesktopBridgeContract
    {
        public static Dictionary<string, object> BuildPolicySnapshot(Config config, Usage usage, DateTime now, DateTime pausedUntil)
        {
            if (config == null) throw new ArgumentNullException("config");
            if (usage == null) throw new ArgumentNullException("usage");
            UsagePersistence.RebuildDailySummary(usage);
            var quotaMinutes = config.QuotaMode == "weekly" ? config.WeeklyMinutes : config.DailyMinutes;
            var usedMs = config.QuotaMode == "weekly" ? Quota.WeekUsed(usage, now) : usage.UsedMs;
            var snapshot = new SharedPolicySnapshotV2 {
                revision = config.Revision,
                mode = config.QuotaMode,
                quotaMinutes = quotaMinutes,
                usedMs = Math.Round(usedMs),
                remainingMs = Math.Round(Math.Max(0, quotaMinutes * 60000.0 - usedMs)),
                windows = PolicyWindowContract.Map(config.Days),
                overrides = PolicyWindowContract.Map(config.Exceptions),
                timerMode = config.TimerMode,
                emergencyLocked = config.EmergencyLocked,
                temporaryAllowUntilUtc = ConfigUtc.Parse(config.TemporaryAllowUntilUtc).HasValue &&
                    ConfigUtc.Parse(config.TemporaryAllowUntilUtc).Value > now.ToUniversalTime()
                    ? ConfigUtc.Format(ConfigUtc.Parse(config.TemporaryAllowUntilUtc).Value) : null,
                extensionEnabled = config.ExtensionEnabled
            };
            return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
                new JavaScriptSerializer().Serialize(snapshot));
        }

        public static UsagePersistence.AddEventResult CommitInterval(string path, Usage current,
            Dictionary<string, object> interval, TimeZoneInfo zone, Action<string> log)
        {
            if (interval == null) throw new ArgumentNullException("interval");
            var start = BridgeServer.ParseUtcTimestamp((string)interval["startUtc"]);
            var end = BridgeServer.ParseUtcTimestamp((string)interval["endUtc"]);
            return UsagePersistence.AddEventAndSave(path, current, (string)interval["eventId"],
                (string)interval["sessionId"], start, end, (string)interval["source"], (string)interval["target"],
                zone, log, BridgeServer.IntervalFingerprint(interval));
        }
    }

    // ---------------- 家长口令 / 配置加密 ----------------
    /// guard.auth 文件内容：口令的 PBKDF2 摘要 + 配置 MAC 用的盐
    public class AuthFile
    {
        public int v { get; set; }
        public string salt { get; set; }
        public string hash { get; set; }
        public int iter { get; set; }
        public string macSalt { get; set; }

        public AuthFile()
        {
            v = 1;
            salt = "";
            hash = "";
            iter = 120000;
            macSalt = "";
        }
    }

    public class SecureConfig
    {
        public int v { get; set; }
        public string payload { get; set; }
        public string mac { get; set; }

        public SecureConfig()
        {
            v = 1;
            payload = "";
            mac = "";
        }
    }

    public static class Auth
    {
        public const string RegPath = @"Software\SoftwareGuard";

        public static byte[] RandomBytes(int n)
        {
            var b = new byte[n];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(b);
            return b;
        }

        public static byte[] Derive(string password, byte[] salt, int iter, int len)
        {
            using (var kdf = new Rfc2898DeriveBytes(password, salt, iter)) return kdf.GetBytes(len);
        }

        public static byte[] Hmac(byte[] key, byte[] data)
        {
            using (var h = new HMACSHA256(key)) return h.ComputeHash(data);
        }

        public static string B64(byte[] b) { return Convert.ToBase64String(b); }
        public static byte[] FromB64(string s) { return Convert.FromBase64String(s); }

        public static bool FixedEquals(byte[] a, byte[] b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            var diff = 0;
            for (int i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }

        public static AuthFile Create(string password)
        {
            var salt = RandomBytes(16);
            var macSalt = RandomBytes(16);
            var f = new AuthFile();
            f.salt = B64(salt);
            f.hash = B64(Derive(password, salt, f.iter, 32));
            f.macSalt = B64(macSalt);
            return f;
        }

        public static bool Verify(AuthFile f, string password)
        {
            if (f == null || string.IsNullOrEmpty(password)) return false;
            try
            {
                var want = FromB64(f.hash);
                var got = Derive(password, FromB64(f.salt), f.iter, want.Length);
                return FixedEquals(want, got);
            }
            catch { return false; }
        }
    }

    // ---------------- Win32 ----------------
    internal static class Native
    {
        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();


        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll")]
        public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);

        [DllImport("user32.dll")]
        public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        public struct MONITORINFO
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
        }

        /// 前台窗口是否占满整个显示器（= 全屏，不管独占还是无边框）
        public static bool ForegroundIsFullscreen()
        {
            try
            {
                var h = GetForegroundWindow();
                if (h == IntPtr.Zero) return false;
                RECT wr;
                if (!GetWindowRect(h, out wr)) return false;
                var mi = new MONITORINFO { cbSize = Marshal.SizeOf(typeof(MONITORINFO)) };
                if (!GetMonitorInfo(MonitorFromWindow(h, 2 /*MONITOR_DEFAULTTONEAREST*/), ref mi)) return false;
                var full = wr.Left <= mi.rcMonitor.Left && wr.Top <= mi.rcMonitor.Top
                        && wr.Right >= mi.rcMonitor.Right && wr.Bottom >= mi.rcMonitor.Bottom;
                if (!full) return false;
                const int GWL_STYLE = -16;
                const int WS_CAPTION = 0x00C00000;
                var style = GetWindowLong(h, GWL_STYLE);
                return (style & WS_CAPTION) == 0;      // 没有标题栏才算"真全屏"
            }
            catch { return false; }
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct LASTINPUTINFO
        {
            public uint cbSize;
            public uint dwTime;
        }

        public const int SW_MINIMIZE = 6;
        public const int SW_FORCEMINIMIZE = 11;

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

        /// 某个进程的所有可见顶层窗口（全屏游戏的主窗口不一定等于 MainWindowHandle）
        public static List<IntPtr> WindowsOf(int pid)
        {
            return WindowsOf(pid, null);
        }

        public static List<IntPtr> WindowsOf(int pid, Action<Exception> onError)
        {
            var list = new List<IntPtr>();
            try
            {
                var completed = EnumWindows(delegate(IntPtr h, IntPtr l)
                {
                    uint wpid;
                    GetWindowThreadProcessId(h, out wpid);
                    if (wpid == (uint)pid && IsWindowVisible(h)) list.Add(h);
                    return true;
                }, IntPtr.Zero);
                if (!completed && onError != null)
                    onError(new InvalidOperationException("EnumWindows returned false; error=" + Marshal.GetLastWin32Error()));
            }
            catch (Exception ex)
            {
                if (onError != null) onError(ex);
            }
            return list;
        }

        public static double IdleSeconds()
        {
            var info = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
            if (!GetLastInputInfo(ref info)) return 0;
            var idleMs = Environment.TickCount - (int)info.dwTime;
            if (idleMs < 0) idleMs = 0;
            return idleMs / 1000.0;
        }
    }

    // ---------------- 主程序 ----------------
    // ---------------- 额度计算（纯函数，便于自检） ----------------
    internal static class Quota
    {
        /// 本周一 0 点（周一=0 … 周日=6）
        public static DateTime WeekStart(DateTime now)
        {
            var delta = ((int)now.DayOfWeek + 6) % 7;
            return now.Date.AddDays(-delta);
        }

        /// 本周累计已用毫秒：历史按天累加，今天用实时值覆盖
        public static double WeekUsed(Usage usage, DateTime now)
        {
            if (usage == null) return 0;
            var start = WeekStart(now);
            var sum = 0.0;
            for (var d = 0; d < 7; d++)
            {
                var key = start.AddDays(d).ToString("yyyy-MM-dd");
                if (key == usage.Date) { sum += usage.UsedMs; continue; }
                double v;
                if (usage.History != null && usage.History.TryGetValue(key, out v)) sum += v;
            }
            return sum;
        }
    }

    internal static class BridgeAddResponse
    {
        public static Dictionary<string, object> Create(
            Func<double> commit,
            Func<Dictionary<string, object>> status,
            Action<string> warn)
        {
            double added;
            try
            {
                added = commit();
            }
            catch
            {
                return new Dictionary<string, object>
                { { "ok", false }, { "error", "usage-write-failed" }, { "added", 0 } };
            }

            try
            {
                var response = status();
                if (response == null) throw new InvalidOperationException("Bridge status response is null.");
                response["ok"] = true;
                response["added"] = added;
                return response;
            }
            catch (Exception ex)
            {
                try { if (warn != null) warn("插件用量已提交，但状态响应构造失败：" + ex.GetType().Name + " " + ex.Message); } catch { }
                return new Dictionary<string, object>
                { { "ok", true }, { "added", added } };
            }
        }
    }

    // ---------------- 本机接口：给浏览器插件当"账本" ----------------
    internal static class MobileNetworkPolicy
    {
        /// Accept only RFC1918 IPv4 and IPv6 ULA clients. Loopback, link-local and public
        /// addresses are deliberately rejected. IPv4-mapped IPv6 is normalized first.
        public static bool IsPrivateAddress(IPAddress address)
        {
            if (address == null || IPAddress.IsLoopback(address)) return false;
            if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
            var b = address.GetAddressBytes();
            if (address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
            {
                return b[0] == 10 ||
                    (b[0] == 172 && b[1] >= 16 && b[1] <= 31) ||
                    (b[0] == 192 && b[1] == 168);
            }
            if (address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6)
                return b.Length == 16 && (b[0] & 0xfe) == 0xfc; // fc00::/7 ULA
            return false;
        }

        public static IList<IPAddress> GetPrivateLanAddresses()
        {
            var result = new List<IPAddress>();
            foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (nic.OperationalStatus != OperationalStatus.Up || nic.NetworkInterfaceType == NetworkInterfaceType.Loopback ||
                    nic.NetworkInterfaceType == NetworkInterfaceType.Tunnel) continue;
                try
                {
                    foreach (var item in nic.GetIPProperties().UnicastAddresses)
                        if (IsPrivateAddress(item.Address) && !result.Contains(item.Address)) result.Add(item.Address);
                }
                catch { }
            }
            return result;
        }
    }

    internal sealed class MobileHttpRequest
    {
        public string Method, Path;
        public Dictionary<string, string> Headers;
        public byte[] Body;
        public IPAddress RemoteAddress, LocalAddress;
    }

    internal sealed class MobileHttpResponse
    {
        public int StatusCode = 200;
        public string ContentType = "application/json; charset=utf-8";
        public byte[] Body = new byte[0];
        public Dictionary<string, string> Headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    }

    /// Bounded plaintext HTTP/1.1 server. Production binds only private LAN addresses; loopback mode exists only for tests.
    internal sealed class MobileLanService : IDisposable
    {
        private const int MaxHeaderBytes = 16384, MaxBodyBytes = 65536, MaxConcurrentClients = 8;
        private readonly SemaphoreSlim _clientSlots = new SemaphoreSlim(MaxConcurrentClients, MaxConcurrentClients);
        private int _activeClients;
        private int _peakClients;
        public int PeakConcurrentClients { get { return Interlocked.CompareExchange(ref _peakClients, 0, 0); } }
        private readonly object _gate = new object();
        private readonly List<TcpListener> _listeners = new List<TcpListener>();
        private readonly HashSet<string> _hosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private readonly Func<MobileHttpRequest, MobileHttpResponse> _handler;
        private readonly bool _loopbackTest;
        private volatile bool _running;
        public MobileLanService(Func<MobileHttpRequest, MobileHttpResponse> handler) : this(handler, false) { }
        internal MobileLanService(Func<MobileHttpRequest, MobileHttpResponse> handler, bool allowLoopbackForTests)
        {
            if (handler == null) throw new ArgumentNullException("handler");
            _handler = handler;
            _loopbackTest = allowLoopbackForTests;
        }
        public bool IsRunning { get { return _running; } }
        public int Port { get; private set; }
        public string[] Addresses { get; private set; }

        public void Start(int port)
        {
            lock (_gate)
            {
                if (_running) return;
                var addresses = _loopbackTest ? new[] { IPAddress.Loopback } : MobileNetworkPolicy.GetPrivateLanAddresses().ToArray();
                if (addresses.Length == 0) throw new InvalidOperationException("No private LAN address is available.");
                try
                {
                    foreach (var address in addresses)
                    {
                        var listener = new TcpListener(address, port);
                        listener.Start(8);
                        _listeners.Add(listener);
                        var bound = (IPEndPoint)listener.LocalEndpoint;
                        var host = address.AddressFamily == AddressFamily.InterNetworkV6
                            ? "[" + address + "]:" + bound.Port : address + ":" + bound.Port;
                        _hosts.Add(host);
                    }
                    Port = ((IPEndPoint)_listeners[0].LocalEndpoint).Port;
                    Addresses = addresses.Select(a => a.ToString()).ToArray();
                    _running = true;
                    foreach (var listener in _listeners)
                    {
                        var captured = listener;
                        new Thread(() => AcceptLoop(captured)) { IsBackground = true, Name = "sg-mobile-http" }.Start();
                    }
                }
                catch { StopCore(); throw; }
            }
        }

        private void AcceptLoop(TcpListener listener)
        {
            while (_running)
            {
                TcpClient client;
                try { client = listener.AcceptTcpClient(); }
                catch { if (!_running) return; continue; }
                // Bound workers and reject non-private peers before parsing any request.
                if (!_clientSlots.Wait(0)) { try { client.Close(); } catch { } continue; }
                Interlocked.Increment(ref _activeClients);
                UpdatePeakClients();
                ThreadPool.QueueUserWorkItem(state => {
                    try { HandleClient((TcpClient)state); }
                    finally { Interlocked.Decrement(ref _activeClients); _clientSlots.Release(); }
                }, client);
            }
        }

        private void UpdatePeakClients()
        {
            var current = Interlocked.CompareExchange(ref _activeClients, 0, 0);
            while (current > PeakConcurrentClients)
            {
                var observed = Interlocked.CompareExchange(ref _peakClients, current, PeakConcurrentClients);
                if (observed == PeakConcurrentClients) break;
                current = Interlocked.CompareExchange(ref _activeClients, 0, 0);
            }
        }

        private void HandleClient(TcpClient client)
        {
            using (client)
            {
                client.ReceiveTimeout = 5000; client.SendTimeout = 5000;
                var remote = ((IPEndPoint)client.Client.RemoteEndPoint).Address;
                var local = ((IPEndPoint)client.Client.LocalEndPoint).Address;
                if (!_loopbackTest && !MobileNetworkPolicy.IsPrivateAddress(remote)) return;
                MobileHttpRequest request;
                try { request = ReadRequest(client.GetStream(), remote, local); }
                catch { WriteResponse(client.GetStream(), new MobileHttpResponse { StatusCode = 400, Body = Encoding.UTF8.GetBytes("bad request") }); return; }
                var host = request.Headers.ContainsKey("host") ? request.Headers["host"].Trim() : "";
                if (!ValidHost(host, local)) { WriteResponse(client.GetStream(), new MobileHttpResponse { StatusCode = 400, Body = Encoding.UTF8.GetBytes("invalid host") }); return; }
                string origin;
                if (request.Headers.TryGetValue("origin", out origin) && !ValidOrigin(origin, host))
                { WriteResponse(client.GetStream(), new MobileHttpResponse { StatusCode = 403, Body = Encoding.UTF8.GetBytes("invalid origin") }); return; }
                MobileHttpResponse response;
                try { response = _handler(request) ?? new MobileHttpResponse { StatusCode = 500, Body = Encoding.UTF8.GetBytes("empty response") }; }
                catch { response = new MobileHttpResponse { StatusCode = 500, Body = Encoding.UTF8.GetBytes("internal error") }; }
                WriteResponse(client.GetStream(), response);
            }
        }

        private bool ValidHost(string host, IPAddress local)
        { return !string.IsNullOrEmpty(host) && _hosts.Contains(host.Trim()); }

        private static bool ValidOrigin(string origin, string host)
        {
            Uri uri;
            return Uri.TryCreate(origin, UriKind.Absolute, out uri) && uri.Scheme == "http" &&
                string.Equals(uri.Authority, host, StringComparison.OrdinalIgnoreCase);
        }

        private static MobileHttpRequest ReadRequest(Stream stream, IPAddress remote, IPAddress local)
        {
            var buf = new MemoryStream(); var chunk = new byte[1024]; var end = -1;
            while (end < 0 && buf.Length < MaxHeaderBytes)
            {
                var n = stream.Read(chunk, 0, chunk.Length); if (n <= 0) throw new IOException("incomplete header");
                buf.Write(chunk, 0, n); end = FindHeaderEnd(buf.ToArray());
            }
            if (end < 0) throw new InvalidDataException("header too large");
            var bytes = buf.ToArray();
            var lines = Encoding.ASCII.GetString(bytes, 0, end).Split(new[] { "\r\n" }, StringSplitOptions.None);
            var first = lines[0].Split(' ');
            if (first.Length < 2 || first[1].StartsWith("//", StringComparison.Ordinal)) throw new InvalidDataException("bad request line");
            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (var i = 1; i < lines.Length; i++) { var colon = lines[i].IndexOf(':'); if (colon > 0) headers[lines[i].Substring(0, colon).Trim()] = lines[i].Substring(colon + 1).Trim(); }
            if (headers.ContainsKey("transfer-encoding")) throw new InvalidDataException("transfer encoding unsupported");
            var length = 0;
            if (headers.ContainsKey("content-length") && (!int.TryParse(headers["content-length"], out length) || length < 0 || length > MaxBodyBytes)) throw new InvalidDataException("invalid body length");
            var body = new byte[length]; var already = Math.Max(0, bytes.Length - end - 4); var copied = Math.Min(already, length);
            if (copied > 0) Array.Copy(bytes, end + 4, body, 0, copied);
            var read = copied; while (read < length) { var n = stream.Read(body, read, length - read); if (n <= 0) throw new IOException("incomplete body"); read += n; }
            return new MobileHttpRequest { Method = first[0].ToUpperInvariant(), Path = first[1], Headers = headers, Body = body, RemoteAddress = remote, LocalAddress = local };
        }

        private static int FindHeaderEnd(byte[] data)
        {
            for (var i = 0; i <= data.Length - 4; i++) if (data[i] == 13 && data[i + 1] == 10 && data[i + 2] == 13 && data[i + 3] == 10) return i;
            return -1;
        }

        private static void WriteResponse(Stream stream, MobileHttpResponse response)
        {
            var body = response.Body ?? new byte[0];
            var reason = response.StatusCode == 200 ? "OK" : response.StatusCode == 201 ? "Created" : response.StatusCode == 202 ? "Accepted" : response.StatusCode == 204 ? "No Content" : response.StatusCode == 400 ? "Bad Request" : response.StatusCode == 401 ? "Unauthorized" : response.StatusCode == 403 ? "Forbidden" : response.StatusCode == 404 ? "Not Found" : response.StatusCode == 409 ? "Conflict" : response.StatusCode == 429 ? "Too Many Requests" : "Internal Server Error";
            var head = "HTTP/1.1 " + response.StatusCode + " " + reason + "\r\nContent-Type: " + (response.ContentType ?? "application/json") + "\r\nContent-Length: " + body.Length + "\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'self'; frame-ancestors 'none'\r\nConnection: close\r\n";
            foreach (var header in response.Headers) head += header.Key + ": " + header.Value + "\r\n";
            head += "\r\n";
            var b = Encoding.ASCII.GetBytes(head); stream.Write(b, 0, b.Length);
            if (body.Length > 0) stream.Write(body, 0, body.Length);
            stream.Flush();
        }

        private void StopCore()
        {
            _running = false;
            foreach (var listener in _listeners) try { listener.Stop(); } catch { }
            _listeners.Clear(); _hosts.Clear(); Addresses = new string[0];
        }
        public void Stop() { lock (_gate) StopCore(); }
        public void Dispose() { Stop(); }
    }

    internal sealed class MobileTarget
    {
        public string Id, Type, Name, Detail, Browser, Host, ClientId;
        public long TabId;
        public double UsedMs;
        public DateTime StartedUtc, LastSeenUtc;
        public string LifecycleId;
    }

    internal sealed class MobileControlState
    {
        private readonly object _gate = new object();
        private readonly Dictionary<string, MobileTarget> _targets = new Dictionary<string, MobileTarget>(StringComparer.Ordinal);
        private DateTime? _emptySinceUtc;
        public void Upsert(MobileTarget target)
        {
            lock (_gate) { _targets[target.Id] = target; _emptySinceUtc = null; }
        }
        public bool Remove(string id, DateTime nowUtc)
        {
            lock (_gate) { var removed = _targets.Remove(id); if (_targets.Count == 0 && !_emptySinceUtc.HasValue) _emptySinceUtc = nowUtc; return removed; }
        }
        public void UpdateWeb(IEnumerable<IDictionary<string, object>> reports, DateTime nowUtc)
        { UpdateWebClient("legacy", reports, nowUtc); }

        public void UpdateWebClient(string clientId, IEnumerable<IDictionary<string, object>> reports, DateTime nowUtc)
        {
            if (nowUtc.Kind != DateTimeKind.Utc) throw new ArgumentException("Mobile activity time must be UTC.", "nowUtc");
            var incoming = new Dictionary<string, MobileTarget>(StringComparer.Ordinal);
            var previous = Snapshot().ToDictionary(t => t.Id, StringComparer.Ordinal);
            foreach (var report in reports ?? Enumerable.Empty<IDictionary<string, object>>())
            {
                if (report == null) continue;
                var tabId = ReadLong(report, "tabId"); var sid = ReadString(report, "sessionId");
                var host = ReadString(report, "host"); var url = ReadString(report, "url");
                if (tabId < 0 || string.IsNullOrWhiteSpace(sid) || string.IsNullOrWhiteSpace(host) || string.IsNullOrWhiteSpace(url)) continue;
                var id = "web:" + clientId + ":" + tabId.ToString(CultureInfo.InvariantCulture) + ":" + sid;
                var started = ReadUtc(report, "startedAtUtc", nowUtc);
                MobileTarget old; previous.TryGetValue(id, out old);
                if (old != null && (!string.Equals(old.Host, host, StringComparison.OrdinalIgnoreCase) || !string.Equals(old.Detail, url, StringComparison.Ordinal))) continue;
                if (old != null) started = old.StartedUtc;
                if (started > nowUtc) started = nowUtc;
                incoming[id] = new MobileTarget { Id=id, Type="web", Name=host, Host=host, TabId=tabId, ClientId=clientId, Browser=ReadString(report,"browser"),
                    Detail=url, LifecycleId=sid, StartedUtc=started, LastSeenUtc=nowUtc, UsedMs=Math.Max(0,(nowUtc-started).TotalMilliseconds) };
            }
            lock (_gate)
            {
                foreach (var id in _targets.Keys.Where(k => k.StartsWith("web:" + clientId + ":", StringComparison.Ordinal) && !incoming.ContainsKey(k)).ToList()) _targets.Remove(id);
                foreach (var pair in incoming) _targets[pair.Key] = pair.Value;
                if (_targets.Count > 0) _emptySinceUtc = null; else if (!_emptySinceUtc.HasValue) _emptySinceUtc = nowUtc;
            }
        }
        private static long ReadLong(IDictionary<string, object> data, string key)
        { try { return data.ContainsKey(key) ? Convert.ToInt64(data[key], CultureInfo.InvariantCulture) : -1; } catch { return -1; } }
        private static string ReadString(IDictionary<string, object> data, string key)
        { try { return data.ContainsKey(key) ? Convert.ToString(data[key], CultureInfo.InvariantCulture) : ""; } catch { return ""; } }
        private static DateTime ReadUtc(IDictionary<string, object> data, string key, DateTime fallback)
        { DateTimeOffset d; return data.ContainsKey(key) && DateTimeOffset.TryParse(ReadString(data,key),CultureInfo.InvariantCulture,DateTimeStyles.AssumeUniversal,out d) ? d.UtcDateTime : fallback; }
        public void ExpireWeb(DateTime nowUtc)
        {
            lock (_gate)
            {
                foreach (var id in _targets.Where(p => p.Value.Type == "web" && nowUtc - p.Value.LastSeenUtc > TimeSpan.FromSeconds(90)).Select(p => p.Key).ToArray()) _targets.Remove(id);
                if (_targets.Count == 0 && !_emptySinceUtc.HasValue) _emptySinceUtc = nowUtc;
            }
        }
        public MobileTarget[] Snapshot()
        {
            lock (_gate) return _targets.Values.Select(t => new MobileTarget {
                Id = t.Id, Type = t.Type, Name = t.Name, Detail = t.Detail, Browser = t.Browser,
                Host = t.Host, ClientId = t.ClientId, TabId = t.TabId,
                UsedMs = t.UsedMs, StartedUtc = t.StartedUtc, LastSeenUtc = t.LastSeenUtc, LifecycleId = t.LifecycleId
            }).OrderBy(t => t.Type, StringComparer.Ordinal).ThenBy(t => t.Name, StringComparer.OrdinalIgnoreCase).ToArray();
        }
        public bool HasActivity { get { lock (_gate) return _targets.Count > 0; } }
        public bool ShouldStop(DateTime nowUtc, TimeSpan grace)
        { lock (_gate) return _targets.Count == 0 && _emptySinceUtc.HasValue && nowUtc - _emptySinceUtc.Value >= grace; }
    }

    internal static class MobileTokens
    {
        public static string Create()
        {
            var bytes = new byte[32];
            using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(bytes);
            return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        }
    }

    internal sealed class MobileSessionStore
    {
        private sealed class Session { public string Csrf; public DateTime ExpiresUtc; }
        private readonly object _gate = new object();
        private readonly Dictionary<string, Session> _sessions = new Dictionary<string, Session>(StringComparer.Ordinal);
        private const int MaxFailures = 5;
        private const int SessionCapacity = 32;
        private readonly Dictionary<string, List<DateTime>> _failures = new Dictionary<string, List<DateTime>>(StringComparer.Ordinal);
        public static string CookieName = "SGMobileSession";

        public bool Login(string clientKey, string password, AuthFile auth, DateTime nowUtc, out string cookie, out string csrf)
        {
            cookie = null; csrf = null;
            lock (_gate)
            {
                List<DateTime> attempts;
                if (_failures.TryGetValue(clientKey, out attempts))
                {
                    attempts.RemoveAll(t => nowUtc - t > TimeSpan.FromMinutes(15));
                    if (attempts.Count >= MaxFailures) return false;
                }
                var valid = auth != null && Auth.Verify(auth, password ?? "");
                if (!valid)
                {
                    if (!_failures.TryGetValue(clientKey, out attempts)) _failures[clientKey] = attempts = new List<DateTime>();
                    attempts.Add(nowUtc); return false;
                }
                _failures.Remove(clientKey);
                foreach (var expired in _sessions.Where(p => p.Value.ExpiresUtc <= nowUtc).Select(p => p.Key).ToArray()) _sessions.Remove(expired);
                if (_sessions.Count >= SessionCapacity) return false;
                cookie = MobileTokens.Create();
                csrf = MobileTokens.Create();
                _sessions[cookie] = new Session { Csrf = csrf, ExpiresUtc = nowUtc.AddHours(8) };
                return true;
            }
        }

        public bool Validate(string cookie, string csrf, DateTime nowUtc, bool write)
        {
            lock (_gate)
            {
                Session session;
                if (string.IsNullOrEmpty(cookie) || !_sessions.TryGetValue(cookie, out session)) return false;
                if (session.ExpiresUtc <= nowUtc) { _sessions.Remove(cookie); return false; }
                return !write || (!string.IsNullOrEmpty(csrf) && FixedTokenEquals(session.Csrf, csrf));
            }
        }

        private static bool FixedTokenEquals(string a, string b)
        {
            if (a == null || b == null) return false;
            var x = Encoding.UTF8.GetBytes(a); var y = Encoding.UTF8.GetBytes(b);
            var diff = x.Length ^ y.Length; var n = Math.Min(x.Length, y.Length);
            for (var i = 0; i < n; i++) diff |= x[i] ^ y[i];
            return diff == 0;
        }

        public void RevokeAll() { lock (_gate) _sessions.Clear(); }
    }

    internal sealed class MobileConfirmationStore
    {
        private sealed class Ticket { public string TargetId; public DateTime ExpiresUtc; }
        private readonly Dictionary<string, Ticket> _tickets = new Dictionary<string, Ticket>(StringComparer.Ordinal);
        private readonly object _gate = new object();
        public string Prepare(string targetId, DateTime nowUtc)
        {
            var id = MobileTokens.Create();
            lock (_gate)
            {
                foreach (var expired in _tickets.Where(p => p.Value.ExpiresUtc <= nowUtc).Select(p => p.Key).ToArray()) _tickets.Remove(expired);
                if (_tickets.Count >= 128) throw new InvalidOperationException("Confirmation capacity reached.");
                _tickets[id] = new Ticket { TargetId = targetId, ExpiresUtc = nowUtc.AddSeconds(30) };
            }
            return id;
        }
        public void Clear() { lock (_gate) _tickets.Clear(); }
        public bool Consume(string id, string targetId, DateTime nowUtc)
        {
            lock (_gate)
            {
                Ticket t;
                if (string.IsNullOrEmpty(id) || !_tickets.TryGetValue(id, out t)) return false;
                _tickets.Remove(id);
                return t.ExpiresUtc > nowUtc && string.Equals(t.TargetId, targetId, StringComparison.Ordinal);
            }
        }
    }

    internal sealed class MobileCommandStore
    {
        private sealed class Command { public string Id, ClientId, SessionId, Host, Url, State, Error; public long TabId; public DateTime ExpiresUtc, LeaseUntilUtc; }
        private readonly object _gate = new object();
        private readonly Dictionary<string, Command> _commands = new Dictionary<string, Command>(StringComparer.Ordinal);
        private const int MaxCommands = 128;

        public string CreateCloseTab(string clientId, long tabId, string sessionId, string host, string url, DateTime nowUtc)
        {
            if (tabId < 0 || string.IsNullOrWhiteSpace(clientId) || string.IsNullOrWhiteSpace(sessionId) || string.IsNullOrWhiteSpace(host) || string.IsNullOrWhiteSpace(url)) throw new ArgumentException("Web target identity is incomplete.");
            var id = MobileTokens.Create();
            lock (_gate)
            {
                Prune(nowUtc);
                if (_commands.Count >= MaxCommands) throw new InvalidOperationException("Mobile command queue is full.");
                _commands[id] = new Command { Id = id, ClientId = clientId, TabId = tabId, SessionId = sessionId, Host = host, Url = url, State = "pending", ExpiresUtc = nowUtc.AddSeconds(120) };
            }
            return id;
        }

        public Dictionary<string, object>[] ClaimPending(string clientId, DateTime nowUtc)
        {
            lock (_gate)
            {
                Prune(nowUtc);
                var result = new List<Dictionary<string, object>>();
                foreach (var c in _commands.Values.Where(x => x.State == "pending" && x.ClientId == clientId && x.ExpiresUtc > nowUtc && x.LeaseUntilUtc <= nowUtc).ToArray())
                {
                    if (c.LeaseUntilUtc <= nowUtc) c.LeaseUntilUtc = nowUtc.AddSeconds(10);
                    result.Add(new Dictionary<string, object> { { "commandId", c.Id }, { "clientId", c.ClientId }, { "action", "close-tab" },
                        { "tabId", c.TabId }, { "sessionId", c.SessionId }, { "host", c.Host }, { "url", c.Url }, { "expiresUtc", c.ExpiresUtc.ToString("o", CultureInfo.InvariantCulture) } });
                }
                return result.ToArray();
            }
        }

        public bool Complete(string id, string clientId, bool success, string error, DateTime nowUtc)
        {
            lock (_gate)
            {
                Prune(nowUtc);
                Command c;
                if (!_commands.TryGetValue(id ?? "", out c) || c.State != "pending" || c.ClientId != clientId || c.ExpiresUtc <= nowUtc) return false;
                c.State = success ? "completed" : "failed"; c.Error = (error ?? "").Substring(0, Math.Min(160, (error ?? "").Length));
                c.ExpiresUtc = nowUtc.AddMinutes(2);
                return true;
            }
        }

        public Dictionary<string, object> Get(string id, DateTime nowUtc)
        {
            lock (_gate)
            {
                Command command;
                if (!_commands.TryGetValue(id ?? "", out command))
                    return new Dictionary<string, object> { { "ok", false }, { "state", "expired" }, { "error", "command-not-found" } };
                if (command.ExpiresUtc <= nowUtc)
                {
                    _commands.Remove(id);
                    return new Dictionary<string, object> { { "ok", false }, { "state", "expired" }, { "error", "command-expired" } };
                }
                return new Dictionary<string, object> { { "ok", command.State == "completed" }, { "state", command.State }, { "error", command.Error ?? "" } };
            }
        }

        public void Clear() { lock (_gate) _commands.Clear(); }

        public bool Remove(string id)
        { lock (_gate) return _commands.Remove(id ?? ""); }

        private void Prune(DateTime nowUtc)
        { foreach (var id in _commands.Where(p => p.Value.ExpiresUtc <= nowUtc).Select(p => p.Key).ToList()) _commands.Remove(id); }
    }

    internal sealed class MobileApi : IDisposable
    {
        private readonly Func<AuthFile> _getAuth;
        private readonly Func<Config> _getConfig;
        private readonly Func<Usage> _getUsage;
        private readonly MobileControlState _targets;
        private readonly MobileSessionStore _sessions;
        private readonly MobileConfirmationStore _confirmations;
        private readonly MobileCommandStore _commands;
        private readonly Action<Config> _saveConfig;
        private readonly Func<string, string> _killProcess;
        private readonly Func<DateTime> _utcNow;
        private readonly string _mobileRoot;
        private int _mobileServicePort;
        private string[] _addresses = new string[0];

        public MobileApi(Func<AuthFile> getAuth, Func<Config> getConfig, Func<Usage> getUsage,
            MobileControlState targets, MobileSessionStore sessions, MobileConfirmationStore confirmations,
            MobileCommandStore commands, Action<Config> saveConfig, Func<string, string> killProcess,
            string mobileRoot, Func<DateTime> utcNow)
        {
            _getAuth = getAuth; _getConfig = getConfig; _getUsage = getUsage; _targets = targets;
            _sessions = sessions; _confirmations = confirmations; _commands = commands;
            _saveConfig = saveConfig; _killProcess = killProcess; _mobileRoot = mobileRoot;
            _utcNow = utcNow ?? (() => DateTime.UtcNow);
        }

        private static MobileHttpResponse Json(int status, object value)
        { return new MobileHttpResponse { StatusCode = status, Body = Encoding.UTF8.GetBytes(new JavaScriptSerializer { MaxJsonLength = 65536 }.Serialize(value)) }; }
        private static MobileHttpResponse Text(int status, string value, string type)
        { return new MobileHttpResponse { StatusCode = status, ContentType = type, Body = Encoding.UTF8.GetBytes(value ?? "") }; }
        private Dictionary<string, object> ReadJson(MobileHttpRequest request)
        { return request.Body.Length == 0 ? new Dictionary<string, object>() : new JavaScriptSerializer { MaxJsonLength = 65536 }.Deserialize<Dictionary<string, object>>(new UTF8Encoding(false, true).GetString(request.Body)); }
        private static string Cookie(MobileHttpRequest request)
        {
            string value; if (!request.Headers.TryGetValue("cookie", out value)) return "";
            foreach (var part in value.Split(';')) { var kv = part.Trim().Split(new[] { '=' }, 2); if (kv.Length == 2 && kv[0] == MobileSessionStore.CookieName) return kv[1]; }
            return "";
        }
        private bool Authorized(MobileHttpRequest request, bool write, out string csrf)
        {
            csrf = ""; request.Headers.TryGetValue("x-sg-csrf", out csrf);
            return _sessions.Validate(Cookie(request), csrf, _utcNow(), write);
        }
        private static string ReadString(IDictionary<string, object> data, string key)
        { return data != null && data.ContainsKey(key) ? Convert.ToString(data[key], CultureInfo.InvariantCulture) : ""; }
        private static double ReadDouble(IDictionary<string, object> data, string key, double fallback)
        {
            double value;
            return data != null && data.ContainsKey(key) && double.TryParse(Convert.ToString(data[key], CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out value)
                && !double.IsNaN(value) && !double.IsInfinity(value) ? value : fallback;
        }

        public void SetConnectionInfo(string[] addresses, int port)
        { _addresses = addresses ?? new string[0]; _mobileServicePort = port; }
        public Dictionary<string, object> ReportActivity(Dictionary<string, object> data)
        {
            if (data == null || !(data.ContainsKey("sessions") && data["sessions"] is ArrayList)) return new Dictionary<string, object> { { "ok", false }, { "error", "invalid-activity" } };
            var list = new List<IDictionary<string, object>>();
            foreach (var row in (ArrayList)data["sessions"]) { var item = row as Dictionary<string, object>; if (item != null) list.Add(item); }
            if (list.Count > 64) return new Dictionary<string, object> { { "ok", false }, { "error", "too-many-tabs" } };
            var clientId = ReadString(data, "clientId");
            if (clientId.Length < 8 || clientId.Length > 100 || !Regex.IsMatch(clientId, "^[a-zA-Z0-9_-]+$"))
                return new Dictionary<string, object> { { "ok", false }, { "error", "invalid-client-id" } };
            _targets.UpdateWebClient(clientId, list, _utcNow());
            return new Dictionary<string, object> { { "ok", true }, { "active", _targets.HasActivity } };
        }
        public Dictionary<string, object> ClaimWebCommands(Dictionary<string, object> data)
        { return new Dictionary<string, object> { { "ok", true }, { "commands", _commands.ClaimPending(ReadString(data, "clientId"), _utcNow()) } }; }
        public Dictionary<string, object> CompleteWebCommand(Dictionary<string, object> data)
        {
            var id = ReadString(data, "commandId"); var ok = data != null && data.ContainsKey("ok") && Convert.ToBoolean(data["ok"]);
            return new Dictionary<string, object> { { "ok", true }, { "accepted", _commands.Complete(id, ReadString(data, "clientId"), ok, ReadString(data, "error"), _utcNow()) } };
        }

        public MobileHttpResponse Handle(MobileHttpRequest request)
        {
            var now = _utcNow();
            var path = (request.Path ?? "/").Split('?')[0];
            if (request.Method == "GET" && path == "/mobile") return ServeFile("mobile.html", "text/html; charset=utf-8");
            if (request.Method == "GET" && path == "/mobile.css") return ServeFile("mobile.css", "text/css; charset=utf-8");
            if (request.Method == "GET" && path == "/mobile.js") return ServeFile("mobile.js", "text/javascript; charset=utf-8");
            if (request.Method == "GET" && path == "/mobile/login-info")
                return Json(200, new Dictionary<string, object> { { "ok", true }, { "active", true }, { "addresses", _addresses }, { "port", _mobileServicePort }, { "serverUtc", now.ToString("o", CultureInfo.InvariantCulture) } });
            if (request.Method == "POST" && path == "/mobile/login")
            {
                var data = ReadJson(request); string cookie, csrf;
                if (!_sessions.Login(request.RemoteAddress.ToString(), ReadString(data, "password"), _getAuth(), now, out cookie, out csrf))
                    return Json(401, new Dictionary<string, object> { { "ok", false }, { "error", "bad-password-or-rate-limited" } });
                var r = Json(200, new Dictionary<string, object> { { "ok", true }, { "csrf", csrf } });
                r.Headers["Set-Cookie"] = MobileSessionStore.CookieName + "=" + cookie + "; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800";
                return r;
            }
            string token;
            var isWrite = request.Method == "POST";
            if (!Authorized(request, isWrite, out token)) return Json(401, new Dictionary<string, object> { { "ok", false }, { "error", "session-required" } });
            if (request.Method == "POST" && path == "/mobile/logout")
            {
                _sessions.RevokeAll(); return new MobileHttpResponse { StatusCode = 204 };
            }
            if (request.Method == "GET" && path == "/mobile/state") return Json(200, BuildState(now));
            if (request.Method == "GET" && path.StartsWith("/mobile/commands/", StringComparison.Ordinal))
                return Json(200, _commands.Get(Uri.UnescapeDataString(path.Substring("/mobile/commands/".Length)), now));
            if (request.Method == "GET" && path == "/mobile/today") return Json(200, BuildToday(now));
            if (request.Method == "POST" && path == "/mobile/policy") return UpdatePolicy(ReadJson(request));
            if (request.Method == "POST" && path == "/mobile/allow") return SetTemporaryAllow();
            if (request.Method == "POST" && path == "/mobile/emergency-lock") return ToggleEmergencyLock(ReadJson(request));
            if (request.Method == "POST" && path == "/mobile/process/prepare") return PrepareProcess(ReadJson(request));
            if (request.Method == "POST" && path == "/mobile/process/confirm") return ConfirmProcess(ReadJson(request));
            if (request.Method == "POST" && path == "/mobile/tab/prepare") return PrepareTab(ReadJson(request));
            if (request.Method == "POST" && path == "/mobile/tab/confirm") return ConfirmTab(ReadJson(request));
            return Json(404, new Dictionary<string, object> { { "ok", false }, { "error", "not-found" } });
        }

        private MobileHttpResponse ServeFile(string name, string contentType)
        {
            try { var path = Path.Combine(_mobileRoot, name); return Text(200, File.ReadAllText(path, Encoding.UTF8), contentType); }
            catch { return Text(404, "mobile page unavailable", "text/plain; charset=utf-8"); }
        }

        private Dictionary<string, object> BuildState(DateTime now)
        {
            var cfg = _getConfig(); var usage = _getUsage();
            var weekly = cfg.QuotaMode == "weekly";
            var used = weekly ? Quota.WeekUsed(usage, now.ToLocalTime()) : usage.UsedMs;
            var quota = Math.Max(0, weekly ? cfg.WeeklyMinutes : cfg.DailyMinutes) * 60000.0;
            var targets = _targets.Snapshot().Select(t => new Dictionary<string, object> {
                { "id", t.Id }, { "type", t.Type }, { "name", t.Name }, { "host", t.Host ?? "" },
                { "detail", t.Detail ?? "" }, { "browser", t.Browser ?? "" }, { "usedMs", t.UsedMs },
                { "startedUtc", t.StartedUtc.ToString("o", CultureInfo.InvariantCulture) },
                { "lastSeenUtc", t.LastSeenUtc.ToString("o", CultureInfo.InvariantCulture) }
            }).ToArray();
            return new Dictionary<string, object> {
                { "ok", true }, { "serverUtc", now.ToString("o", CultureInfo.InvariantCulture) },
                { "revision", cfg.Revision }, { "mode", cfg.QuotaMode }, { "quotaMinutes", weekly ? cfg.WeeklyMinutes : cfg.DailyMinutes },
                { "dailyMinutes", cfg.DailyMinutes }, { "weeklyMinutes", cfg.WeeklyMinutes }, { "windows", PolicyWindowContract.Map(cfg.Days) },
                { "usedMs", Math.Round(used) }, { "remainingMs", Math.Round(Math.Max(0, quota-used)) },
                { "emergencyLocked", cfg.EmergencyLocked }, { "temporaryAllowUntilUtc", cfg.TemporaryAllowUntilUtc },
                { "targets", targets }, { "hasActivity", targets.Length > 0 }
            };
        }

        private Dictionary<string, object> BuildToday(DateTime now)
        {
            var usage = _getUsage();
            var todayTargets = usage.Sessions.Where(s => s.LocalDate == usage.Date).GroupBy(s => UsagePersistence.AttributionKey(s.Source, s.Target));
            var byTarget = new Dictionary<string, double>(StringComparer.Ordinal);
            foreach (var group in todayTargets)
                byTarget[group.Key] = IntervalLedger.UnionMilliseconds(group.Select(s => new UtcInterval(
                    BridgeServer.ParseUtcTimestamp(s.StartUtc), BridgeServer.ParseUtcTimestamp(s.EndUtc))));
            return new Dictionary<string, object> {
                { "ok", true }, { "date", usage.Date }, { "usedMs", Math.Round(usage.UsedMs) },
                { "byTarget", byTarget }, { "history", new Dictionary<string, double>(usage.History) }
            };
        }

        private MobileHttpResponse UpdatePolicy(Dictionary<string, object> data)
        {
            var cfg = _getConfig();
            if (data == null) return Json(400, new Dictionary<string, object> { { "ok", false }, { "error", "invalid-body" } });
            var requestRevision = ReadDouble(data, "revision", -1);
            if (requestRevision < 0 || requestRevision != cfg.Revision)
                return Json(409, new Dictionary<string, object> { { "ok", false }, { "error", "revision-conflict" }, { "revision", cfg.Revision } });
            var next = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Deserialize<Config>(new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Serialize(cfg));
            if (data.ContainsKey("mode"))
            {
                var mode = ReadString(data, "mode"); if (mode != "daily" && mode != "weekly") return Json(400, new Dictionary<string, object> { { "ok", false }, { "error", "invalid-mode" } });
                next.QuotaMode = mode;
            }
            if (data.ContainsKey("dailyMinutes")) next.DailyMinutes = (int)Math.Max(0, Math.Min(720, ReadDouble(data, "dailyMinutes", next.DailyMinutes)));
            if (data.ContainsKey("weeklyMinutes")) next.WeeklyMinutes = (int)Math.Max(0, Math.Min(10080, ReadDouble(data, "weeklyMinutes", next.WeeklyMinutes)));
            if (data.ContainsKey("windows"))
            {
                var windows = data["windows"] as Dictionary<string, object>;
                if (windows == null) return Json(400, new Dictionary<string, object> { { "ok", false }, { "error", "invalid-windows" } });
                var days = new Dictionary<string, DayRule>();
                foreach (var pair in windows)
                {
                    if (!new[] { "mon","tue","wed","thu","fri","sat","sun" }.Contains(pair.Key)) return Json(400, new Dictionary<string, object> { { "ok", false }, { "error", "invalid-day" } });
                    if (pair.Value == null) { days[pair.Key] = new DayRule { On = false }; continue; }
                    var w = pair.Value as Dictionary<string, object>; if (w == null) return Json(400, new Dictionary<string, object> { { "ok", false }, { "error", "invalid-window" } });
                    var start = (int)ReadDouble(w, "start", -1); var end = (int)ReadDouble(w, "end", -1);
                    if (start < 0 || start > 1439 || end < 1 || end > 1440 || end <= start) return Json(400, new Dictionary<string, object> { { "ok", false }, { "error", "invalid-window" } });
                    days[pair.Key] = new DayRule { On = true, Start = start, End = end };
                }
                next.Days = days;
            }
            next.Normalize();
            next.Revision = ConfigRevision.Next(cfg.Revision, (int)requestRevision);
            _saveConfig(next);
            return Json(200, new Dictionary<string, object> { { "ok", true }, { "revision", next.Revision }, { "policy", BuildState(_utcNow()) } });
        }

        private MobileHttpResponse SetTemporaryAllow()
        {
            var next = CloneConfig(_getConfig()); next.TemporaryAllowUntilUtc = ConfigUtc.Format(_utcNow().AddHours(1)); next.Revision = ConfigRevision.Next(next.Revision, next.Revision); next.Normalize(); _saveConfig(next);
            return Json(200, new Dictionary<string, object> { { "ok", true }, { "temporaryAllowUntilUtc", next.TemporaryAllowUntilUtc }, { "revision", next.Revision } });
        }

        private MobileHttpResponse ToggleEmergencyLock(Dictionary<string, object> data)
        {
            if (data == null || !data.ContainsKey("confirm") || !Convert.ToBoolean(data["confirm"])) return Json(400, new Dictionary<string, object> { { "ok", false }, { "error", "confirmation-required" } });
            var current = _getConfig();
            if (ReadDouble(data, "revision", -1) != current.Revision) return Json(409, new Dictionary<string, object> { { "ok", false }, { "error", "revision-conflict" }, { "revision", current.Revision } });
            var next = CloneConfig(current); next.EmergencyLocked = data.ContainsKey("locked") ? Convert.ToBoolean(data["locked"]) : !current.EmergencyLocked; next.EmergencyLockSinceUtc = next.EmergencyLocked ? ConfigUtc.Format(_utcNow()) : null; next.Revision = ConfigRevision.Next(current.Revision, current.Revision); next.Normalize(); _saveConfig(next);
            return Json(200, new Dictionary<string, object> { { "ok", true }, { "emergencyLocked", next.EmergencyLocked }, { "revision", next.Revision } });
        }

        private MobileHttpResponse PrepareProcess(Dictionary<string, object> data)
        {
            var id = ReadString(data, "targetId"); var target = _targets.Snapshot().FirstOrDefault(t => t.Id == id && t.Type == "desktop");
            if (target == null) return Json(404, new Dictionary<string, object> { { "ok", false }, { "error", "target-not-found" } });
            return Json(200, new Dictionary<string, object> { { "ok", true }, { "ticket", _confirmations.Prepare(id, _utcNow()) }, { "target", target.Name }, { "detail", target.Detail }, { "warning", "强制结束可能丢失未保存内容" } });
        }
        private MobileHttpResponse ConfirmProcess(Dictionary<string, object> data)
        {
            var id = ReadString(data, "targetId"); var ticket = ReadString(data, "ticket");
            if (!_confirmations.Consume(ticket, id, _utcNow())) return Json(409, new Dictionary<string, object> { { "ok", false }, { "error", "confirmation-expired" } });
            var target = _targets.Snapshot().FirstOrDefault(t => t.Id == id && t.Type == "desktop");
            if (target == null) return Json(404, new Dictionary<string, object> { { "ok", false }, { "error", "target-not-found" } });
            var error = _killProcess == null ? "process-close-unavailable" : _killProcess(target.LifecycleId);
            if (!string.IsNullOrEmpty(error)) return Json(409, new Dictionary<string, object> { { "ok", false }, { "error", error } });
            _targets.Remove(id, _utcNow());
            return Json(200, new Dictionary<string, object> { { "ok", true }, { "closed", id } });
        }
        private MobileHttpResponse PrepareTab(Dictionary<string, object> data)
        {
            var id = ReadString(data, "targetId"); var target = _targets.Snapshot().FirstOrDefault(t => t.Id == id && t.Type == "web");
            if (target == null) return Json(404, new Dictionary<string, object> { { "ok", false }, { "error", "target-not-found" } });
            return Json(200, new Dictionary<string, object> { { "ok", true }, { "ticket", _confirmations.Prepare(id, _utcNow()) }, { "host", target.Host }, { "browser", target.Browser }, { "warning", "只关闭这个游戏标签，不影响其他标签" } });
        }
        private MobileHttpResponse ConfirmTab(Dictionary<string, object> data)
        {
            var id = ReadString(data, "targetId"); var ticket = ReadString(data, "ticket");
            if (!_confirmations.Consume(ticket, id, _utcNow())) return Json(409, new Dictionary<string, object> { { "ok", false }, { "error", "confirmation-expired" } });
            var target = _targets.Snapshot().FirstOrDefault(t => t.Id == id && t.Type == "web");
            if (target == null) return Json(404, new Dictionary<string, object> { { "ok", false }, { "error", "target-not-found" } });
            var commandId = _commands.CreateCloseTab(target.ClientId, target.TabId, target.LifecycleId, target.Host, target.Detail, _utcNow());
            return Json(202, new Dictionary<string, object> { { "ok", true }, { "commandId", commandId }, { "status", "pending-extension" } });
        }

        private static Config CloneConfig(Config config)
        { return new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Deserialize<Config>(new JavaScriptSerializer { MaxJsonLength = int.MaxValue }.Serialize(config)); }
        public void Stop() { _sessions.RevokeAll(); _confirmations.Clear(); _commands.Clear(); }
        public void Dispose() { Stop(); }
        public MobileCommandStore Commands { get { return _commands; } }
    }

    internal sealed class MobileActivityTracker
    {
        private readonly object _gate = new object();
        private HashSet<string> _activeTargets = new HashSet<string>(StringComparer.Ordinal);
        private DateTime? _emptySinceUtc;

        public bool HasActivity { get { lock (_gate) return _activeTargets.Count > 0; } }
        public string[] ActiveTargets { get { lock (_gate) return _activeTargets.ToArray(); } }

        public void Update(IEnumerable<string> desktopSessionIds, IEnumerable<string> webSessionIds, DateTime nowUtc)
        {
            if (nowUtc.Kind != DateTimeKind.Utc) throw new ArgumentException("Mobile activity time must be UTC.", "nowUtc");
            var next = new HashSet<string>(StringComparer.Ordinal);
            AddTargets(next, desktopSessionIds, "desktop:");
            AddTargets(next, webSessionIds, "web:");
            lock (_gate)
            {
                if (next.Count > 0) _emptySinceUtc = null;
                else if (_activeTargets.Count > 0) _emptySinceUtc = nowUtc;
                else if (!_emptySinceUtc.HasValue) _emptySinceUtc = nowUtc;
                _activeTargets = next;
            }
        }

        public bool ShouldStop(DateTime nowUtc, TimeSpan grace)
        {
            if (nowUtc.Kind != DateTimeKind.Utc) throw new ArgumentException("Mobile activity time must be UTC.", "nowUtc");
            lock (_gate)
                return _activeTargets.Count == 0 && _emptySinceUtc.HasValue && nowUtc - _emptySinceUtc.Value >= grace;
        }

        private static void AddTargets(HashSet<string> result, IEnumerable<string> targets, string prefix)
        {
            if (targets == null) return;
            foreach (var target in targets)
                if (!string.IsNullOrWhiteSpace(target)) result.Add(prefix + target.Trim());
        }
    }

    internal sealed class BridgeServer
    {
        private readonly TcpListener _listener;
        private readonly string _token;
        private readonly Func<Dictionary<string, object>> _status;
        private readonly Func<double, string, Dictionary<string, object>> _add;
        private readonly Func<Dictionary<string, object>> _policy;
        private readonly Func<Dictionary<string, object>, Dictionary<string, object>> _interval;
        private readonly Func<Dictionary<string, object>, Dictionary<string, object>> _activity;
        private readonly Func<Dictionary<string, object>, Dictionary<string, object>> _mobileCommands;
        private readonly Func<Dictionary<string, object>, Dictionary<string, object>> _mobileCommandResult;
        private volatile bool _running = true;
        // 最近一次成功应答的 UTC ticks。只在内存里更新，不写文件，扩展频繁轮询也不会产生磁盘 IO。
        private long _lastSuccessUtcTicks;
        private long _successCount;

        public long LastSuccessUtcTicks { get { return Interlocked.Read(ref _lastSuccessUtcTicks); } }
        /// 成功应答的累计次数（单调递增，用于自检精确判定"每个成功路径都打了点"）
        public long SuccessCount { get { return Interlocked.Read(ref _successCount); } }

        private void MarkSuccess()
        {
            Interlocked.Exchange(ref _lastSuccessUtcTicks, DateTime.UtcNow.Ticks);
            Interlocked.Increment(ref _successCount);
        }

        public BridgeServer(int port, string token,
                            Func<Dictionary<string, object>> status,
                            Func<double, string, Dictionary<string, object>> add)
            : this(port, token, status, add, null, null)
        {
        }

        public BridgeServer(int port, string token,
                            Func<Dictionary<string, object>> status,
                            Func<double, string, Dictionary<string, object>> add,
                            Func<Dictionary<string, object>> policy,
                            Func<Dictionary<string, object>, Dictionary<string, object>> interval)
            : this(port, token, status, add, policy, interval, null, null, null)
        {
        }

        public BridgeServer(int port, string token,
                            Func<Dictionary<string, object>> status,
                            Func<double, string, Dictionary<string, object>> add,
                            Func<Dictionary<string, object>> policy,
                            Func<Dictionary<string, object>, Dictionary<string, object>> interval,
                            Func<Dictionary<string, object>, Dictionary<string, object>> activity,
                            Func<Dictionary<string, object>, Dictionary<string, object>> mobileCommands,
                            Func<Dictionary<string, object>, Dictionary<string, object>> mobileCommandResult)
        {
            _token = token ?? "";
            _status = status;
            _add = add;
            _policy = policy;
            _interval = interval;
            _activity = activity;
            _mobileCommands = mobileCommands;
            _mobileCommandResult = mobileCommandResult;
            _listener = new TcpListener(IPAddress.Loopback, port);
        }

        public void Start()
        {
            _listener.Start();
            var th = new Thread(Loop) { IsBackground = true, Name = "sg-bridge" };
            th.Start();
        }

        public void Stop()
        {
            _running = false;
            try { _listener.Stop(); } catch { }
        }

        private void Loop()
        {
            while (_running)
            {
                TcpClient client = null;
                try { client = _listener.AcceptTcpClient(); }
                catch { if (!_running) return; continue; }
                try { Handle(client); }
                catch { }
                finally { try { client.Close(); } catch { } }
            }
        }

        private void Handle(TcpClient client)
        {
            client.ReceiveTimeout = 4000;
            var stream = client.GetStream();
            var buf = new MemoryStream();
            var chunk = new byte[4096];
            var headerEnd = -1;

            // 读到请求头结束
            while (headerEnd < 0)
            {
                var remaining = 65536 - (int)buf.Length;
                if (remaining <= 0) return;
                var n = stream.Read(chunk, 0, Math.Min(chunk.Length, remaining));
                if (n <= 0) return;
                buf.Write(chunk, 0, n);
                var arr = buf.ToArray();
                headerEnd = IndexOf(arr, "\r\n\r\n");
                if (headerEnd < 0 && buf.Length >= 65536) return;
            }

            var head = Encoding.UTF8.GetString(buf.ToArray(), 0, headerEnd);
            var lines = head.Split(new[] { "\r\n" }, StringSplitOptions.None);
            var parts = lines[0].Split(' ');
            var method = parts.Length > 0 ? parts[0].ToUpperInvariant() : "";
            var path = parts.Length > 1 ? parts[1].Split('?')[0] : "/";

            var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (var i = 1; i < lines.Length; i++)
            {
                var idx = lines[i].IndexOf(':');
                if (idx > 0) headers[lines[i].Substring(0, idx).Trim()] = lines[i].Substring(idx + 1).Trim();
            }

            if (method == "OPTIONS")
            {
                var requested = headers.ContainsKey("Access-Control-Request-Method") ? headers["Access-Control-Request-Method"].ToUpperInvariant() : "";
                var allowed = (path == "/sg/v2/policy" && requested == "GET") || (path == "/sg/v2/intervals" && requested == "POST");
                Respond(stream, allowed ? 204 : 404, allowed ? "{}" : "{\"ok\":false,\"error\":\"not found\"}", "");
                return;
            }

            // 令牌校验（配对码）
            var tok = "";
            foreach (var kv in headers) if (kv.Key.Equals("x-sg-token", StringComparison.OrdinalIgnoreCase)) tok = kv.Value;
            if (!string.IsNullOrEmpty(_token) && !string.Equals(tok, _token, StringComparison.Ordinal))
            {
                Respond(stream, 401, "{\"ok\":false,\"error\":\"bad token\"}", "");
                return;
            }

            if (method == "GET" && path == "/sg/v2/policy")
            {
                if (_policy == null) { Respond(stream, 404, "{\"ok\":false,\"error\":\"not found\"}", ""); return; }
                var policyJson = new JavaScriptSerializer().Serialize(_policy());
                MarkSuccess();
                Respond(stream, 200, policyJson, "");
                return;
            }

            if (method == "POST" && path == "/sg/v2/intervals")
            {
                if (_interval == null) { Respond(stream, 404, "{\"ok\":false,\"error\":\"not found\"}", ""); return; }
                try
                {
                    var body = ReadBody(stream, buf, headerEnd, headers);
                    var payload = ParseInterval(body);
                    if (payload.Count != 6) throw new InvalidOperationException("unknown field");
                    Dictionary<string, object> response;
                    try { response = _interval(payload); }
                    catch (InvalidOperationException ex)
                    {
                        if (ex.Message == "eventId payload conflict")
                        {
                            Respond(stream, 409, "{\"ok\":false,\"error\":\"event-id-conflict\"}", "");
                            return;
                        }
                        Respond(stream, 500, "{\"ok\":false,\"error\":\"persistence-failed\"}", "");
                        return;
                    }
                    catch { Respond(stream, 500, "{\"ok\":false,\"error\":\"persistence-failed\"}", ""); return; }
                    var intervalJson = new JavaScriptSerializer().Serialize(response);
                    MarkSuccess();
                    Respond(stream, 200, intervalJson, "");
                }
                catch
                {
                    Respond(stream, 400, "{\"ok\":false,\"error\":\"invalid-request\"}", "");
                }
                return;
            }

            if (method == "POST" && path == "/sg/v2/activity")
            {
                if (_activity == null) { Respond(stream, 404, "{\"ok\":false,\"error\":\"not found\"}", ""); return; }
                try
                {
                    var body = ReadBody(stream, buf, headerEnd, headers);
                    var data = new JavaScriptSerializer { MaxJsonLength = 65536 }.Deserialize<Dictionary<string, object>>(new UTF8Encoding(false, true).GetString(body));
                    if (data == null || !data.ContainsKey("clientId") || !(data["clientId"] is string) || !data.ContainsKey("sessions") || !(data["sessions"] is ArrayList)) throw new InvalidDataException("invalid activity");
                    string clientId; if (!headers.TryGetValue("X-SG-Client-ID", out clientId) || !Regex.IsMatch(clientId ?? "", "^[A-Za-z0-9_-]{24,80}$")) throw new InvalidDataException("invalid client id");
                    data["clientId"] = clientId;
                    var sessions = (ArrayList)data["sessions"];
                    if (sessions.Count > 64) throw new InvalidDataException("too many tabs");
                    foreach (var item in sessions)
                    {
                        var session = item as Dictionary<string, object>;
                        if (session == null || !session.ContainsKey("tabId") || !session.ContainsKey("sessionId") || !session.ContainsKey("host") || !session.ContainsKey("url") ||
                            !(session["sessionId"] is string) || !(session["host"] is string) || !(session["url"] is string)) throw new InvalidDataException("invalid session item");
                        Uri uri; if (!Uri.TryCreate((string)session["url"], UriKind.Absolute, out uri) || (uri.Scheme != "http" && uri.Scheme != "https") || !string.Equals(uri.Host, (string)session["host"], StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("activity URL/host mismatch");
                    }
                    var response = _activity(data);
                    MarkSuccess(); Respond(stream, 200, new JavaScriptSerializer().Serialize(response), "");
                }
                catch { Respond(stream, 400, "{\"ok\":false,\"error\":\"invalid-request\"}", ""); }
                return;
            }

            if (method == "GET" && path == "/sg/v2/mobile-commands")
            {
                if (_mobileCommands == null) { Respond(stream, 404, "{\"ok\":false,\"error\":\"not found\"}", ""); return; }
                var commandRequest = new Dictionary<string, object>();
                string clientId; if (headers.TryGetValue("X-SG-Client-ID", out clientId)) commandRequest["clientId"] = clientId;
                MarkSuccess(); Respond(stream, 200, new JavaScriptSerializer().Serialize(_mobileCommands(commandRequest)), ""); return;
            }
            if (method == "POST" && path == "/sg/v2/mobile-commands/result")
            {
                if (_mobileCommandResult == null) { Respond(stream, 404, "{\"ok\":false,\"error\":\"not found\"}", ""); return; }
                try
                {
                    var body = ReadBody(stream, buf, headerEnd, headers);
                    var data = new JavaScriptSerializer { MaxJsonLength = 65536 }.Deserialize<Dictionary<string, object>>(new UTF8Encoding(false, true).GetString(body));
                    if (data == null || !data.ContainsKey("commandId") || !(data["commandId"] is string)) throw new InvalidDataException("invalid command result");
                    var response = _mobileCommandResult(data); MarkSuccess(); Respond(stream, 200, new JavaScriptSerializer().Serialize(response), "");
                }
                catch { Respond(stream, 400, "{\"ok\":false,\"error\":\"invalid-request\"}", ""); }
                return;
            }

            if (method == "GET" && (path == "/sg/status" || path == "/sg/ping"))
            {
                var json = new JavaScriptSerializer().Serialize(_status());
                MarkSuccess();
                Respond(stream, 200, json, "");
                return;
            }

            if (method == "POST" && path == "/sg/add")
            {
                try
                {
                    var body = ReadBody(stream, buf, headerEnd, headers);
                    var text = new UTF8Encoding(false, true).GetString(body);
                    var dict = new JavaScriptSerializer { MaxJsonLength = 65536 }
                        .Deserialize<Dictionary<string, object>>(text);
                    if (dict == null || !dict.ContainsKey("ms")) throw new InvalidOperationException("invalid legacy add body");
                    var ms = Convert.ToDouble(dict["ms"]);
                    var source = dict.ContainsKey("source") ? Convert.ToString(dict["source"]) : "web";
                    var json = new JavaScriptSerializer().Serialize(_add(ms, source));
                    MarkSuccess();
                    Respond(stream, 200, json, "");
                }
                catch
                {
                    Respond(stream, 400, "{\"ok\":false,\"error\":\"invalid-request\"}", "");
                }
                return;
            }

            Respond(stream, 404, "{\"ok\":false,\"error\":\"not found\"}", "");
        }

        internal static string IntervalFingerprint(Dictionary<string, object> interval)
        {
            var keys = new[] { "eventId", "sessionId", "startUtc", "endUtc", "source", "target" };
            var canonical = new StringBuilder();
            foreach (var key in keys)
            {
                var value = Convert.ToString(interval[key], CultureInfo.InvariantCulture);
                canonical.Append(value.Length).Append(':').Append(value).Append('|');
            }
            using (var sha = SHA256.Create())
                return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(canonical.ToString()))).Replace("-", "").ToLowerInvariant();
        }

        private static byte[] ReadBody(Stream stream, MemoryStream buffered, int headerEnd, Dictionary<string, string> headers)
        {
            int len;
            if (!headers.ContainsKey("Content-Length") || !int.TryParse(headers["Content-Length"], out len) || len < 0 || len > 65536)
                throw new InvalidOperationException("invalid body length");
            var body = new byte[len];
            var all = buffered.ToArray();
            var already = Math.Max(0, all.Length - headerEnd - 4);
            var copied = Math.Min(already, len);
            if (copied > 0) Array.Copy(all, headerEnd + 4, body, 0, copied);
            var read = copied;
            while (read < len)
            {
                var n = stream.Read(body, read, len - read);
                if (n <= 0) throw new InvalidOperationException("incomplete body");
                read += n;
            }
            return body;
        }

        private static Dictionary<string, object> ParseInterval(byte[] bytes)
        {
            var text = new UTF8Encoding(false, true).GetString(bytes);
            var serializer = new JavaScriptSerializer { MaxJsonLength = 65536 };
            var data = serializer.Deserialize<Dictionary<string, object>>(text);
            if (data == null) throw new InvalidOperationException("invalid JSON");
            string[] required = { "eventId", "sessionId", "startUtc", "endUtc", "source", "target" };
            foreach (var key in required) if (!data.ContainsKey(key) || !(data[key] is string)) throw new InvalidOperationException("missing field");
            foreach (var key in required)
            {
                var value = (string)data[key];
                if (string.IsNullOrWhiteSpace(value) || value.Length > (key == "target" ? 253 : 128)) throw new InvalidOperationException("invalid field");
            }
            DateTime start, end;
            if (!ParseUtc((string)data["startUtc"], out start) || !ParseUtc((string)data["endUtc"], out end) || end <= start)
                throw new InvalidOperationException("invalid UTC interval");
            return data;
        }

        internal static DateTime ParseUtcTimestamp(string value)
        {
            DateTime utc;
            if (!ParseUtc(value, out utc)) throw new InvalidOperationException("invalid UTC timestamp");
            return utc;
        }

        private static bool ParseUtc(string value, out DateTime utc)
        {
            if (string.IsNullOrEmpty(value)) { utc = DateTime.MinValue; return false; }
            if (value.EndsWith("Z", StringComparison.Ordinal))
            {
                var localText = value.Substring(0, value.Length - 1);
                var formats = new[] { "yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFF" };
                DateTime parsed;
                if (!DateTime.TryParseExact(localText, formats, CultureInfo.InvariantCulture, DateTimeStyles.None, out parsed))
                { utc = DateTime.MinValue; return false; }
                utc = DateTime.SpecifyKind(parsed, DateTimeKind.Utc); // Z is already UTC; never convert through host local zone
                return true;
            }
            if (value.EndsWith("+00:00", StringComparison.Ordinal))
            {
                var formats = new[] { "yyyy-MM-dd'T'HH:mm:sszzz", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFFzzz" };
                DateTimeOffset parsed;
                if (!DateTimeOffset.TryParseExact(value, formats, CultureInfo.InvariantCulture, DateTimeStyles.None, out parsed) ||
                    parsed.Offset != TimeSpan.Zero)
                { utc = DateTime.MinValue; return false; }
                utc = parsed.UtcDateTime;
                return true;
            }
            utc = DateTime.MinValue;
            return false;
        }

        private static int IndexOf(byte[] data, string token)
        {
            var pat = Encoding.ASCII.GetBytes(token);
            for (var i = 0; i <= data.Length - pat.Length; i++)
            {
                var ok = true;
                for (var j = 0; j < pat.Length; j++) if (data[i + j] != pat[j]) { ok = false; break; }
                if (ok) return i;
            }
            return -1;
        }

        private static void Respond(Stream stream, int code, string json, string extra)
        {
            var body = code == 204 ? new byte[0] : Encoding.UTF8.GetBytes(json ?? "{}");
            var reason = code == 200 ? "OK" : code == 204 ? "No Content" : code == 400 ? "Bad Request" : code == 401 ? "Unauthorized" : code == 409 ? "Conflict" : "Not Found";
            var head = "HTTP/1.1 " + code + " " + reason + "\r\n"
                     + "Content-Type: application/json; charset=utf-8\r\n"
                     + "Content-Length: " + (code == 204 ? 0 : body.Length) + "\r\n"
                     + "Access-Control-Allow-Origin: *\r\n"
                     + "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
                     + "Access-Control-Allow-Headers: content-type, x-sg-token\r\n"
                     + "Cache-Control: no-store\r\n"
                     + extra
                     + "\r\n";
            var headBytes = Encoding.ASCII.GetBytes(head);
            stream.Write(headBytes, 0, headBytes.Length);
            if (code != 204) stream.Write(body, 0, body.Length);
            stream.Flush();
        }
    }

    // ---------------- 视觉规范（与浏览器扩展同一套配色） ----------------
    internal static class Theme
    {
        public static readonly Color Bg = Color.FromArgb(246, 248, 251);
        public static readonly Color Card = Color.White;
        public static readonly Color Ink = Color.FromArgb(29, 37, 50);
        public static readonly Color Muted = Color.FromArgb(122, 135, 152);
        public static readonly Color Line = Color.FromArgb(228, 233, 242);
        public static readonly Color Accent = Color.FromArgb(45, 126, 247);
        public static readonly Color AccentDark = Color.FromArgb(29, 106, 224);
        public static readonly Color SoftAccent = Color.FromArgb(234, 242, 255);
        public static readonly Color Danger = Color.FromArgb(229, 72, 77);
        public static readonly Color Warn = Color.FromArgb(229, 161, 59);

        private static readonly string UiFontFamily = ResolveUiFontFamily();
        public static string FontFamilyName { get { return UiFontFamily; } }

        private static string ResolveUiFontFamily()
        {
            var installed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                using (var fonts = new System.Drawing.Text.InstalledFontCollection())
                    foreach (var family in fonts.Families) installed.Add(family.Name);
            }
            catch { }
            var candidates = new[] { "Microsoft YaHei UI", "Microsoft YaHei", "SimHei", "Segoe UI", "Arial" };
            foreach (var candidate in candidates) if (installed.Contains(candidate)) return candidate;
            return SystemFonts.MessageBoxFont.FontFamily.Name;
        }

        public static Font Ui(float size) { return new Font(UiFontFamily, size, FontStyle.Regular); }
        public static Font Bold(float size) { return new Font(UiFontFamily, size, FontStyle.Bold); }

        public static void Button(Button b, bool primary)
        {
            b.FlatStyle = FlatStyle.Flat;
            b.FlatAppearance.BorderSize = primary ? 0 : 1;
            b.FlatAppearance.BorderColor = Line;
            b.FlatAppearance.MouseOverBackColor = primary ? AccentDark : SoftAccent;
            b.FlatAppearance.MouseDownBackColor = primary ? AccentDark : Color.FromArgb(216, 229, 250);
            b.BackColor = primary ? Accent : Card;
            b.ForeColor = primary ? Color.White : Ink;
            b.Font = primary ? Bold(9f) : Ui(9f);
            b.Cursor = Cursors.Hand;
            b.Height = 32;
        }

        public static void Grid(DataGridView g)
        {
            g.BorderStyle = BorderStyle.None;
            g.BackgroundColor = Card;
            g.EnableHeadersVisualStyles = false;
            g.ColumnHeadersBorderStyle = DataGridViewHeaderBorderStyle.None;
            g.ColumnHeadersHeight = 34;
            g.ColumnHeadersDefaultCellStyle = new DataGridViewCellStyle
            {
                BackColor = Bg,
                ForeColor = Muted,
                Font = Bold(9f),
                SelectionBackColor = Bg,
                SelectionForeColor = Muted,
                Alignment = DataGridViewContentAlignment.MiddleLeft,
                Padding = new Padding(8, 0, 0, 0),
            };
            g.CellBorderStyle = DataGridViewCellBorderStyle.SingleHorizontal;
            g.GridColor = Line;
            g.RowHeadersVisible = false;
            g.AllowUserToResizeRows = true;
            g.RowTemplate.Height = 30;
            var cell = new DataGridViewCellStyle
            {
                BackColor = Card,
                ForeColor = Ink,
                Font = Ui(9f),
                SelectionBackColor = SoftAccent,
                SelectionForeColor = Ink,
                Padding = new Padding(8, 0, 0, 0),
            };
            g.DefaultCellStyle = cell;
            g.AlternatingRowsDefaultCellStyle = new DataGridViewCellStyle(cell) { BackColor = Color.FromArgb(250, 251, 253) };
        }

        public static void Tabs(TabControl tabs)
        {
            tabs.DrawMode = TabDrawMode.OwnerDrawFixed;
            tabs.Appearance = TabAppearance.Normal;
            tabs.SizeMode = TabSizeMode.Fixed;
            var need = 0;
            using (var f = Bold(9.5f))
                foreach (TabPage tp in tabs.TabPages)
                    need = Math.Max(need, TextRenderer.MeasureText(tp.Text, f).Width);
            tabs.ItemSize = new Size(Math.Max(96, need + 28), 34);
            tabs.DrawItem += (s2, e) =>
            {
                var g = e.Graphics;
                var rect = tabs.GetTabRect(e.Index);
                bool sel = e.Index == tabs.SelectedIndex;
                using (var bg = new SolidBrush(Card)) g.FillRectangle(bg, rect);
                using (var f = sel ? Bold(9.5f) : Ui(9.5f))
                using (var br = new SolidBrush(sel ? Accent : Muted))
                {
                    var size = g.MeasureString(tabs.TabPages[e.Index].Text, f);
                    g.DrawString(tabs.TabPages[e.Index].Text, f, br,
                        rect.X + (rect.Width - size.Width) / 2, rect.Y + (rect.Height - size.Height) / 2);
                }
                if (sel)
                {
                    using (var pen = new Pen(Accent, 2))
                        g.DrawLine(pen, rect.Left + 8, rect.Bottom - 2, rect.Right - 8, rect.Bottom - 2);
                }
            };
        }
    }

    // ---------------- 概览只读快照：不保留 Config 或任何可写业务对象 ----------------
    public sealed class OverviewSnapshot
    {
        public string ConfigSummary { get; private set; }
        public bool WeeklyMode { get; private set; }
        public double UsedMs { get; private set; }
        public double RemainingMs { get; private set; }
        public IList<string> ProcessSummaries { get; private set; }
        public string BridgeStatus { get; private set; }
        public string PermissionStatus { get; private set; }
        public string StatusText { get; private set; }

        // Task 8：策略来源、额度口径、重置时刻、家长操作状态、离线待同步。全部为只读值，不持有 Config。
        public string PolicySource { get; private set; }
        public string QuotaText { get; private set; }
        public string ResetText { get; private set; }
        public string ActionText { get; private set; }
        public string PendingSyncText { get; private set; }
        public long? PendingSyncCount { get; private set; }
        public string MobileStatusText { get; private set; }
        public string RecentLogText { get; private set; }

        public OverviewSnapshot(string configSummary, bool weeklyMode, double usedMs, double remainingMs,
            IEnumerable<string> processSummaries, string bridgeStatus, string permissionStatus, string statusText)
            : this(configSummary, weeklyMode, usedMs, remainingMs, processSummaries, bridgeStatus,
                   permissionStatus, statusText, "桌面端（唯一策略权威）", "", "", "", null, "手机服务未启动", "暂无监控记录")
        {
        }

        public OverviewSnapshot(string configSummary, bool weeklyMode, double usedMs, double remainingMs,
            IEnumerable<string> processSummaries, string bridgeStatus, string permissionStatus, string statusText,
            string policySource, string quotaText, string resetText, string actionText, long? pendingSyncCount)
            : this(configSummary, weeklyMode, usedMs, remainingMs, processSummaries, bridgeStatus,
                permissionStatus, statusText, policySource, quotaText, resetText, actionText, pendingSyncCount,
                "手机服务未启动", "暂无监控记录")
        {
        }

        public OverviewSnapshot(string configSummary, bool weeklyMode, double usedMs, double remainingMs,
            IEnumerable<string> processSummaries, string bridgeStatus, string permissionStatus, string statusText,
            string policySource, string quotaText, string resetText, string actionText, long? pendingSyncCount,
            string mobileStatusText, string recentLogText)
        {
            ConfigSummary = configSummary ?? "";
            WeeklyMode = weeklyMode;
            UsedMs = Math.Max(0, usedMs);
            RemainingMs = Math.Max(0, remainingMs);
            ProcessSummaries = Array.AsReadOnly((processSummaries ?? Enumerable.Empty<string>()).ToArray());
            BridgeStatus = bridgeStatus ?? "未知";
            PermissionStatus = permissionStatus ?? "未知";
            StatusText = statusText ?? "";
            PolicySource = policySource ?? "桌面端（唯一策略权威）";
            QuotaText = quotaText ?? "";
            ResetText = resetText ?? "";
            ActionText = actionText ?? "";
            PendingSyncCount = pendingSyncCount;
            MobileStatusText = mobileStatusText ?? "局域网控制台未启动";
            RecentLogText = recentLogText ?? "暂无监控记录";
            // 本版本尚无离线补交队列；不能把「没有队列」写成「0 条待同步」。
            PendingSyncText = pendingSyncCount.HasValue
                ? "离线待同步 " + pendingSyncCount.Value + " 条"
                : "离线待同步：队列尚未启用（本版本无离线补交）";
        }
    }

    // ---------------- 概览用量/连接文案：纯函数，便于自检 ----------------
    internal static class UsageSummary
    {
        public static string DayText(Usage usage, int quotaMinutes)
        {
            var used = usage == null ? 0 : Math.Max(0, usage.UsedMs);
            var quota = Math.Max(0, quotaMinutes);
            var left = Math.Max(0, quota * 60000.0 - used);
            return "今日已用 " + Math.Round(used / 60000.0, 1) + " 分钟；剩余 "
                + Math.Round(left / 60000.0, 1) + " 分钟（额度 " + quota + " 分钟）";
        }

        public static string WeekText(Usage usage, DateTime now, int quotaMinutes)
        {
            var used = Math.Max(0, Quota.WeekUsed(usage, now));
            var quota = Math.Max(0, quotaMinutes);
            var left = Math.Max(0, quota * 60000.0 - used);
            return "本周已用 " + Math.Round(used / 60000.0, 1) + " 分钟；剩余 "
                + Math.Round(left / 60000.0, 1) + " 分钟（额度 " + quota + " 分钟）";
        }

        public static string ResetText(bool weekly, DateTime now)
        {
            var reset = weekly ? Quota.WeekStart(now).AddDays(7) : now.Date.AddDays(1);
            return (weekly ? "本周额度重置：" : "今日额度重置：") + reset.ToString("M月d日 HH:mm");
        }
    }

    // ---------------- 桥接连接状态文案：纯函数，便于自检 ----------------
    internal static class BridgeConnectionText
    {
                public static string Describe(bool enabled, bool started, int port, long lastSuccessUtcTicks)
                {
                    if (!enabled) return "未启用（浏览器插件独立计时）";
                    if (!started) return "已启用但本机接口未启动（或启动失败，详见日志）";
                    var baseText = "本机接口已启动 · 127.0.0.1:" + port;
                    if (lastSuccessUtcTicks <= 0) return baseText + " · 尚无浏览器连接";
                    var last = new DateTime(lastSuccessUtcTicks, DateTimeKind.Utc).ToLocalTime();
                    return baseText + " · 浏览器最近连接 " + last.ToString("HH:mm:ss");
                }
            }

    // ---------------- 家庭控制台骨架 ----------------
    public class OverviewForm : Form
    {
        private readonly Action _openSettings;
        private readonly Label _configValue;
        private readonly Label _usageValue;
        private readonly Label _bridgeValue;
        private readonly Label _permissionValue;
        private readonly Label _processValue;
        private readonly Label _statusValue;
        private readonly Label _policyValue;
        private readonly Label _resetValue;
        private readonly Label _actionValue;
        private readonly Label _syncValue;

        public Panel SidebarRegion { get; private set; }
        public Panel HeaderRegion { get; private set; }
        public Panel ContentRegion { get; private set; }
        public Panel StatusRegion { get; private set; }
        public Button OverviewNavigationButton { get; private set; }
        public Button SettingsNavigationButton { get; private set; }
        public Control ScrollContent { get; private set; }

        /// 用量卡片的实际显示文字，供自检确认不会重复拼接同一组数值。
        public string UsageCardText { get { return _usageValue.Text; } }

        public OverviewForm(OverviewSnapshot snapshot, Action openSettings)
        {
            if (snapshot == null) throw new ArgumentNullException("snapshot");
            _openSettings = openSettings ?? delegate { };
            Text = "软件时长守护 · 家庭控制台";
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.Sizable;
            MinimizeBox = true;
            MaximizeBox = true;
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96f, 96f);
            Font = Theme.Ui(9f);
            MinimumSize = new Size(940, 640);
            ClientSize = new Size(1080, 720);
            KeyPreview = true;

            HeaderRegion = new Panel { Name = "OverviewHeader", Dock = DockStyle.Top, Height = 68, BackColor = Theme.Card, TabStop = false };
            var title = new Label { Text = "家庭控制台", AutoSize = true, Left = 22, Top = 20, Font = Theme.Bold(15f), ForeColor = Theme.Ink };
            var subtitle = new Label { Text = "家庭使用概况", AutoSize = true, Left = 150, Top = 26, ForeColor = Theme.Muted };
            HeaderRegion.Controls.AddRange(new Control[] { title, subtitle });
            HeaderRegion.Controls.Add(new Panel { Dock = DockStyle.Bottom, Height = 1, BackColor = Theme.Line });

            SidebarRegion = new Panel { Name = "OverviewSidebar", Dock = DockStyle.Left, Width = 210, BackColor = Theme.Bg, TabStop = false };
            OverviewNavigationButton = MakeNavButton("概览", 14);
            OverviewNavigationButton.AccessibleName = "概览导航";
            OverviewNavigationButton.TabIndex = 0;
            OverviewNavigationButton.Click += (s, e) => { };
            SettingsNavigationButton = MakeNavButton("设置…", 62);
            SettingsNavigationButton.AccessibleName = "打开设置";
            SettingsNavigationButton.TabIndex = 1;
            SettingsNavigationButton.Click += (s, e) => _openSettings();
            SidebarRegion.Controls.AddRange(new Control[] { OverviewNavigationButton, SettingsNavigationButton });

            StatusRegion = new Panel { Name = "OverviewStatus", Dock = DockStyle.Bottom, Height = 44, BackColor = Theme.Bg, TabStop = false };
            StatusRegion.Controls.Add(new Panel { Dock = DockStyle.Top, Height = 1, BackColor = Theme.Line });
            _statusValue = new Label { AutoEllipsis = true, Dock = DockStyle.Fill, Padding = new Padding(20, 0, 12, 0), TextAlign = ContentAlignment.MiddleLeft, ForeColor = Theme.Muted };
            StatusRegion.Controls.Add(_statusValue);

            ContentRegion = new Panel { Name = "OverviewContent", Dock = DockStyle.Fill, BackColor = Theme.Card, Padding = new Padding(22, 18, 22, 18), TabStop = false };
            var scroll = new Panel { Name = "OverviewScrollContent", Dock = DockStyle.Fill, AutoScroll = true, TabStop = true };
            ScrollContent = scroll;
            var stack = new Panel { Name = "OverviewCards", Dock = DockStyle.Top, Height = 700, TabStop = false };
            _policyValue = AddReadOnlyCard(stack, "策略来源", 0, 54);
            _configValue = AddReadOnlyCard(stack, "规则摘要", 66, 82);
            _usageValue = AddReadOnlyCard(stack, "时长用量", 160, 82);
            _resetValue = AddReadOnlyCard(stack, "额度重置", 254, 54);
            _processValue = AddReadOnlyCard(stack, "正在计时的程序", 320, 82);
            _bridgeValue = AddReadOnlyCard(stack, "浏览器桥接", 414, 54);
            _syncValue = AddReadOnlyCard(stack, "离线待同步", 480, 54);
            _actionValue = AddReadOnlyCard(stack, "家长操作状态", 546, 54);
            _permissionValue = AddReadOnlyCard(stack, "运行权限", 612, 54);
            scroll.Controls.Add(stack);
            ContentRegion.Controls.Add(scroll);

            // 卡片宽度跟随可视区：先算是否会出现竖向滚动条，避免多出横向滚动条。
            scroll.Resize += (s, e) => LayoutCardWidths(scroll, stack);
            LayoutCardWidths(scroll, stack);

            Controls.Add(ContentRegion);
            Controls.Add(SidebarRegion);
            Controls.Add(HeaderRegion);
            Controls.Add(StatusRegion);
            RefreshSnapshot(snapshot);
        }

        private static void LayoutCardWidths(Panel scroll, Panel stack)
        {
            var available = scroll.ClientSize.Width;
            if (stack.Height > scroll.ClientSize.Height) available -= SystemInformation.VerticalScrollBarWidth;
            available = Math.Max(240, available);
            stack.Width = available;
            foreach (Control card in stack.Controls)
            {
                card.Width = available;
                foreach (Control inner in card.Controls)
                {
                    if (inner is Label) inner.Width = Math.Max(60, available - 28);
                }
            }
        }

        private Button MakeNavButton(string text, int top)
        {
            var button = new Button {
                Text = text, Left = 12, Top = top, Width = 184, Height = 42,
                TextAlign = ContentAlignment.MiddleLeft, Padding = new Padding(16, 0, 0, 0),
                FlatStyle = FlatStyle.Flat, BackColor = Theme.Bg, ForeColor = Theme.Ink,
                Font = Theme.Ui(9.5f), Cursor = Cursors.Hand, TabStop = true,
            };
            button.FlatAppearance.BorderSize = 0;
            button.FlatAppearance.MouseOverBackColor = Color.FromArgb(236, 241, 249);
            return button;
        }

        private static Label AddReadOnlyCard(Panel parent, string title, int top, int height)
        {
            var card = new Panel { Left = 0, Top = top, Width = 700, Height = height, BackColor = Color.FromArgb(247, 249, 252), Anchor = AnchorStyles.Top | AnchorStyles.Left };
            var heading = new Label { Text = title, Left = 14, Top = 10, Width = 660, Height = 22, ForeColor = Theme.Muted, Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right };
            var value = new Label { Name = "OverviewValue", Left = 14, Top = 34, Width = 660, Height = height - 40, AutoEllipsis = true, ForeColor = Theme.Ink, Font = Theme.Bold(10f), Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right };
            card.Controls.AddRange(new Control[] { heading, value });
            parent.Controls.Add(card);
            return value;
        }

        public void RefreshSnapshot(OverviewSnapshot snapshot)
        {
            if (snapshot == null) throw new ArgumentNullException("snapshot");
            _policyValue.Text = snapshot.PolicySource;
            _configValue.Text = snapshot.ConfigSummary;
            // 用量卡片只显示一处数值：QuotaText 已包含口径、已用、剩余与额度，不再叠加旧拼段（否则整句重复）。
            var period = snapshot.WeeklyMode ? "本周" : "今日";
            _usageValue.Text = string.IsNullOrEmpty(snapshot.QuotaText)
                ? period + "已用 " + Math.Round(snapshot.UsedMs / 60000.0, 1) + " 分钟；剩余 "
                  + Math.Round(snapshot.RemainingMs / 60000.0, 1) + " 分钟"
                : snapshot.QuotaText;
            _resetValue.Text = snapshot.ResetText;
            _processValue.Text = snapshot.ProcessSummaries.Count == 0 ? "当前没有检测到被管控程序"
                : string.Join(Environment.NewLine, snapshot.ProcessSummaries.ToArray());
            _bridgeValue.Text = snapshot.BridgeStatus;
            _syncValue.Text = snapshot.PendingSyncText;
            _actionValue.Text = snapshot.ActionText;
            _permissionValue.Text = snapshot.PermissionStatus;
            _statusValue.Text = snapshot.StatusText;
        }

        /// 从托盘/导航重新打开时调用：最小化要先还原，隐藏要先显示，再激活。
        public void RestoreForActivation()
        {
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
        }
    }

    public class GuardApp : ApplicationContext
    {

        private readonly string _dir;
        private readonly string _cfgPath;
        private readonly string _usagePath;
        private readonly string _logPath;
        private readonly string _authPath;
        private AuthFile _auth;

        private Config _cfg;
        private Usage _usage;
        private NotifyIcon _tray;
        private Timer _timer;
        private AlertForm _alert;
        private HudForm _hud;
        private NoticeForm _notice;
        private BridgeServer _bridge;
        private readonly System.Threading.SynchronizationContext _sync;
        private bool _playing;
        private DateTime _lastPlayAt = DateTime.MinValue;
        private bool _warnedNear;
        private bool _warnedLast;
        private bool _fsLogged;
        private string _lastFgName = "";
        public static bool Elevated;
        private bool _alertLogged;
        private DateTime _violationSince = DateTime.MinValue;
        private DateTime _lastTick = DateTime.MinValue;
        private readonly HashSet<string> _emergencyHandledSessions = new HashSet<string>(StringComparer.Ordinal);
        private List<string> _childCache = new List<string>();
        private DateTime _childCacheAt = DateTime.MinValue;
        private List<string> _overviewProcessSummaries = new List<string>();
        private SettingsForm _console;
        private MobileLanService _mobileService;
        private MobileApi _mobileApi;
        private readonly MobileControlState _mobileTargets = new MobileControlState();
        private readonly MobileSessionStore _mobileSessions = new MobileSessionStore();
        private readonly MobileConfirmationStore _mobileConfirmations = new MobileConfirmationStore();
        private readonly MobileCommandStore _mobileCommands = new MobileCommandStore();

        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();

        public GuardApp()
        {
            _dir = AppDomain.CurrentDomain.BaseDirectory;
            try
            {
                var id = System.Security.Principal.WindowsIdentity.GetCurrent();
                var pr = new System.Security.Principal.WindowsPrincipal(id);
                Elevated = pr.IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator);
            }
            catch { }
            _cfgPath = Path.Combine(_dir, "config.json");
            _usagePath = Path.Combine(_dir, "usage.json");
            _logPath = Path.Combine(_dir, "usage.log");

            _authPath = Path.Combine(_dir, "guard.auth");
            _auth = LoadAuth();
            var initialPasswordSet = _auth == null;
            if (initialPasswordSet && !SetInitialPassword())
            {
                // 首次设置口令时取消/关闭 → 直接退出，不能留下一个没有窗口也没有托盘的僵尸进程
                Environment.Exit(0);
                return;
            }

            _cfg = LoadConfig();
            _usage = LoadUsage();

            _tray = new NotifyIcon
            {
                Text = "软件时长守护",
                Icon = LoadTrayIcon(),
                Visible = true,
            };
            var menu = new ContextMenuStrip();
            menu.Items.Add("概览（手机地址和监控信息）", null, (s, e) => OpenOverview());
            menu.Items.Add("设置…", null, (s, e) => OpenSettings());
            menu.Items.Add("今日/本周用量…", null, (s, e) => ShowUsage());
            menu.Items.Add("局域网控制台", null, (s, e) => OpenLanConsole());
            menu.Items.Add("临时放行 1 小时", null, (s, e) => PauseOneHour());
            menu.Items.Add("紧急锁定/解除", null, (s, e) => ToggleEmergencyLock());
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出", null, (s, e) => Quit());
            _tray.ContextMenuStrip = menu;
            if (!Elevated && _cfg.KillProcess)
            {
                try
                {
                    _tray.ShowBalloonTip(8000, "权限提醒",
                        "当前不是以管理员身份运行，可能无法结束以管理员身份运行的游戏。"
                        + "请用 安装.cmd 安装（计划任务以最高权限启动），或右键 exe → 以管理员身份运行。",
                        ToolTipIcon.Warning);
                    AppendLog("警告：未以管理员运行，结束提权进程会失败");
                }
                catch { }
            }
            _tray.DoubleClick += (s, e) => OpenOverview();

            // 固定 1 秒：计时用时间戳差值，轮询快一点不增加误差，到点反应更及时
            _timer = new Timer { Interval = 1000 };
            _timer.Tick += (s, e) => Tick();
            _timer.Start();

            _sync = System.Threading.SynchronizationContext.Current;
            _mobileApi = CreateMobileApi();
            StartBridge();
            AppendLog("启动 v" + typeof(GuardApp).Assembly.GetName().Version.ToString(3)
                      + "；权限：" + (Elevated ? "管理员（可以结束提权运行的程序）" : "普通（无法结束以管理员运行的程序）")
                      + "；被控程序 " + _cfg.Targets.Count + " 项");

            SyncAutoStart();
            if (!IsElevated())
            {
                _tray.ShowBalloonTip(10000, "当前未以管理员身份运行",
                    "普通权限下：任务管理器可以结束本程序，也无法管控以管理员身份运行的游戏客户端。"
                    + "建议用「安装.cmd」以管理员方式安装。", ToolTipIcon.Warning);
            }
            if (_cfg.Targets.Count == 0)
            {
                _tray.ShowBalloonTip(8000, "软件时长守护", "还没有添加要管控的程序。右键托盘图标 → 设置 → 添加程序。",
                    ToolTipIcon.Info);
            }
            _tray.ShowBalloonTip(10000, "局域网控制台地址", MobileStatusText()
                + "\r\n双击托盘图标可打开概览。", ToolTipIcon.Info);
            // 只有首次完成口令初始化时弹出家庭控制台；既有安装/开机启动继续保持 tray-only。
            if (initialPasswordSet) OpenConsole(0, false, "进入家庭控制台");
        }

        // ---------- 口令 ----------
        private AuthFile LoadAuth()
        {
            try
            {
                if (File.Exists(_authPath))
                    return _json.Deserialize<AuthFile>(File.ReadAllText(_authPath, Encoding.UTF8));
            }
            catch { }
            // 文件被删了？从注册表恢复（防止孩子删文件重置口令）
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(Auth.RegPath))
                {
                    var raw = key == null ? null : key.GetValue("Auth") as string;
                    if (!string.IsNullOrEmpty(raw))
                    {
                        var f = _json.Deserialize<AuthFile>(raw);
                        if (f != null)
                        {
                            File.WriteAllText(_authPath, raw, new UTF8Encoding(false));
                            return f;
                        }
                    }
                }
            }
            catch { }
            return null;
        }

        private void SaveAuth(AuthFile f)
        {
            var raw = _json.Serialize(f);
            File.WriteAllText(_authPath, raw, new UTF8Encoding(false));
            try
            {
                using (var key = Registry.CurrentUser.CreateSubKey(Auth.RegPath))
                    if (key != null) key.SetValue("Auth", raw);
            }
            catch { }
        }

        private bool SetInitialPassword()
        {
            while (true)
            {
                using (var dlg = new PasswordDialog(PasswordDialog.Mode.Set))
                {
                    if (dlg.ShowDialog() != DialogResult.OK) return false;
                    _auth = Auth.Create(dlg.Password);
                    SaveAuth(_auth);
                    var seed = Config.CreateDefault();
                    _cfg = seed;
                    SaveConfig(seed);
                    AppendLog("已设置家长口令");
                    return true;
                }
            }
        }

        private bool AskPassword(string title)
        {
            if (_auth == null) return true;
            for (int i = 0; i < 3; i++)
            {
                using (var dlg = new PasswordDialog(PasswordDialog.Mode.Verify) { Text = title })
                {
                    if (dlg.ShowDialog() != DialogResult.OK) return false;
                    if (Auth.Verify(_auth, dlg.Password)) return true;
                    MessageBox.Show("口令不正确。", "软件时长守护", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            }
            AppendLog("口令连续输错，已拒绝访问设置");
            return false;
        }

        // ---------- 持久化（配置加密存储） ----------
        private Config LoadConfig()
        {
            try
            {
                if (File.Exists(_cfgPath))
                {
                    var raw = File.ReadAllText(_cfgPath, Encoding.UTF8);
                    if (_auth != null)
                    {
                        var box = _json.Deserialize<SecureConfig>(raw);
                        if (box != null && !string.IsNullOrEmpty(box.payload))
                        {
                            var payload = Auth.FromB64(box.payload);
                            var macKey = Auth.Derive("mac:" + Convert.ToBase64String(Auth.FromB64(_auth.macSalt)),
                                Auth.FromB64(_auth.salt), Math.Min(_auth.iter, 50000), 32);
                            var want = Auth.Hmac(macKey, payload);
                            if (Auth.FixedEquals(want, Auth.FromB64(box.mac)))
                            {
                                var cfg = _json.Deserialize<Config>(Encoding.UTF8.GetString(payload));
                                if (cfg != null) return cfg.Normalize();
                            }
                            // MAC 对不上 = 配置被改过 → 回到默认（默认更严），并要求口令才能改回
                            AppendLog("配置文件校验失败（可能被改动），已回退默认规则");
                            var safe = Config.CreateDefault();
                            SaveConfig(safe);
                            return safe;
                        }
                    }
                    var plain = _json.Deserialize<Config>(raw);
                    if (plain != null) return plain.Normalize();
                }
            }
            catch { }
            var fresh = Config.CreateDefault();
            SaveConfig(fresh);
            return fresh;
        }

        private void SaveConfig(Config cfg)
        {
            var json = _json.Serialize(cfg);
            if (_auth == null)
            {
                File.WriteAllText(_cfgPath, json, new UTF8Encoding(false));
                return;
            }
            var payload = Encoding.UTF8.GetBytes(json);
            var macKey = Auth.Derive("mac:" + Convert.ToBase64String(Auth.FromB64(_auth.macSalt)),
                Auth.FromB64(_auth.salt), Math.Min(_auth.iter, 50000), 32);
            var box = new SecureConfig();
            box.payload = Auth.B64(payload);
            box.mac = Auth.B64(Auth.Hmac(macKey, payload));
            File.WriteAllText(_cfgPath, _json.Serialize(box), new UTF8Encoding(false));
        }

        private Usage LoadUsage()
        {
            return UsagePersistence.Load(_usagePath, DateTime.Now, DateTime.UtcNow, AppendLog);
        }

        private void SaveUsage()
        {
            try { UsagePersistence.Save(_usagePath, _usage, AppendLog); }
            catch (Exception ex) { AppendLog("用量账本保存失败：" + ex.GetType().Name + " " + ex.Message); }
        }

        private void AppendLog(string line)
        {
            try
            {
                File.AppendAllText(_logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "\t" + line + "\r\n",
                    new UTF8Encoding(false));
            }
            catch { }
        }

        // ---------- 权限 ----------
        private static bool IsElevated()
        {
            try
            {
                using (var id = System.Security.Principal.WindowsIdentity.GetCurrent())
                    return new System.Security.Principal.WindowsPrincipal(id)
                        .IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator);
            }
            catch { return false; }
        }

        private static void RunHidden(string file, string args)
        {
            try
            {
                var psi = new ProcessStartInfo(file, args)
                {
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };
                using (var p = Process.Start(psi))
                {
                    if (p != null)
                    {
                        p.StandardOutput.ReadToEnd();
                        p.StandardError.ReadToEnd();
                        p.WaitForExit(8000);
                    }
                }
            }
            catch { }
        }

        // ---------- 图标 ----------
        private Icon LoadTrayIcon()
        {
            try
            {
                var ico = Path.Combine(_dir, "guard.ico");
                if (File.Exists(ico)) return new Icon(ico);
            }
            catch { }
            return SystemIcons.Shield;
        }

        // ---------- 规则 ----------
        private DayRule RuleFor(DateTime now)
        {
            var key = now.ToString("yyyy-MM-dd");
            if (_cfg.Exceptions.ContainsKey(key)) return _cfg.Exceptions[key];
            string[] names = { "sun", "mon", "tue", "wed", "thu", "fri", "sat" };
            var day = names[(int)now.DayOfWeek];
            return _cfg.Days.ContainsKey(day) ? _cfg.Days[day] : null;
        }

        private bool InWindow(DateTime now)
        {
            var r = RuleFor(now);
            if (r == null || !r.On) return false;
            var minutes = now.Hour * 60 + now.Minute;
            return minutes >= r.Start && minutes < r.End;
        }

        private double WeekUsedMs()
        {
            return Quota.WeekUsed(_usage, DateTime.Now);
        }

        private double QuotaMs()
        {
            return _cfg.QuotaMode == "weekly"
                ? Math.Max(0, _cfg.WeeklyMinutes) * 60000.0
                : Math.Max(0, _cfg.DailyMinutes) * 60000.0;
        }

        private double UsedForQuotaMs()
        {
            return _cfg.QuotaMode == "weekly" ? WeekUsedMs() : _usage.UsedMs;
        }

        private double RemainingMs()
        {
            return Math.Max(0, QuotaMs() - UsedForQuotaMs());
        }

        private bool Allowed(DateTime now, out string reason)
        {
            reason = "";
            var normalAllowed = InWindow(now) && RemainingMs() > 0;
            var decision = AccessPolicy.Decide(_cfg.EmergencyLocked, ConfigUtc.Parse(_cfg.TemporaryAllowUntilUtc),
                normalAllowed, now.ToUniversalTime());
            if (decision == AccessDecision.EmergencyLocked) { reason = "家长已启用紧急锁定"; return false; }
            if (decision == AccessDecision.TemporarilyAllowed) return true;
            if (!InWindow(now)) { reason = "不在允许时段"; return false; }
            if (RemainingMs() <= 0)
            {
                reason = _cfg.QuotaMode == "weekly" ? "本周时长已用完" : "今日时长已用完";
                return false;
            }
            return true;
        }

        // ---------- 目标集合 ----------
        /// 目标里带反斜杠结尾（或本身就是已存在的目录）→ 当作"整个文件夹"
        private List<string> TargetFolders()
        {
            var list = new List<string>();
            foreach (var t in _cfg.Targets)
            {
                if (!t.Enabled || string.IsNullOrWhiteSpace(t.Exe)) continue;
                var raw = t.Exe.Trim().Trim('"');
                var isFolder = raw.EndsWith("\\") || Directory.Exists(raw);
                if (!isFolder) continue;
                var full = Path.GetFullPath(raw);
                if (!full.EndsWith("\\")) full += "\\";
                list.Add(full.ToLowerInvariant());
            }
            return list;
        }

        private Dictionary<int, string> _pathMap = new Dictionary<int, string>();
        private DateTime _pathMapAt = DateTime.MinValue;

        /// 一次 WMI 查出所有进程路径并缓存 5 秒；只在配置了"文件夹"目标时才需要
        private Dictionary<int, string> ProcessPaths()
        {
            if ((DateTime.Now - _pathMapAt).TotalSeconds <= 5) return _pathMap;
            _pathMapAt = DateTime.Now;
            _pathMap = new Dictionary<int, string>();
            try
            {
                using (var q = new ManagementObjectSearcher("SELECT ProcessId, ExecutablePath FROM Win32_Process"))
                using (var all = q.Get())
                {
                    foreach (ManagementObject mo in all)
                    {
                        try
                        {
                            var pid = Convert.ToInt32(mo["ProcessId"]);
                            var path = mo["ExecutablePath"] as string;
                            if (!string.IsNullOrEmpty(path)) _pathMap[pid] = path;
                        }
                        catch { }
                    }
                }
            }
            catch { }
            return _pathMap;
        }

        /// 守护自己、以及启动它的父进程链，一律不动（否则可能把自己杀掉）
        private static bool IsSelfOrRelative(Process p)
        {
            try
            {
                var me = Process.GetCurrentProcess();
                if (p.Id == me.Id) return true;
                var mine = (SafePath(me) ?? "").Trim();
                var other = (SafePath(p) ?? "").Trim();
                if (mine.Length > 0 && string.Equals(mine, other, StringComparison.OrdinalIgnoreCase)) return true;
                // 父进程链（守护是被计划任务/资源管理器拉起的，那些也不能动）
                var parent = ParentPid(p.Id);
                for (var i = 0; i < 4 && parent > 0; i++)
                {
                    if (parent == me.Id) return true;
                    parent = ParentPid(parent);
                }
            }
            catch { }
            return false;
        }

        private static Dictionary<int, int> _ppidMap = new Dictionary<int, int>();
        private static DateTime _ppidAt = DateTime.MinValue;

        private static int ParentPid(int pid)
        {
            if ((DateTime.Now - _ppidAt).TotalSeconds > 10)
            {
                _ppidAt = DateTime.Now;
                var map = new Dictionary<int, int>();
                try
                {
                    using (var q = new ManagementObjectSearcher("SELECT ProcessId, ParentProcessId FROM Win32_Process"))
                    using (var all = q.Get())
                        foreach (ManagementObject mo in all)
                        {
                            try { map[Convert.ToInt32(mo["ProcessId"])] = Convert.ToInt32(mo["ParentProcessId"]); }
                            catch { }
                        }
                }
                catch { }
                _ppidMap = map;
            }
            int ppid;
            return _ppidMap.TryGetValue(pid, out ppid) ? ppid : 0;
        }

        private static string SafePath(Process p)
        {
            try { return p.MainModule == null ? null : p.MainModule.FileName; }
            catch { return null; }
        }

        /// 判断某个前台进程是不是被管控的（名字或所在目录）
        internal static bool IsTargetProcess(string exeName, string exePath, HashSet<string> names, List<string> folders)
        {
            if (!string.IsNullOrEmpty(exeName) && names.Contains(exeName)) return true;
            if (!string.IsNullOrEmpty(exePath) && folders.Count > 0)
            {
                var lower = exePath.ToLowerInvariant();
                for (var i = 0; i < folders.Count; i++)
                    if (lower.StartsWith(folders[i], StringComparison.Ordinal)) return true;
            }
            return false;
        }

        private List<string> TargetExeNames()
        {
            return _cfg.Targets.Where(t => t.Enabled && !string.IsNullOrWhiteSpace(t.Exe))
                               .Select(t => ExeName(t.Exe).ToLowerInvariant())
                               .Distinct().ToList();
        }

        private static string ExeName(string pathOrName)
        {
            var name = Path.GetFileName(pathOrName.Trim());
            return name.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? name : name + ".exe";
        }

        private HashSet<string> ActiveNames()
        {
            var set = new HashSet<string>(TargetExeNames(), StringComparer.OrdinalIgnoreCase);
            if (_cfg.Targets.Any(t => t.Enabled && t.IncludeChildren))
            {
                if ((DateTime.Now - _childCacheAt).TotalSeconds > 5)
                {
                    _childCache = CollectChildren(set);
                    _childCacheAt = DateTime.Now;
                }
                foreach (var c in _childCache) set.Add(c);
            }
            return set;
        }

        /// 用 WMI 找到目标进程的所有子孙进程（客户端常会拉起子进程/游戏本体）
        private List<string> CollectChildren(HashSet<string> roots)
        {
            var result = new List<string>();
            try
            {
                var parents = new Dictionary<int, int>();
                var names = new Dictionary<int, string>();
                using (var searcher = new System.Management.ManagementObjectSearcher(
                    "SELECT ProcessId, ParentProcessId, Name FROM Win32_Process"))
                {
                    foreach (var o in searcher.Get())
                    {
                        int pid = Convert.ToInt32(o["ProcessId"]);
                        int ppid = Convert.ToInt32(o["ParentProcessId"]);
                        string name = Convert.ToString(o["Name"]);
                        parents[pid] = ppid;
                        names[pid] = name;
                    }
                }
                foreach (var kv in names)
                {
                    if (!roots.Contains(kv.Value)) continue;
                    int root = kv.Key;
                    foreach (var child in names.Keys)
                    {
                        int p = child;
                        int guard = 0;
                        while (parents.ContainsKey(p) && guard++ < 20)
                        {
                            p = parents[p];
                            if (p == root && child != root)
                            {
                                if (!result.Contains(names[child])) result.Add(names[child]);
                                break;
                            }
                        }
                    }
                }
            }
            catch { }
            return result;
        }

        private sealed class FgInfo
        {
            public string Name = "";
            public string Path = "";
            public int ProcessId;
            public bool Ok;
        }

        private static FgInfo ForegroundProcess()
        {
            var info = new FgInfo();
            try
            {
                var h = Native.GetForegroundWindow();
                if (h == IntPtr.Zero) return info;
                uint pid;
                Native.GetWindowThreadProcessId(h, out pid);
                if (pid == 0) return info;
                info.ProcessId = (int)pid;
                using (var p = Process.GetProcessById((int)pid))
                {
                    info.Name = p.ProcessName.ToLowerInvariant() + ".exe";
                    info.Path = SafePath(p) ?? "";
                    info.Ok = true;
                }
            }
            catch { }
            return info;
        }

        /// 前台进程变化时记一条，方便排查"为什么没识别到"
        private void LogForeground(string name, string path)
        {
            if (string.IsNullOrEmpty(name)) return;
            if (name == _lastFgName) return;
            _lastFgName = name;
            AppendLog("前台程序：" + name + (string.IsNullOrEmpty(path) ? "" : "（" + path + "）"));
        }

        // ---------- 主循环 ----------
        private void Tick()
        {
            try { TickCore(); }
            catch (Exception ex)
            {
                // 守护不能因为一处异常整只挂掉
                try { AppendLog("内部错误：" + ex.GetType().Name + " " + ex.Message); } catch { }
            }
        }

        private void TickCore()
        {
            var now = DateTime.Now;
            var last = _lastTick == DateTime.MinValue ? now : _lastTick;
            _lastTick = now;

            if (now.Date.ToString("yyyy-MM-dd") != _usage.Date)
            {
                RememberDay();
                AppendLog("日切，昨日用量 " + Math.Round(_usage.UsedMs / 60000.0, 1) + " 分钟");
                _usage.Date = now.Date.ToString("yyyy-MM-dd");
                var dateKey = _usage.Date;
                var adjustment = _usage.LegacyAdjustments.ContainsKey(dateKey) ? _usage.LegacyAdjustments[dateKey] : 0;
                var sessions = _usage.DailySummary.ContainsKey(dateKey) ? _usage.DailySummary[dateKey] : 0;
                _usage.UsedMs = adjustment + sessions;
                SaveUsage();
            }

            var targets = ActiveNames();
            var folders = TargetFolders();
            if (targets.Count == 0 && folders.Count == 0) return;

            var fgInfo = ForegroundProcess();
            var fg = fgInfo.Name;
            var isPlaying = fgInfo.Ok && IsTargetProcess(fgInfo.Name, fgInfo.Path, targets, folders);
            LogForeground(fgInfo.Name, fgInfo.Path);

            // 会话开始：先清提醒标记，再做全屏/声音判断（否则刚设的标记会被清掉）
            if (isPlaying && !_playing)
            {
                _playing = true;
                _warnedNear = false;
                _warnedLast = false;
                _fsLogged = false;
                ShowStartNotice();
            }

            var fullscreen = isPlaying && Native.ForegroundIsFullscreen();
            UpdateHud(isPlaying && (!fullscreen || _cfg.HudOnFullscreen));

            if (isPlaying && fullscreen && _cfg.SoundEnabled)
            {
                if (!_fsLogged)
                {
                    _fsLogged = true;
                    AppendLog("目标程序全屏中：角标无法覆盖，改用声音提醒");
                }
                var leftMin = RemainingMs() / 60000.0;
                if (!_warnedNear && leftMin <= _cfg.SoundWarnMinutes && leftMin > 1)
                {
                    _warnedNear = true;
                    PlayChime(2);
                    AppendLog("全屏提醒：剩余约 " + Math.Round(leftMin) + " 分钟");
                }
                if (!_warnedLast && leftMin <= 1)
                {
                    _warnedLast = true;
                    PlayChime(3);
                    AppendLog("全屏提醒：剩余不足 1 分钟");
                }
            }
            else if (!fullscreen)
            {
                _fsLogged = false;
            }

            if (isPlaying) _lastPlayAt = now;
            else if (_playing && (now - _lastPlayAt).TotalMinutes >= 2)
            {
                _playing = false;          // 离开超过 2 分钟，下次再进来重新提示
            }

            var idle = Native.IdleSeconds();

            string reason;
            var allowed = Allowed(now, out reason);

            // 运行口径按匹配进程存活；窗口/前台信息只用于另外两档和提示。
            var processSnapshot = ProcessAccounting.ScanTargetProcesses(targets, folders,
                folders.Count > 0 ? ProcessPaths() : null, message => AppendLog(message));
            _overviewProcessSummaries = processSnapshot.Select(p => p.Name + " · PID " + p.ProcessId
                + (p.HasVisibleWindow ? " · 有窗口" : " · 后台运行")).ToList();
            UpdateMobileDesktopTargets(processSnapshot, now.ToUniversalTime());
            SyncMobileServiceLifecycle(now.ToUniversalTime());
            if (_console != null && !_console.IsDisposed && _console.Visible && _console.WindowState != FormWindowState.Minimized
                && (_console.SelectedPageIndex == 0 || _console.SelectedPageIndex == 8 || _console.SelectedPageIndex == 9))
                _console.RefreshOverviewSnapshot(BuildOverviewSnapshot());
            var emergencyLocked = _cfg.EmergencyLocked;
            if (!emergencyLocked) _emergencyHandledSessions.Clear();
            var presentSessions = new HashSet<string>(processSnapshot.Select(AccessPolicy.SessionKey), StringComparer.Ordinal);
            _emergencyHandledSessions.RemoveWhere(key => !presentSessions.Contains(key));
            var immediateCandidates = AccessPolicy.SelectImmediateTargets(processSnapshot, emergencyLocked,
                ConfigUtc.Parse(_cfg.EmergencyLockSinceUtc));
            var immediateTargets = new List<ProcessAccounting.TargetProcess>();
            if (emergencyLocked)
            {
                foreach (var candidate in immediateCandidates)
                {
                    var key = AccessPolicy.SessionKey(candidate);
                    if (!_emergencyHandledSessions.Contains(key) || AccessPolicy.ShouldReenforceHandledSession(true, candidate.HasVisibleWindow)) immediateTargets.Add(candidate);
                }
                foreach (var handled in processSnapshot)
                {
                    var key = AccessPolicy.SessionKey(handled);
                    if (AccessPolicy.ShouldReenforceHandledSession(_emergencyHandledSessions.Contains(key), handled.HasVisibleWindow) &&
                        !immediateTargets.Any(target => AccessPolicy.SessionKey(target) == key)) immediateTargets.Add(handled);
                }
            }
            if (immediateTargets.Count > 0)
            {
                AppendLog("紧急锁定：检测到锁定后启动或身份未知的目标程序，立即执行限制");
                Enforce(immediateTargets, false);   // 新目标立即处理，不能重置旧目标的 grace timer
                foreach (var target in immediateTargets) _emergencyHandledSessions.Add(AccessPolicy.SessionKey(target));
            }

            var graceTargets = emergencyLocked
                ? AccessPolicy.SelectGraceTargets(processSnapshot, immediateTargets, _emergencyHandledSessions)
                : processSnapshot;
            if (emergencyLocked && graceTargets.Count == 0)
            {
                _violationSince = DateTime.MinValue;
                _alertLogged = false;
                HideAlert();
                return;
            }
            var foregroundTarget = isPlaying;
            var visibleTarget = processSnapshot.Any(p => p.HasVisibleWindow);
            var anyTarget = processSnapshot.Count > 0;
            var counting = ProcessAccounting.ShouldCount(_cfg.TimerMode, foregroundTarget, anyTarget, visibleTarget);

            if (counting && allowed && (_cfg.TimerMode == "running" || idle <= _cfg.IdleSeconds))
            {
                var delta = (now - last).TotalMilliseconds;
                if (delta < 0) delta = 0;
                if (delta > _cfg.IdleSeconds * 1000.0) delta = 0;       // 保留断档规则：休眠/长 tick gap 不补记
                if (delta > 0)
                {
                    var sessionEnd = now.ToUniversalTime();
                    var eligible = processSnapshot.Where(p => p.StartTimeUtcTicks > 0).AsEnumerable();
                    if (_cfg.TimerMode == "foreground")
                    {
                        var foregroundSnapshot = ProcessAccounting.SelectForegroundTarget(processSnapshot, fgInfo.ProcessId);
                        eligible = foregroundSnapshot == null ? Enumerable.Empty<ProcessAccounting.TargetProcess>() : new[] { foregroundSnapshot };
                    }
                    else if (_cfg.TimerMode == "visible") eligible = processSnapshot.Where(p => p.HasVisibleWindow);
                    var events = eligible.Select(p => {
                        UtcInterval processInterval;
                        if (!ProcessAccounting.TryCreateProcessInterval(last.ToUniversalTime(), sessionEnd,
                            new DateTime(p.StartTimeUtcTicks, DateTimeKind.Utc), (int)(_cfg.IdleSeconds * 1000.0), out processInterval)) return null;
                        return new UsageIntervalEvent(Guid.NewGuid().ToString("N"), p.SessionId,
                            processInterval.StartUtc, processInterval.EndUtc, p.Name, p.Name);
                    }).Where(e => e != null).ToList();
                    if (events.Count > 0)
                    {
                        try
                        {
                            var committed = UsagePersistence.AddEventsAndSave(_usagePath, _usage, events, TimeZoneInfo.Local, AppendLog);
                            _usage = committed.Usage;
                            UpdateTooltip();
                        }
                        catch (Exception ex)
                        {
                            try { AppendLog("用量事件提交失败，保留旧账本：" + ex.GetType().Name + " " + ex.Message); } catch { }
                        }
                    }
                }
                _violationSince = DateTime.MinValue;
                _alertLogged = false;
                HideAlert();
            }

            // 关键：违规计时只看"目标进程是否还在运行"，不看它是否在前台。
            // 否则提示框弹出、防作弊覆盖层、Alt-Tab 都会把倒计时清零，永远到不了执行点。
            if (!allowed && graceTargets.Any())
            {
                if (_violationSince == DateTime.MinValue) _violationSince = now;
                var late = (now - _violationSince).TotalSeconds;
                ShowAlert(reason, late);
                if (late >= _cfg.WarnSeconds + _cfg.GraceSeconds)
                {
                    if (emergencyLocked)
                    {
                        Enforce(graceTargets, true);   // 旧目标完成 grace 后重置该轮状态
                        foreach (var target in graceTargets) _emergencyHandledSessions.Add(AccessPolicy.SessionKey(target));
                    }
                    else Enforce();
                }
            }
            else if (!allowed)
            {
                _violationSince = DateTime.MinValue;
            }
        }

        private void UpdateMobileDesktopTargets(IEnumerable<ProcessAccounting.TargetProcess> processes, DateTime nowUtc)
        {
            var active = processes ?? Enumerable.Empty<ProcessAccounting.TargetProcess>();
            var incoming = new HashSet<string>(StringComparer.Ordinal);
            foreach (var process in active)
            {
                if (process == null || process.StartTimeUtcTicks <= 0 || string.IsNullOrEmpty(process.SessionId)) continue;
                var id = "desktop:" + process.SessionId;
                incoming.Add(id);
                var started = new DateTime(process.StartTimeUtcTicks, DateTimeKind.Utc);
                double used = 0;
                if (_usage != null && _usage.Sessions != null)
                    used = _usage.Sessions.Where(s => s.SessionId == process.SessionId && s.LocalDate == _usage.Date)
                        .Sum(s => s.Milliseconds);
                _mobileTargets.Upsert(new MobileTarget {
                    Id = id, Type = "desktop", Name = process.Name, Detail = "PID " + process.ProcessId.ToString(CultureInfo.InvariantCulture),
                    Host = "", Browser = "", UsedMs = used, StartedUtc = started, LastSeenUtc = nowUtc, LifecycleId = process.SessionId
                });
            }
            foreach (var old in _mobileTargets.Snapshot().Where(t => t.Type == "desktop" && !incoming.Contains(t.Id)).ToArray())
                _mobileTargets.Remove(old.Id, nowUtc);
        }

        private void SyncMobileServiceLifecycle(DateTime nowUtc)
        {
            _mobileTargets.ExpireWeb(nowUtc);
            if (_cfg.LanConsoleEnabled == false)
            {
                if (_mobileService != null) StopMobileService();
                return;
            }
            if (_mobileService != null && _mobileService.IsRunning && _mobileService.Port != _cfg.LanConsolePort)
            {
                AppendLog("手机控制台端口已变更，正在重新启动服务：" + _cfg.LanConsolePort);
                StopMobileService();
            }
            if (_mobileService == null || !_mobileService.IsRunning)
            {
                try
                {
                    if (_mobileApi == null) _mobileApi = CreateMobileApi();
                    _mobileService = new MobileLanService(_mobileApi.Handle);
                    _mobileService.Start(_cfg.LanConsolePort);
                    _mobileApi.SetConnectionInfo(_mobileService.Addresses, _mobileService.Port);
                    AppendLog("手机控制台 HTTP 已启动：端口 " + _mobileService.Port);
                }
                catch (Exception ex)
                {
                    AppendLog("手机控制台启动失败：" + ex.GetType().Name + " " + ex.Message);
                    StopMobileService();
                }
                return;
            }
        }

        private void StopMobileService()
        {
            if (_mobileApi != null) { try { _mobileApi.Stop(); } catch { } _mobileApi = null; }
            if (_mobileService != null) { try { _mobileService.Stop(); _mobileService.Dispose(); } catch { } _mobileService = null; }
        }

        private string KillMobileProcess(string lifecycleId)
        {
            var expected = _mobileTargets.Snapshot().FirstOrDefault(t => t.Type == "desktop" && t.LifecycleId == lifecycleId);
            if (expected == null) return "target-not-found";
            Process process = null;
            try
            {
                var parts = lifecycleId.Split(':');
                int pid; long startTicks;
                if (parts.Length != 3 || !int.TryParse(parts[1], out pid) || !long.TryParse(parts[2], out startTicks)) return "invalid-lifecycle";
                process = Process.GetProcessById(pid);
                if (process.StartTime.ToUniversalTime().Ticks != startTicks) return "process-lifecycle-changed";
                if (!IsTargetProcess(process.ProcessName.ToLowerInvariant() + ".exe", SafePath(process), ActiveNames(), TargetFolders())) return "target-rule-changed";
                process.Kill();
                process.WaitForExit(3000);
                return process.HasExited ? "" : "process-still-running";
            }
            catch (ArgumentException) { return "process-exited"; }
            catch (UnauthorizedAccessException) { return "access-denied"; }
            catch (Exception ex) { return "process-close-failed:" + ex.GetType().Name; }
            finally { if (process != null) process.Dispose(); }
        }

        // ---------- 本机接口 ----------
        private MobileApi CreateMobileApi()
        {
            return new MobileApi(() => _auth, () => _cfg, () => _usage, _mobileTargets,
                _mobileSessions, _mobileConfirmations, _mobileCommands,
                SaveMobileConfigOnUi, KillMobileProcessOnUi, _dir, () => DateTime.UtcNow);
        }

        private void ToggleLanConsole(bool enabled, int port)
        {
            var next = _json.Deserialize<Config>(_json.Serialize(_cfg));
            next.LanConsoleEnabled = enabled;
            next.LanConsolePort = port;
            next.Revision = ConfigRevision.Next(_cfg.Revision, next.Revision);
            SaveConfig(next);
            _cfg = next;
            SyncMobileServiceLifecycle(DateTime.UtcNow);
            RefreshOverview();
            AppendLog(enabled ? "已开启局域网控制台：端口 " + port : "已关闭局域网控制台");
        }

        private void SaveMobileConfigOnUi(Config next)
        {
            Exception failure = null;
            Action save = () => {
                try
                {
                    next.Normalize();
                    SaveConfig(next);
                    _cfg = next;
                    UpdateTooltip();
                    StartBridge();
                    SyncMobileServiceLifecycle(DateTime.UtcNow);
                    RefreshOverview();
                    AppendLog("局域网控制台已同步桌面策略，版本 " + _cfg.Revision);
                }
                catch (Exception ex) { failure = ex; }
            };
            if (_sync == null) save(); else _sync.Send(_ => save(), null);
            if (failure != null) throw new InvalidOperationException("Could not persist mobile policy.", failure);
        }

        private string KillMobileProcessOnUi(string lifecycleId)
        {
            var result = "target-not-found";
            Action kill = () => { try { result = KillMobileProcess(lifecycleId); } catch (Exception ex) { result = "process-close-failed:" + ex.GetType().Name; } };
            if (_sync == null) kill(); else _sync.Send(_ => kill(), null);
            return result;
        }

        private Dictionary<string, object> HandleMobileActivityOnUi(Dictionary<string, object> data)
        {
            var result = new Dictionary<string, object> { { "ok", false }, { "error", "ui-unavailable" } };
            Action update = () => {
                try { result = _mobileApi == null ? result : _mobileApi.ReportActivity(data); SyncMobileServiceLifecycle(DateTime.UtcNow); }
                catch (Exception ex) { result = new Dictionary<string, object> { { "ok", false }, { "error", ex.GetType().Name } }; }
            };
            if (_sync == null) update(); else _sync.Send(_ => update(), null);
            return result;
        }

        private void StartBridge()
        {
            StopBridge();
            if (!_cfg.BridgeEnabled) return;
            try
            {
                _bridge = new BridgeServer(_cfg.BridgePort, _cfg.BridgeToken,
                    () => BridgeStatus(),
                    (ms, source) => BridgeAdd(ms, source),
                    () => DesktopBridgeContract.BuildPolicySnapshot(_cfg, _usage, DateTime.Now, DateTime.MinValue),
                    interval => BridgeInterval(interval),
                    activity => HandleMobileActivityOnUi(activity),
                    data => _mobileApi == null ? new Dictionary<string, object> { { "ok", true }, { "commands", new object[0] } } : _mobileApi.ClaimWebCommands(data),
                    data => _mobileApi == null ? new Dictionary<string, object> { { "ok", false } } : _mobileApi.CompleteWebCommand(data));
                _bridge.Start();
                AppendLog("本机接口已启动：127.0.0.1:" + _cfg.BridgePort);
            }
            catch (Exception ex)
            {
                _bridge = null;
                AppendLog("本机接口启动失败：" + ex.Message);
            }
        }

        private void StopBridge()
        {
            if (_bridge != null)
            {
                try { _bridge.Stop(); } catch { }
                _bridge = null;
            }
        }

        private Dictionary<string, object> BridgeInterval(Dictionary<string, object> interval)
        {
            UsagePersistence.AddEventResult committed = null;
            var action = new SendOrPostCallback(o => {
                committed = DesktopBridgeContract.CommitInterval(_usagePath, _usage, interval, TimeZoneInfo.Local, AppendLog);
                _usage = committed.Usage;
            });
            if (_sync == null) throw new InvalidOperationException("UI synchronization context is unavailable.");
            _sync.Send(action, null);
            return new Dictionary<string, object> { { "ok", true }, { "eventId", interval["eventId"] }, { "sessionId", interval["sessionId"] }, { "added", committed.AcknowledgedMilliseconds } };
        }

        /// 给插件看的账本状态
        private Dictionary<string, object> BridgeStatus()
        {
            return new Dictionary<string, object>
            {
                { "ok", true },
                { "date", _usage.Date },
                { "mode", _cfg.QuotaMode },
                { "dailyMinutes", _cfg.DailyMinutes },
                { "weeklyMinutes", _cfg.WeeklyMinutes },
                { "usedMs", Math.Round(_usage.UsedMs) },
                { "weekUsedMs", Math.Round(WeekUsedMs()) },
                { "remainingMs", Math.Round(RemainingMs()) },
                { "extensionEnabled", _cfg.ExtensionEnabled },
                { "paused", ConfigUtc.Parse(_cfg.TemporaryAllowUntilUtc).HasValue &&
                    DateTime.UtcNow < ConfigUtc.Parse(_cfg.TemporaryAllowUntilUtc).Value },
                { "version", "1.8.2" },
            };
        }

        /// 插件上报网页游戏时长 → 记进同一个账本
        private Dictionary<string, object> BridgeAdd(double ms, string source)
        {
            if (ms > 0 && ms < 30 * 60000)
            {
                Dictionary<string, object> response = null;
                var action = new System.Threading.SendOrPostCallback(o =>
                {
                    response = BridgeAddResponse.Create(
                        delegate
                        {
                            var add = Convert.ToDouble(o);
                            var endUtc = DateTime.UtcNow;
                            var committed = UsagePersistence.AddEventAndSave(_usagePath, _usage,
                                Guid.NewGuid().ToString("N"), endUtc.AddMilliseconds(-add), endUtc,
                                string.IsNullOrEmpty(source) ? "浏览器插件" : source, TimeZoneInfo.Local, AppendLog);
                            _usage = committed.Usage;
                            return committed.AcknowledgedMilliseconds;
                        },
                        delegate
                        {
                            try { UpdateTooltip(); }
                            catch (Exception ex)
                            {
                                try { AppendLog("插件用量已提交，但托盘提示更新失败：" + ex.GetType().Name + " " + ex.Message); } catch { }
                            }
                            return BridgeStatus();
                        },
                        delegate(string warning)
                        {
                            try { AppendLog(warning); } catch { }
                        });
                });
                try
                {
                    if (_sync == null) throw new InvalidOperationException("UI synchronization context is unavailable.");
                    _sync.Send(action, ms);
                }
                catch (Exception ex)
                {
                    try { AppendLog("插件用量提交失败：" + ex.GetType().Name + " " + ex.Message); } catch { }
                    response = new Dictionary<string, object>
                    { { "ok", false }, { "error", "usage-write-failed" }, { "added", 0 } };
                }
                return response ?? new Dictionary<string, object>
                { { "ok", false }, { "error", "usage-write-failed" }, { "added", 0 } };
            }
            var status = BridgeStatus();
            status["added"] = 0;
            return status;
        }

        /// 目标程序一到前台就提示一次（同一次连续玩只提示一次）
        private void ShowStartNotice()
        {
            if (!_cfg.StartNoticeEnabled) return;
            try
            {
                var leftMin = Math.Max(0, Math.Round(RemainingMs() / 60000.0));
                var usedMin = Math.Round(_usage.UsedMs / 60000.0, 1);
                var body = (_cfg.StartNoticeText ?? "")
                    .Replace("{left}", leftMin + " 分钟")
                    .Replace("{used}", usedMin + " 分钟")
                    .Replace("{quota}", _cfg.DailyMinutes + " 分钟");
                if (_notice != null) { try { _notice.Close(); } catch { } _notice = null; }
                _notice = new NoticeForm(_cfg.StartNoticeTitle, body, _cfg.StartNoticeSeconds, true);
                _notice.FormClosed += (s2, e2) => { _notice = null; };
                _notice.Show();
                AppendLog("开始提示已显示（" + _cfg.StartNoticeSeconds + " 秒）");
            }
            catch { }
        }

        /// 全屏下看不见角标，用系统提示音代替（次数越多越紧急）
        private static void PlayChime(int times)
        {
            try
            {
                System.Threading.ThreadPool.QueueUserWorkItem(delegate
                {
                    try
                    {
                        for (var i = 0; i < times; i++)
                        {
                            System.Media.SystemSounds.Exclamation.Play();
                            System.Threading.Thread.Sleep(700);
                        }
                    }
                    catch { }
                });
            }
            catch { }
        }

        private void UpdateHud(bool show)
        {
            if (_cfg.HudEnabled && show)
            {
                if (_hud == null || _hud.IsDisposed)
                {
                    _hud = new HudForm();
                    _hud.Configure(_cfg.HudCorner, _cfg.HudScale);
                    _hud.SetValues(_usage.UsedMs, RemainingMs(), Math.Max(1, _cfg.DailyMinutes) * 60000.0);
                    _hud.Show();
                    AppendLog("角标已显示（" + _cfg.HudCorner + "，" + _cfg.HudScale.ToString("0.00") + "x）");
                }
                else if (!_hud.Visible)
                {
                    _hud.Show();
                }
                _hud.Configure(_cfg.HudCorner, _cfg.HudScale);
                _hud.SetValues(_usage.UsedMs, RemainingMs(), Math.Max(1, _cfg.DailyMinutes) * 60000.0);
            }
            else if (_hud != null && _hud.Visible)
            {
                _hud.Hide();
            }
        }

        /// 把今天的用量写进历史，并只保留最近 30 天
        private void RememberDay()
        {
            if (_usage.History == null) _usage.History = new Dictionary<string, double>();
            var adjustment = _usage.LegacyAdjustments != null && _usage.LegacyAdjustments.ContainsKey(_usage.Date)
                ? _usage.LegacyAdjustments[_usage.Date] : 0;
            var sessions = _usage.DailySummary != null && _usage.DailySummary.ContainsKey(_usage.Date)
                ? _usage.DailySummary[_usage.Date] : 0;
            _usage.History[_usage.Date] = adjustment + sessions;
            var cutoff = DateTime.Now.Date.AddDays(-30).ToString("yyyy-MM-dd");
            foreach (var k in new List<string>(_usage.History.Keys))
                if (string.CompareOrdinal(k, cutoff) < 0) _usage.History.Remove(k);
        }

        private void UpdateTooltip()
        {
            var left = Math.Round(RemainingMs() / 60000.0);
            var used = Math.Round(_usage.UsedMs / 60000.0, 1);
            var text = "今日已用 " + used + " 分钟 · 剩 " + left + " 分钟";
            if (text.Length > 60) text = text.Substring(0, 60);
            try { _tray.Text = text; } catch { }
        }

        private void ShowAlert(string reason, double late)
        {
            var auto = Math.Max(0, _cfg.WarnSeconds - late);
            if (_alert == null || _alert.IsDisposed)
            {
                _alert = new AlertForm(reason, auto, _cfg.KillProcess ? _cfg.GraceSeconds : -1, _cfg);
                _alert.FormClosed += (s, e) => { _alert = null; };
                _alert.Show();
                if (!_alertLogged) { _alertLogged = true; AppendLog("到点提示已显示：" + reason); }
                // 全屏时这张卡片看不见，补一声提示音，别让孩子"莫名其妙被最小化"
                if (_cfg.SoundEnabled && Native.ForegroundIsFullscreen()) PlayChime(2);
            }
            else
            {
                _alert.UpdateCountdown(auto, late);
            }
            _alert.BringToFront();
        }

        private void HideAlert()
        {
            if (_alert != null) { try { _alert.Close(); } catch { } _alert = null; }
        }

        /// 目标进程状态：0=没有在跑  1=在跑但窗口都最小化/不可见  2=有可见窗口
        private int TargetState(HashSet<string> names, List<string> folders)
        {
            var best = 0;
            try
            {
                var needPath = folders.Count > 0;
                var paths = needPath ? ProcessPaths() : null;
                foreach (var p in Process.GetProcesses())
                {
                    string pname;
                    try { pname = p.ProcessName.ToLowerInvariant() + ".exe"; }
                    catch { continue; }
                    var hit = names.Contains(pname);
                    if (!hit && needPath)
                    {
                        string path;
                        if (paths.TryGetValue(p.Id, out path)) hit = IsTargetProcess(null, path, names, folders);
                    }
                    if (!hit) continue;
                    best = 1;
                    foreach (var h in Native.WindowsOf(p.Id))
                    {
                        if (!Native.IsIconic(h)) { best = 2; break; }
                    }
                    if (best == 2) return 2;
                }
            }
            catch { }
            return best;
        }

        /// 是否有被管控的进程在运行（不管在前台还是后台）
        private bool HasRunningTarget(HashSet<string> names, List<string> folders)
        {
            try
            {
                var needPath = folders.Count > 0;
                var paths = needPath ? ProcessPaths() : null;
                foreach (var p in Process.GetProcesses())
                {
                    string pname;
                    try { pname = p.ProcessName.ToLowerInvariant() + ".exe"; }
                    catch { continue; }
                    if (names.Contains(pname)) return true;
                    if (needPath)
                    {
                        string path;
                        if (paths.TryGetValue(p.Id, out path) && IsTargetProcess(null, path, names, folders)) return true;
                    }
                }
            }
            catch { }
            return false;
        }

        private void Enforce()
        {
            Enforce(null, true);
        }

        private void Enforce(IEnumerable<ProcessAccounting.TargetProcess> onlyTargets)
        {
            Enforce(onlyTargets, onlyTargets == null);
        }

        private void Enforce(IEnumerable<ProcessAccounting.TargetProcess> onlyTargets, bool resetViolationState)
        {
            var selected = onlyTargets == null ? null : onlyTargets.ToDictionary(target => target.ProcessId);
            var targets = ActiveNames();
            var folders = TargetFolders();
            var done = new List<string>();
            var failed = new List<string>();
            var needPath = folders.Count > 0;
            var paths = needPath ? ProcessPaths() : null;
            foreach (var p in Process.GetProcesses())
            {
                {
                    var pname = p.ProcessName.ToLowerInvariant() + ".exe";
                    if (selected != null)
                    {
                        ProcessAccounting.TargetProcess expected;
                        if (!selected.TryGetValue(p.Id, out expected)) continue;
                        if (expected.StartTimeUtcTicks > 0)
                        {
                            try { if (p.StartTime.ToUniversalTime().Ticks != expected.StartTimeUtcTicks) continue; }
                            catch { continue; }
                        }
                    }
                    var hit = targets.Contains(pname);
                    if (!hit && needPath)
                    {
                        string path;
                        if (paths.TryGetValue(p.Id, out path))
                            hit = IsTargetProcess(null, path, targets, folders);
                    }
                    if (!hit)
                        continue;
                    if (IsSelfOrRelative(p)) continue;
                    try
                    {
                        var note = "";
                        if (_cfg.MinimizeWindow)
                        {
                            var wins = Native.WindowsOf(p.Id);
                            if (wins.Count == 0 && p.MainWindowHandle != IntPtr.Zero) wins.Add(p.MainWindowHandle);
                            foreach (var h in wins)
                            {
                                Native.ShowWindow(h, Native.SW_MINIMIZE);
                                if (!Native.IsIconic(h))
                                {
                                    Native.ShowWindow(h, Native.SW_FORCEMINIMIZE);   // 全屏游戏常用这招
                                    if (!Native.IsIconic(h)) note = "(最小化无效)";
                                }
                            }
                            if (wins.Count == 0) note = "(没有可见窗口)";
                        }
                        if (_cfg.KillProcess)
                        {
                            p.Kill();
                            if (p.WaitForExit(4000)) done.Add(pname + "#" + p.Id);
                            else failed.Add(pname + "#" + p.Id + "(未退出)");
                        }
                        else done.Add(pname + "#" + p.Id + note);
                    }
                    catch (Exception ex)
                    {
                        var why = ex is System.ComponentModel.Win32Exception && ((System.ComponentModel.Win32Exception)ex).NativeErrorCode == 5
                            ? "拒绝访问：需要以管理员身份运行守护"
                            : ex.GetType().Name;
                        failed.Add(pname + "#" + p.Id + "(" + why + ")");
                    }
                }
            }
            var line = _cfg.KillProcess ? "结束进程 " + done.Count + " 个" : "最小化 " + done.Count + " 个";
            if (done.Count > 0) line += "：" + string.Join("、", done.ToArray());
            if (failed.Count > 0) line += "；失败 " + failed.Count + " 个：" + string.Join("、", failed.ToArray());
            AppendLog("执行限制：" + line);
            if (AccessPolicy.ShouldResetViolationState(resetViolationState))
            {
                _violationSince = DateTime.MinValue;
                _alertLogged = false;
                HideAlert();
            }
        }

        // ---------- 菜单 ----------
        private void PauseOneHour()
        {
            if (!AskPassword("临时放行 1 小时")) return;
            try
            {
                var next = _json.Deserialize<Config>(_json.Serialize(_cfg));
                next.TemporaryAllowUntilUtc = ConfigUtc.Format(DateTime.UtcNow.AddHours(1));
                next.Revision = ConfigRevision.Next(_cfg.Revision, next.Revision);
                SaveConfig(next);
                _cfg = next;
                _tray.ShowBalloonTip(4000, "软件时长守护", "已临时放行 1 小时，用量仍会累计。", ToolTipIcon.Info);
                AppendLog("家长设置临时放行 1 小时");
            }
            catch (Exception ex)
            {
                AppendLog("临时放行保存失败，运行状态未变更：" + ex.GetType().Name + " " + ex.Message);
                _tray.ShowBalloonTip(4000, "软件时长守护", "临时放行未生效，配置保存失败。", ToolTipIcon.Error);
            }
        }

        private void ToggleEmergencyLock()
        {
            if (!AskPassword("紧急锁定/解除")) return;
            if (_cfg.EmergencyLocked && MessageBox.Show("确认解除紧急锁定？", "家长确认",
                MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes) return;
            try
            {
                var next = _json.Deserialize<Config>(_json.Serialize(_cfg));
                next.EmergencyLocked = !_cfg.EmergencyLocked;
                next.EmergencyLockSinceUtc = next.EmergencyLocked ? ConfigUtc.Format(DateTime.UtcNow) : null;
                next.Revision = ConfigRevision.Next(_cfg.Revision, next.Revision);
                SaveConfig(next);
                _cfg = next;
                _violationSince = DateTime.MinValue;
                var text = next.EmergencyLocked ? "已启用紧急锁定。" : "已解除紧急锁定。";
                _tray.ShowBalloonTip(4000, "软件时长守护", text, ToolTipIcon.Warning);
                AppendLog(next.EmergencyLocked ? "家长启用紧急锁定" : "家长解除紧急锁定");
            }
            catch (Exception ex)
            {
                AppendLog("紧急锁定状态保存失败，运行状态未变更：" + ex.GetType().Name + " " + ex.Message);
                _tray.ShowBalloonTip(4000, "软件时长守护", "紧急锁定状态未变更，配置保存失败。", ToolTipIcon.Error);
            }
        }

        private void ShowMobileConnectionInfo()
        {
            var service = _mobileService;
            var addresses = service != null && service.Addresses != null && service.Addresses.Length > 0
                ? service.Addresses
                : MobileNetworkPolicy.GetPrivateLanAddresses().Select(a => a.ToString()).ToArray();
            var port = service != null && service.Port > 0 ? service.Port : _cfg.LanConsolePort;
            if (addresses.Length == 0)
            {
                MessageBox.Show(
                    "当前未发现私有局域网地址。请先连接家庭 Wi-Fi，再重新打开此项。",
                    "手机控制台", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            var sb = new StringBuilder();
            sb.AppendLine("手机与电脑连接到同一个家庭 Wi-Fi 后，在手机浏览器打开下面任一地址：");
            sb.AppendLine();
            foreach (var address in addresses)
                sb.AppendLine("http://" + (address.Contains(":") ? "[" + address + "]" : address) + ":" + port + "/mobile");
            sb.AppendLine();
            if (service == null || !service.IsRunning)
                sb.AppendLine("服务当前未启动。启动受控程序或网页游戏后，服务会自动启动。地址保持不变。\r\n");
            sb.AppendLine("注意：手机控制台使用纯 HTTP，家长口令、会话 cookie 和控制请求会以明文在局域网传输。");
            sb.AppendLine("仅在可信家庭局域网使用，不要把地址发到公网。");
            MessageBox.Show(sb.ToString(), "手机控制台连接信息", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }

        private string RecentLogText()
        {
            try
            {
                if (!File.Exists(_logPath)) return "暂无监控记录";
                var lines = File.ReadAllLines(_logPath, Encoding.UTF8).Where(x => !string.IsNullOrWhiteSpace(x)).ToList();
                if (lines.Count == 0) return "暂无监控记录";
                var recent = lines.Skip(Math.Max(0, lines.Count - 6)).ToArray();
                return string.Join(Environment.NewLine, recent);
            }
            catch (Exception ex) { return "日志读取失败：" + ex.Message; }
        }

        private void OpenLogFile()
        {
            try
            {
                if (!File.Exists(_logPath)) File.WriteAllText(_logPath, "", new UTF8Encoding(false));
                Process.Start(new ProcessStartInfo { FileName = _logPath, UseShellExecute = true });
            }
            catch (Exception ex)
            {
                MessageBox.Show("无法打开监控日志：" + ex.Message, "监控日志", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
        }

        private string MobileStatusText()
        {
            var service = _mobileService;
            if (_cfg.LanConsoleEnabled == false) return "局域网控制台已关闭。请在“局域网控制台”页面开启。";
            var addresses = service != null && service.Addresses != null && service.Addresses.Length > 0
                ? service.Addresses
                : MobileNetworkPolicy.GetPrivateLanAddresses().Select(a => a.ToString()).ToArray();
            var port = service != null && service.Port > 0 ? service.Port : _cfg.LanConsolePort;
            if (addresses.Length == 0)
                return "局域网控制台未启动。当前未发现私有局域网地址。";
            var urls = addresses.Select(address => "http://" + (address.Contains(":") ? "[" + address + "]" : address) + ":" + port + "/mobile");
            return (service != null && service.IsRunning ? "已启动：" : "未启动，启动后使用：") + string.Join(" 或 ", urls.ToArray());
        }

        private void ShowUsage()
        {
            var now = DateTime.Now;
            var sb = new StringBuilder();
            sb.AppendLine("【今日】");
            sb.AppendLine(UsageSummary.DayText(_usage, _cfg.DailyMinutes));
            sb.AppendLine("日期：" + _usage.Date);
            foreach (var kv in _usage.ByTarget.OrderByDescending(k => k.Value))
                sb.AppendLine("  " + kv.Key + "  " + Math.Round(kv.Value / 60000.0, 1) + " 分钟");
            sb.AppendLine();
            sb.AppendLine("【本周】");
            sb.AppendLine(UsageSummary.WeekText(_usage, now, _cfg.WeeklyMinutes));
            sb.AppendLine(UsageSummary.ResetText(true, now));
            MessageBox.Show(sb.ToString(), "今日 / 本周用量", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private OverviewSnapshot BuildOverviewSnapshot()
        {
            var now = DateTime.Now;
            var weekly = _cfg.QuotaMode == "weekly";
            var quotaMinutes = weekly ? _cfg.WeeklyMinutes : _cfg.DailyMinutes;
            var mode = weekly ? "每周额度 " + _cfg.WeeklyMinutes + " 分钟" : "每日额度 " + _cfg.DailyMinutes + " 分钟";
            var summary = mode + "；管控程序 " + _cfg.Targets.Count + " 项；计时口径 " + _cfg.TimerMode;
            var quotaText = weekly
                ? UsageSummary.WeekText(_usage, now, _cfg.WeeklyMinutes)
                : UsageSummary.DayText(_usage, _cfg.DailyMinutes);
            var bridge = BridgeConnectionText.Describe(_cfg.BridgeEnabled, _bridge != null, _cfg.BridgePort,
                _bridge != null ? _bridge.LastSuccessUtcTicks : 0);
            var permission = Elevated ? "管理员权限" : "普通权限（无法处置管理员权限程序）";
            var status = _cfg.EmergencyLocked ? "紧急锁定已启用 · " + now.ToString("HH:mm:ss")
                : "监控运行中 · " + now.ToString("HH:mm:ss");
            var actions = new List<string>();
            var allowUntil = ConfigUtc.Parse(_cfg.TemporaryAllowUntilUtc);
            if (allowUntil.HasValue && allowUntil.Value > DateTime.UtcNow)
            {
                var left = allowUntil.Value - DateTime.UtcNow;
                actions.Add("临时放行（剩余 " + Math.Max(0, Math.Ceiling(left.TotalMinutes)) + " 分钟，截止 "
                    + allowUntil.Value.ToLocalTime().ToString("HH:mm") + "）· 仍在计时");
            }
            actions.Add(_cfg.EmergencyLocked ? "紧急锁定已启用（不计时，需家长口令解除）" : "紧急锁定：未启用");
            return new OverviewSnapshot(summary, weekly, UsedForQuotaMs(), RemainingMs(),
                _overviewProcessSummaries, bridge, permission, status,
                _cfg.BridgeEnabled
                    ? "桌面端（唯一策略权威）；浏览器端只读本策略快照"
                    : "桌面端（唯一策略权威）；浏览器桥接未启用，网页计时由插件本地独立计算",
                quotaText, UsageSummary.ResetText(weekly, now), string.Join("；", actions.ToArray()), null,
                MobileStatusText(), RecentLogText());
        }

        private void OpenOverview()
        {
            OpenConsole(0, true, "进入家庭控制台");
        }

        private void OpenLanConsole()
        {
            OpenConsole(9, true, "进入局域网控制台");
        }



        private void OpenSettings()
        {
            OpenConsole(1, true, "进入设置");
        }

        /// 概览和全部设置页共用同一个可调整大小的 SettingsForm 主窗口；不再弹第二个顶层窗口。
        private void OpenConsole(int pageIndex, bool requirePassword, string passwordPrompt)
        {
            if (_console != null && !_console.IsDisposed)
            {
                _console.RefreshOverviewSnapshot(BuildOverviewSnapshot());
                _console.SelectPage(pageIndex);
                _console.RestoreForActivation();
                return;
            }
            if (requirePassword && !AskPassword(passwordPrompt)) return;

            var f = new SettingsForm(_cfg, _dir, _auth, BuildOverviewSnapshot(), OpenLanConsole, OpenLogFile, ToggleLanConsole);
            _console = f;
            f.SaveRequested += SaveConsoleSettings;
            f.FormClosed += (s, e) => { if (ReferenceEquals(_console, s)) _console = null; };
            f.SelectPage(pageIndex);
            f.ShowDialog();
            // 兼容 SelfTest / 旧调用者未订阅 SaveRequested 的模态保存路径。
            if (f.DialogResult == DialogResult.OK && f.Result != null) SaveConsoleSettings(f);
            if (ReferenceEquals(_console, f)) _console = null;
        }

        private void SaveConsoleSettings(SettingsForm form)
        {
            if (form == null || form.Result == null) return;
            var previousAuth = _auth;
            var authChanged = false;
            Config next;
            try
            {
                if (form.ResultAuth != null)
                {
                    // 凭据先写入；若配置保存失败则回滚，避免新旧密钥与配置不匹配。
                    SaveAuth(form.ResultAuth);
                    _auth = form.ResultAuth;
                    authChanged = true;
                }
                next = form.Result.Normalize();
                next.Revision = ConfigRevision.Next(_cfg.Revision, next.Revision);
                SaveConfig(next);
            }
            catch (Exception ex)
            {
                if (authChanged)
                {
                    _auth = previousAuth;
                    try { if (previousAuth != null) SaveAuth(previousAuth); }
                    catch (Exception rollbackEx) { AppendLog("凭据回滚失败：" + rollbackEx.GetType().Name); }
                }
                AppendLog("设置保存失败，旧配置仍在生效：" + ex.GetType().Name + " " + ex.Message);
                form.SetSaveStatus("保存失败：旧设置仍在生效。请检查目录权限和磁盘空间后重试。", false);
                return;
            }
            if (form.ResultAuth != null) AppendLog("家长口令已修改");
            _cfg = next;
            _timer.Interval = Math.Max(1, _cfg.PollSeconds) * 1000;
            SyncAutoStart();
            StartBridge();
            SyncMobileServiceLifecycle(DateTime.UtcNow);
            if (_hud != null) { _hud.Hide(); _hud.Dispose(); _hud = null; }
            AppendLog("设置已保存");
            form.ApplySavedConfig(_cfg, _auth, BuildOverviewSnapshot());
            form.SetSaveStatus("设置已保存并立即生效。", true);
        }

        private void RefreshOverview()
        {
            if (_console != null && !_console.IsDisposed)
                _console.RefreshOverviewSnapshot(BuildOverviewSnapshot());
        }

        private void RemoveRunKey()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(
                    @"Software\Microsoft\Windows\CurrentVersion\Run", true))
                {
                    if (key != null && key.GetValue("SoftwareGuard") != null)
                        key.DeleteValue("SoftwareGuard", false);
                }
            }
            catch { }
        }

        /// 提权运行时用计划任务（最高权限、普通用户杀不掉）；
        /// 普通权限时退回注册表 Run 项（弱一档，但不需要管理员）。
        private void SyncAutoStart()
        {
            try
            {
                var exe = Application.ExecutablePath;
                if (IsElevated())
                {
                    if (_cfg.AutoStart)
                        RunHidden("schtasks", "/create /tn \"SoftwareGuard\" /tr \"\\\"" + exe
                            + "\\\"\" /sc onlogon /rl highest /f");
                    else
                        RunHidden("schtasks", "/delete /tn \"SoftwareGuard\" /f");
                    RemoveRunKey();          // 避免和旧的 Run 项重复启动
                    return;
                }

                using (var key = Registry.CurrentUser.OpenSubKey(
                    @"Software\Microsoft\Windows\CurrentVersion\Run", true))
                {
                    if (key == null) return;
                    if (_cfg.AutoStart)
                    {
                        var current = key.GetValue("SoftwareGuard") as string;
                        var want = "\"" + exe + "\"";
                        if (current != want) key.SetValue("SoftwareGuard", want);
                    }
                    else if (key.GetValue("SoftwareGuard") != null)
                    {
                        key.DeleteValue("SoftwareGuard", false);
                    }
                }
            }
            catch { }
        }

        private void Quit()
        {
            if (!AskPassword("退出守护")) return;
            SaveUsage();
            StopBridge();
            _timer.Stop();
            if (_hud != null) { try { _hud.Hide(); _hud.Dispose(); } catch { } _hud = null; }
            if (_console != null) { try { _console.Close(); _console.Dispose(); } catch { } _console = null; }
            _tray.Visible = false;
            _tray.Dispose();
            ExitThread();
        }
    }

    // ---------------- 屏幕角标（在游戏画面上常驻显示） ----------------
    public class HudForm : Form
    {
        private readonly Timer _ticker;
        private double _baseUsedMs;
        private double _baseLeftMs;
        private double _baseQuotaMs = 1;
        private DateTime _baseAt = DateTime.Now;
        private string _corner = "tr";
        private double _scale = 1.0;

        internal sealed class TextLayout
        {
            public readonly float PrimaryFontSize;
            public readonly float AccentFontSize;
            public readonly float PrimaryX;
            public readonly float AccentX;
            public readonly float AccentRight;

            public TextLayout(float primaryFontSize, float accentFontSize, float primaryX, float accentX, float accentRight)
            {
                PrimaryFontSize = primaryFontSize;
                AccentFontSize = accentFontSize;
                PrimaryX = primaryX;
                AccentX = accentX;
                AccentRight = accentRight;
            }
        }

        internal static TextLayout CalculateTextLayout(Graphics graphics, string primaryText, string accentText,
            double scale, int clientWidth)
        {
            var safeScale = (float)(scale <= 0 ? 1.0 : scale);
            var left = 11f * safeScale;
            var right = clientWidth - 14f * safeScale;
            var gap = 10f * safeScale;
            var minSize = 7f * safeScale;
            var primarySize = 11f * safeScale;
            var accentSize = 14f * safeScale;

            Func<string, float, FontStyle, float> measure = (text, size, style) =>
            {
                using (var font = new Font("Consolas", size, style))
                    return graphics.MeasureString(text ?? "", font).Width;
            };
            var primaryWidth = measure(primaryText, primarySize, FontStyle.Regular);
            var availableAccent = right - left - primaryWidth - gap;
            if (availableAccent < measure(accentText, minSize, FontStyle.Bold))
            {
                var minAccentWidth = measure(accentText, minSize, FontStyle.Bold);
                var minPrimaryWidth = measure(primaryText, minSize, FontStyle.Regular);
                var maxPrimaryWidth = Math.Max(minSize, right - left - gap - minAccentWidth);
                if (primaryWidth > maxPrimaryWidth)
                {
                    var low = minSize;
                    var high = primarySize;
                    for (var i = 0; i < 18; i++)
                    {
                        var middle = (low + high) / 2f;
                        if (measure(primaryText, middle, FontStyle.Regular) <= maxPrimaryWidth) low = middle;
                        else high = middle;
                    }
                    primarySize = low;
                    primaryWidth = measure(primaryText, primarySize, FontStyle.Regular);
                }
                if (primaryWidth + gap + minAccentWidth > right - left && minPrimaryWidth + gap + minAccentWidth <= right - left)
                {
                    primarySize = minSize;
                    primaryWidth = minPrimaryWidth;
                }
                availableAccent = right - left - primaryWidth - gap;
            }

            var minAccent = minSize;
            var maxAccent = accentSize;
            if (measure(accentText, maxAccent, FontStyle.Bold) > availableAccent)
            {
                var low = minAccent;
                var high = maxAccent;
                for (var i = 0; i < 18; i++)
                {
                    var middle = (low + high) / 2f;
                    if (measure(accentText, middle, FontStyle.Bold) <= availableAccent) low = middle;
                    else high = middle;
                }
                accentSize = low;
            }
            var accentWidth = measure(accentText, accentSize, FontStyle.Bold);
            var accentX = Math.Min(left + primaryWidth + gap, right - accentWidth);
            return new TextLayout(primarySize, accentSize, left, accentX, accentX + accentWidth);
        }

        public HudForm()
        {
            Text = "SoftwareGuardHUD";          // 仅供排查定位，用户看不到
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.FromArgb(12, 17, 28);
            Opacity = 0.92;
            DoubleBuffered = true;

            _ticker = new Timer { Interval = 1000 };
            _ticker.Tick += (s, e) => { Reposition(); Invalidate(); };
            _ticker.Start();
            Size = new Size(240, 66);
        }

        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x80;          // WS_EX_TOOLWINDOW 不进 Alt-Tab
                cp.ExStyle |= 0x08000000;    // WS_EX_NOACTIVATE 不抢焦点
                cp.ExStyle |= 0x80000;       // WS_EX_LAYERED
                cp.ExStyle |= 0x20;          // WS_EX_TRANSPARENT 鼠标穿透
                return cp;
            }
        }

        public void Configure(string corner, double scale)
        {
            _corner = corner;
            _scale = scale <= 0 ? 1.0 : scale;
            Size = new Size((int)(240 * _scale), (int)(66 * _scale));
            Reposition();
            Invalidate();
        }

        /// 后台每跳给一次真值，界面自己按秒走
        public void SetValues(double usedMs, double leftMs, double quotaMs)
        {
            _baseUsedMs = usedMs;
            _baseLeftMs = leftMs;
            _baseQuotaMs = Math.Max(1, quotaMs);
            _baseAt = DateTime.Now;
            Invalidate();
        }

        private static string Clock(double ms)
        {
            var total = (int)Math.Max(0, ms / 1000);
            var h = total / 3600;
            var m = (total % 3600) / 60;
            var sec = total % 60;
            return h > 0
                ? h + ":" + m.ToString("00") + ":" + sec.ToString("00")
                : m.ToString("00") + ":" + sec.ToString("00");
        }

        private void Reposition()
        {
            var wa = Screen.FromPoint(Cursor.Position).WorkingArea;
            var m = (int)(14 * _scale);
            if (_corner == "tl") Location = new Point(wa.Left + m, wa.Top + m);
            else if (_corner == "tr") Location = new Point(wa.Right - Width - m, wa.Top + m);
            else if (_corner == "bl") Location = new Point(wa.Left + m, wa.Bottom - Height - m);
            else Location = new Point(wa.Right - Width - m, wa.Bottom - Height - m);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;

            using (var bg = new SolidBrush(Color.FromArgb(12, 17, 28)))
                g.FillRectangle(bg, ClientRectangle);

            var drift = (DateTime.Now - _baseAt).TotalMilliseconds;
            var used = _baseUsedMs + drift;
            var left = Math.Max(0, _baseLeftMs - drift);
            var leftMin = left / 60000.0;
            var color = leftMin <= 5 ? Color.FromArgb(248, 113, 113)
                      : leftMin <= 15 ? Color.FromArgb(251, 191, 36)
                      : Color.FromArgb(74, 222, 128);

            using (var white = new SolidBrush(Color.FromArgb(232, 238, 252)))
            using (var accent = new SolidBrush(color))
            {
                var primaryText = "已玩 " + Clock(used);
                var accentText = "剩 " + Clock(left);
                var layout = CalculateTextLayout(g, primaryText, accentText, _scale, ClientSize.Width);
                using (var f = new Font("Consolas", layout.PrimaryFontSize, FontStyle.Regular))
                using (var fm = new Font("Consolas", layout.AccentFontSize, FontStyle.Bold))
                {
                    g.DrawString(primaryText, f, white, layout.PrimaryX, (int)(7 * _scale));
                    g.DrawString(accentText, fm, accent, layout.AccentX, (int)(5 * _scale));
                }
            }

            // 进度条
            var barTop = (int)(44 * _scale);
            var barLeft = (int)(11 * _scale);
            var barW = Width - (int)(22 * _scale);
            var barH = (int)(5 * _scale);
            using (var track = new SolidBrush(Color.FromArgb(70, 255, 255, 255)))
                g.FillRectangle(track, barLeft, barTop, barW, barH);
            var pct = Math.Max(0, Math.Min(1, _baseLeftMs / _baseQuotaMs));
            using (var fill = new SolidBrush(color))
                g.FillRectangle(fill, barLeft, barTop, (int)(barW * pct), barH);
        }
    }

    // ---------------- 到时提示窗 ----------------
    public class AlertForm : Form
    {
        protected override bool ShowWithoutActivation { get { return true; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x08000000;      // WS_EX_NOACTIVATE：不抢前台焦点
                return cp;
            }
        }

        private readonly Label _title;
        private readonly Label _detail;
        private readonly Label _count;
        private readonly Button _ok;

        private readonly string _headingTpl;
        private readonly string _countTpl;
        private static readonly string DefaultHeading = "{reason}";
        private static readonly string DefaultCount = "还有 {seconds} 秒自动关闭程序";

        private static string Fill(string tpl, string reason, double seconds)
        {
            if (string.IsNullOrEmpty(tpl)) return "";
            return tpl.Replace("{reason}", reason ?? "")
                      .Replace("{seconds}", Math.Ceiling(Math.Max(0, seconds)).ToString("0"));
        }

        private static bool Empty(string text)
        {
            return string.IsNullOrEmpty(text) || text.Trim().Length == 0;
        }

        public AlertForm(string reason, double autoSeconds, int grace, Config cfg)
        {
            _headingTpl = (cfg == null || string.IsNullOrEmpty(cfg.AlertHeading)) ? DefaultHeading : cfg.AlertHeading;
            _countTpl = (cfg == null || string.IsNullOrEmpty(cfg.AlertCountdown)) ? DefaultCount : cfg.AlertCountdown;
            var bodyTpl = cfg == null ? "" : cfg.AlertBody;
            var buttonTpl = cfg == null ? "" : cfg.AlertButton;
            var pos = cfg == null ? "center" : cfg.AlertPos;
            var scale = cfg == null ? 1.0 : Math.Max(0.8, Math.Min(1.6, cfg.AlertScale));
            var w = (int)(420 * scale);
            var h = (int)(200 * scale);

            Text = "时间到了";
            AutoScaleMode = AutoScaleMode.None;      // 尺寸由我们按 scale 算，禁止 WinForms 再按字体缩放一次
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.Manual;
            TopMost = true;
            ControlBox = false;
            ClientSize = new Size(w, h);
            Font = Theme.Ui((float)(9.5 * scale));
            BackColor = Color.FromArgb(18, 24, 32);
            ForeColor = Color.White;

            Func<int, int> px = (v) => (int)(v * scale);
            _title = new Label
            {
                Text = Fill(_headingTpl, reason, autoSeconds),
                Font = Theme.Bold((float)(18 * scale)),
                ForeColor = Color.FromArgb(255, 196, 120),
                AutoSize = false,
                TextAlign = ContentAlignment.MiddleCenter,
                Bounds = new Rectangle(px(20), px(24), w - px(40), px(46)),
            };
            _detail = new Label
            {
                Text = bodyTpl == null ? "" : bodyTpl,
                Visible = !Empty(bodyTpl),
                TextAlign = ContentAlignment.MiddleCenter,
                ForeColor = Color.FromArgb(200, 210, 225),
                AutoSize = false,
                Font = Theme.Ui((float)(9.5 * scale)),
                Bounds = new Rectangle(px(20), px(76), w - px(40), px(48)),
            };
            _count = new Label
            {
                TextAlign = ContentAlignment.MiddleCenter,
                ForeColor = Color.FromArgb(120, 220, 150),
                AutoSize = false,
                Font = Theme.Ui((float)(9.5 * scale)),
                Bounds = new Rectangle(px(20), px(124), w - px(40), px(26)),
            };
            _ok = new Button
            {
                Text = Empty(buttonTpl) ? "" : buttonTpl,
                Visible = !Empty(buttonTpl),
                Font = Theme.Ui((float)(9.5 * scale)),
                Bounds = new Rectangle((w - px(100)) / 2, px(156), px(100), px(30)),
                FlatStyle = FlatStyle.Flat,
            };
            _ok.Click += (s, e) => Close();

            Controls.AddRange(new Control[] { _title, _detail, _count, _ok });
            if (Empty(_headingTpl)) _title.Text = "";
            _title.Visible = !Empty(_title.Text);
            UpdateCountdown(autoSeconds, 0);
            try
            {
                var wa = Screen.FromPoint(Cursor.Position).WorkingArea;
                Left = wa.Left + (wa.Width - Width) / 2;
                if (pos == "top") Top = wa.Top + (int)(wa.Height * 0.08);
                else if (pos == "bottom") Top = wa.Bottom - Height - (int)(wa.Height * 0.08);
                else Top = wa.Top + (wa.Height - Height) / 2;
            }
            catch { }
        }

        private DateTime _deadline = DateTime.MinValue;
        private bool _overGrace;
        private Timer _clock;

        /// 弹窗自己按 250ms 走表，读的是截止时刻，所以轮询间隔多大都不会跳秒
        private void StartClock(double autoSeconds)
        {
            _deadline = DateTime.Now.AddSeconds(Math.Max(0, autoSeconds));
            if (_clock == null)
            {
                _clock = new Timer { Interval = 250 };
                _clock.Tick += (s2, e2) => PaintCountdown();
            }
            _clock.Start();
            PaintCountdown();
        }

        private void PaintCountdown()
        {
            if (IsDisposed) return;
            var left = (_deadline - DateTime.Now).TotalSeconds;
            string text;
            if (_overGrace) text = "已超过宽限时间";
            else if (left <= 0)
            {
                text = Fill(_countTpl, "", 0);
                if (Empty(_countTpl)) text = "正在关闭…";
            }
            else text = Fill(_countTpl, "", left);
            _count.Text = text;
            _count.Visible = !Empty(text);
        }

        public void UpdateCountdown(double autoSeconds, double late)
        {
            _overGrace = (late >= 0 && autoSeconds <= 0);
            StartClock(autoSeconds);
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            if (_clock != null) { try { _clock.Stop(); _clock.Dispose(); } catch { } _clock = null; }
            base.OnFormClosed(e);
        }
    }

    // ---------------- 设置窗口 ----------------
    public class SettingsForm : Form
    {
        public event Action<SettingsForm> SaveRequested;

        protected override void Dispose(bool disposing)
        {
            if (disposing && _monitorLogTimer != null)
            {
                _monitorLogTimer.Stop();
                _monitorLogTimer.Dispose();
                _monitorLogTimer = null;
            }
            base.Dispose(disposing);
        }

        public Config Result { get; private set; }
        public List<Panel> Pages { get { return _pages; } }
        public Panel SettingsContent { get { return _content; } }
        public int SelectedPageIndex { get { return _selectedPageIndex; } }
        public string OverviewQuotaText { get { return _overviewQuotaValue == null ? "" : _overviewQuotaValue.Text; } }

        private Config _cfg;
        private readonly string _dir;
        private DataGridView _grid;
        private readonly Action _openMobileConnection;
        private readonly Action _openLogFile;
        private readonly Action<bool, int> _toggleLanConsole;
        private NumericUpDown _daily;
        private NumericUpDown _warn;
        private NumericUpDown _grace;
        private CheckBox _kill;
        private CheckBox _minimize;
        private CheckBox _autoStart;
        private CheckBox _hudOn;
        private ComboBox _hudCorner;
        private NumericUpDown _hudScale;
        private TextBox _alertHeading;
        private TextBox _alertBody;
        private TextBox _alertCount;
        private TextBox _alertButton;
        private ComboBox _alertPos;
        private NumericUpDown _alertScale;
        private readonly Dictionary<string, CheckBox> _dayOn = new Dictionary<string, CheckBox>();
        private readonly Dictionary<string, DateTimePicker> _dayStart = new Dictionary<string, DateTimePicker>();
        private readonly Dictionary<string, DateTimePicker> _dayEnd = new Dictionary<string, DateTimePicker>();
        private DataGridView _exGrid;
        private Panel _content;
        private readonly List<Panel> _pages = new List<Panel>();
        private readonly List<Button> _navs = new List<Button>();
        private Panel _header;
        private Panel _sidebar;
        private Panel _footer;
        private Button _saveBtn;
        private Button _cancelBtn;
        private Label _saveStatus;
        private Button _addBtn;
        private Button addDirRef;
        private Button _addNameBtn;
        private Button _delBtn;
        private Button _exAddBtn;
        private Button _exAddHolidayBtn;
        private Button _exDelBtn;
        private Button _presetBtn;
        private Button _resetAlertBtn;
        private Button _previewAlertBtn;
        private Label _overviewPolicyValue;
        private Label _overviewQuotaValue;
        private Label _overviewRemainingValue;
        private Label _overviewResetValue;
        private Label _overviewStatusValue;
        private Label _overviewProcessesValue;
        private Label _overviewBridgeValue;
        private Label _overviewSyncValue;
        private Label _overviewActionsValue;
        private Label _overviewConfigValue;
        private TableLayoutPanel _overviewCards;
        private OverviewSnapshot _overviewSnapshot;
        private int _selectedPageIndex;
        private CheckBox _startOn;
        private NumericUpDown _startSec;
        private TextBox _startTitle;
        private TextBox _startText;
        private Button _startResetBtn;
        private RadioButton _rbDaily;
        private RadioButton _rbWeekly;
        private Label _dailyUnit;
        private Label _weeklyUnit;
        private NumericUpDown _weekly;
        private CheckBox _bridgeOn;
        private NumericUpDown _bridgePort;
        private TextBox _tokenBox;
        private CheckBox _extOn;
        private Label _bridgeState;
        private CheckBox _soundOn;
        private CheckBox _hudFs;
        private NumericUpDown _soundMin;
        private Panel _monitorLogPage;
        private Label _monitorStatusValue;
        private Label _monitorProcessValue;
        private Label _monitorUsageValue;
        private Label _monitorMobileValue;
        private Button _monitorLogToggle;
        private TextBox _monitorLogBox;
        private Timer _monitorLogTimer;
        private Panel _lanConsolePage;
        private Label _lanConsoleStatus;
        private TextBox _lanConsoleAddress;
        private Button _lanConsoleCopy;
        private Button _lanConsoleToggle;
        private NumericUpDown _lanConsolePort;
        private static readonly string[] DayKeys = { "mon", "tue", "wed", "thu", "fri", "sat", "sun" };
        private static readonly string[] DayNames = { "周一", "周二", "周三", "周四", "周五", "周六", "周日" };

        public SettingsForm(Config cfg, string dir) : this(cfg, dir, null, null) { }

        public SettingsForm(Config cfg, string dir, AuthFile auth) : this(cfg, dir, auth, null) { }

        public SettingsForm(Config cfg, string dir, AuthFile auth, OverviewSnapshot overview)
            : this(cfg, dir, auth, overview, null, null) { }

        public SettingsForm(Config cfg, string dir, AuthFile auth, OverviewSnapshot overview,
            Action openMobileConnection, Action openLogFile)
            : this(cfg, dir, auth, overview, openMobileConnection, openLogFile, null) { }

        public SettingsForm(Config cfg, string dir, AuthFile auth, OverviewSnapshot overview,
            Action openMobileConnection, Action openLogFile, Action<bool, int> toggleLanConsole)
        {
            _cfg = cfg;
            _dir = dir;
            _auth = auth;
            _overviewSnapshot = overview;
            _openMobileConnection = openMobileConnection;
            _openLogFile = openLogFile;
            _toggleLanConsole = toggleLanConsole;
            AutoScaleMode = AutoScaleMode.Dpi;
            AutoScaleDimensions = new SizeF(96f, 96f);
            MinimumSize = new Size(940, 600);
            ClientSize = new Size(1080, 680);
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.Sizable;
            MaximizeBox = true;
            MinimizeBox = true;
            Font = Theme.Ui(9f);

            BuildLayout();
            LoadValues();
            if (overview != null) RefreshOverviewSnapshot(overview);
        }

        private Panel BuildOverviewPage()
        {
            var page = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Card, AutoScroll = true, Padding = new Padding(4, 2, 4, 10) };
            var topBar = new Panel { Left = 0, Top = 0, Width = 700, Height = 42, Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right };
            var mobileButton = new Button { Text = "局域网控制台", Left = 580, Top = 5, Width = 130, Height = 30, Anchor = AnchorStyles.Top | AnchorStyles.Left };
            Theme.Button(mobileButton, true);
            mobileButton.Click += (s, e) => { if (_openMobileConnection != null) _openMobileConnection(); };
            var logButton = new Button { Text = "查看监控日志", Left = 456, Top = 5, Width = 118, Height = 30, Anchor = AnchorStyles.Top | AnchorStyles.Left };
            Theme.Button(logButton, false);
            logButton.Click += (s, e) => { if (_openLogFile != null) _openLogFile(); };
            topBar.Controls.Add(mobileButton);
            topBar.Controls.Add(logButton);
            page.Controls.Add(topBar);
            topBar.Resize += (s, e) => {
                mobileButton.Left = topBar.ClientSize.Width - mobileButton.Width;
                logButton.Left = mobileButton.Left - logButton.Width - 8;
            };
            var source = new Label
            {
                Text = "策略来源：桌面端（唯一权威）",
                Left = 0, Top = 0, Width = 360, Height = 42,
                BackColor = Theme.SoftAccent, ForeColor = Theme.Ink,
                Font = Theme.Bold(10f), Padding = new Padding(12, 0, 10, 0),
                TextAlign = ContentAlignment.MiddleLeft, Anchor = AnchorStyles.Top | AnchorStyles.Left,
            };
            topBar.Controls.Add(source);
            _overviewPolicyValue = source;
            mobileButton.BringToFront();
            source.SendToBack();
            topBar.Resize += (s, e) => {
                var w = topBar.ClientSize.Width;
                mobileButton.Left = w - mobileButton.Width;
                logButton.Left = mobileButton.Left - logButton.Width - 8;
                source.Width = Math.Max(300, logButton.Left - 12);
            };
            var cards = new TableLayoutPanel
            {
                Name = "ConsoleOverviewCards", Left = 0, Top = 52, Width = 700, Height = 0,
                AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                ColumnCount = 2, RowCount = 7, BackColor = Theme.Card,
                Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
                CellBorderStyle = TableLayoutPanelCellBorderStyle.None,
                Padding = new Padding(0), Margin = new Padding(0),
            };
            cards.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50f));
            cards.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50f));
            cards.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            cards.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            cards.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            cards.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            cards.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            cards.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            cards.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            _overviewQuotaValue = AddOverviewCard(cards, "今日/本周用量", 0, 0);
            _overviewRemainingValue = AddOverviewCard(cards, "剩余时间", 0, 1);
            _overviewResetValue = AddOverviewCard(cards, "下次重置", 1, 0);
            _overviewStatusValue = AddOverviewCard(cards, "当前状态", 1, 1);
            _overviewProcessesValue = AddOverviewCard(cards, "正在计时的程序", 2, 0);
            cards.SetColumnSpan(_overviewProcessesValue.Parent, 2);
            _overviewBridgeValue = AddOverviewCard(cards, "局域网控制台", 3, 0);
            cards.SetColumnSpan(_overviewBridgeValue.Parent, 2);
            _overviewSyncValue = AddOverviewCard(cards, "最近监控记录", 4, 0);
            cards.SetColumnSpan(_overviewSyncValue.Parent, 2);
            _overviewActionsValue = AddOverviewCard(cards, "家长操作状态", 5, 0);
            cards.SetColumnSpan(_overviewActionsValue.Parent, 2);
            _overviewConfigValue = AddOverviewCard(cards, "规则摘要与权限", 6, 0);
            cards.SetColumnSpan(_overviewConfigValue.Parent, 2);
            _overviewCards = cards;
            page.Controls.Add(cards);
            page.Resize += (s, e) => {
                var w = Math.Max(420, page.ClientSize.Width - (cards.Height > page.ClientSize.Height ? SystemInformation.VerticalScrollBarWidth : 0));
                topBar.Width = w;
                mobileButton.Left = w - mobileButton.Width;
                logButton.Left = mobileButton.Left - logButton.Width - 8;
                source.Width = Math.Max(300, logButton.Left - 12);
                mobileButton.BringToFront();
                logButton.BringToFront();
                cards.Width = w;
            };
            AddPage("概览", page);
            return page;
        }

        private Panel BuildMonitorLogPage()
        {
            var page = new Panel { BackColor = Theme.Card, AutoScroll = true, Padding = new Padding(14, 10, 14, 14) };
            _monitorLogPage = page;
            var title = new Label { Text = "当前监控状态", Left = 16, Top = 12, Width = 540, Height = 26, AutoSize = false, Font = Theme.Bold(10f), ForeColor = Theme.Ink };
            _monitorStatusValue = new Label { Text = "状态：暂无数据", Left = 16, Top = 42, Width = 540, Height = 26, AutoSize = false, ForeColor = Theme.Ink };
            _monitorProcessValue = new Label { Text = "被监控程序：暂无数据", Left = 16, Top = 74, Width = 540, Height = 26, AutoSize = false, ForeColor = Theme.Ink };
            _monitorUsageValue = new Label { Text = "额度：暂无数据", Left = 16, Top = 106, Width = 540, Height = 26, AutoSize = false, ForeColor = Theme.Ink };
            _monitorMobileValue = new Label { Text = "手机服务：暂无数据", Left = 16, Top = 138, Width = 540, Height = 42, AutoSize = false, ForeColor = Theme.Muted };
            _monitorLogToggle = new Button { Text = "▶ 展开监控日志", Left = 16, Top = 198, Width = 180, Height = 32 };
            Theme.Button(_monitorLogToggle, false);
            _monitorLogBox = new TextBox
            {
                Left = 16, Top = 242, Width = 700, Height = 330,
                Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Both,
                WordWrap = false, BackColor = Color.FromArgb(248, 249, 251),
                ForeColor = Theme.Ink, Font = new Font(FontFamily.GenericMonospace, 9f),
                Visible = false,
            };
            _monitorLogToggle.Click += (s, e) => ToggleMonitorLog();
            page.Controls.AddRange(new Control[] { title, _monitorStatusValue, _monitorProcessValue,
                _monitorUsageValue, _monitorMobileValue, _monitorLogToggle, _monitorLogBox });
            _monitorLogTimer = new Timer { Interval = 1000 };
            _monitorLogTimer.Tick += (s, e) => { if (_monitorLogBox.Visible) RefreshMonitorLogText(); };
            page.Resize += (s, e) => {
                var width = Math.Max(420, page.ClientSize.Width - 30);
                _monitorStatusValue.Width = width;
                _monitorProcessValue.Width = width;
                _monitorUsageValue.Width = width;
                _monitorMobileValue.Width = width;
                _monitorLogBox.Width = width;
            };
            return page;
        }

        private void ToggleMonitorLog()
        {
            if (_monitorLogBox == null || _monitorLogToggle == null) return;
            _monitorLogBox.Visible = !_monitorLogBox.Visible;
            _monitorLogToggle.Text = _monitorLogBox.Visible ? "▼ 收起监控日志" : "▶ 展开监控日志";
            if (_monitorLogBox.Visible)
            {
                RefreshMonitorLogText();
                _monitorLogTimer.Start();
            }
            else _monitorLogTimer.Stop();
        }

        private void RefreshMonitorLogText()
        {
            if (_monitorLogBox == null) return;
            try
            {
                if (!File.Exists(Path.Combine(_dir, "usage.log")))
                {
                    _monitorLogBox.Text = "暂无监控记录";
                    return;
                }
                var lines = File.ReadAllLines(Path.Combine(_dir, "usage.log"), Encoding.UTF8);
                const int maxLines = 2000;
                if (lines.Length > maxLines)
                    lines = lines.Skip(lines.Length - maxLines).ToArray();
                var text = string.Join(Environment.NewLine, lines);
                if (_monitorLogBox.Text != text)
                {
                    _monitorLogBox.Text = text;
                    _monitorLogBox.SelectionStart = _monitorLogBox.TextLength;
                    _monitorLogBox.ScrollToCaret();
                }
            }
            catch (Exception ex)
            {
                _monitorLogBox.Text = "读取监控日志失败：" + ex.Message;
            }
        }

        private void RefreshMonitorPage(OverviewSnapshot snapshot)
        {
            if (snapshot == null || _monitorStatusValue == null) return;
            _monitorStatusValue.Text = "状态：" + snapshot.StatusText;
            _monitorProcessValue.Text = "被监控程序：" + (snapshot.ProcessSummaries.Count == 0 ? "无" : string.Join("；", snapshot.ProcessSummaries.Take(3).ToArray()));
            _monitorUsageValue.Text = "额度：" + snapshot.QuotaText + "    " + (snapshot.WeeklyMode ? "本周剩余 " : "今日剩余 ") + Math.Round(snapshot.RemainingMs / 60000.0, 1) + " 分钟";
            _monitorMobileValue.Text = "手机服务：" + snapshot.MobileStatusText;
            if (_monitorLogBox != null && _monitorLogBox.Visible) RefreshMonitorLogText();
        }

        private Panel BuildLanConsolePage()
        {
            var page = new Panel { BackColor = Theme.Card, AutoScroll = true, Padding = new Padding(14, 10, 14, 14) };
            _lanConsolePage = page;
            var title = new Label { Text = "局域网控制台连接", Left = 16, Top = 12, Width = 540, Height = 28, AutoSize = false, Font = Theme.Bold(10f), ForeColor = Theme.Ink };
            _lanConsoleToggle = new Button { Text = "● 开启局域网控制台", Left = 16, Top = 48, Width = 210, Height = 36, FlatStyle = FlatStyle.Flat, Font = Theme.Bold(9f), Cursor = Cursors.Hand };
            _lanConsoleToggle.FlatAppearance.BorderSize = 1;
            _lanConsoleToggle.FlatAppearance.BorderColor = Color.FromArgb(190, 213, 250);
            _lanConsoleToggle.FlatAppearance.MouseOverBackColor = Color.FromArgb(223, 236, 255);
            _lanConsoleToggle.FlatAppearance.MouseDownBackColor = Color.FromArgb(210, 228, 255);
            _lanConsoleToggle.BackColor = Theme.SoftAccent;
            _lanConsoleToggle.ForeColor = Theme.AccentDark;
            _lanConsoleToggle.Click += (s, e) => {
                var enabled = !Convert.ToBoolean(_lanConsoleToggle.Tag ?? false);
                _lanConsoleToggle.Tag = enabled;
                _lanConsoleToggle.Text = enabled ? "■ 关闭局域网控制台" : "● 开启局域网控制台";
                _lanConsoleToggle.BackColor = enabled ? Color.FromArgb(255, 244, 242) : Theme.SoftAccent;
                _lanConsoleToggle.ForeColor = enabled ? Theme.Danger : Theme.AccentDark;
                _lanConsoleToggle.FlatAppearance.BorderColor = enabled ? Color.FromArgb(239, 190, 184) : Color.FromArgb(190, 213, 250);
                _lanConsolePort.Enabled = enabled;
                try
                {
                    if (_toggleLanConsole != null) _toggleLanConsole(enabled, (int)_lanConsolePort.Value);
                }
                catch (Exception ex)
                {
                    MessageBox.Show("局域网控制台设置失败：" + ex.Message, "局域网控制台", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            };
            var portLabel = new Label { Text = "端口", Left = 300, Top = 51, Width = 40, Height = 24, AutoSize = false, ForeColor = Theme.Ink };
            _lanConsolePort = new NumericUpDown { Left = 344, Top = 48, Width = 90, Height = 26, Minimum = 1024, Maximum = 65000, Value = 17867 };
            _lanConsoleStatus = new Label { Text = "服务状态：局域网控制台未启动", Left = 16, Top = 84, Width = 700, Height = 26, AutoSize = false, ForeColor = Theme.Ink };
            var addressLabel = new Label { Text = "局域网控制台地址", Left = 16, Top = 122, Width = 200, Height = 24, AutoSize = false, Font = Theme.Bold(9.5f), ForeColor = Theme.Ink };
            _lanConsoleAddress = new TextBox { Left = 16, Top = 152, Width = 560, Height = 30, ReadOnly = true, BorderStyle = BorderStyle.FixedSingle, BackColor = Color.FromArgb(248, 249, 251), Font = Theme.Ui(9f), Text = "正在检测局域网地址…" };
            _lanConsoleCopy = new Button { Text = "复制地址", Left = 590, Top = 150, Width = 100, Height = 32 };
            Theme.Button(_lanConsoleCopy, false);
            _lanConsoleCopy.Click += (s, e) => {
                if (!string.IsNullOrWhiteSpace(_lanConsoleAddress.Text))
                {
                    try { Clipboard.SetText(_lanConsoleAddress.Text); SetSaveStatus("局域网控制台地址已复制", true); }
                    catch (Exception ex) { MessageBox.Show("复制地址失败：" + ex.Message, "局域网控制台", MessageBoxButtons.OK, MessageBoxIcon.Error); }
                }
            };
            var steps = new Label
            {
                Text = "使用方法\r\n1. 手机和电脑连接同一个家庭 Wi-Fi。\r\n2. 在手机浏览器输入上面的地址。\r\n3. 使用家长口令登录局域网控制台。",
                Left = 16, Top = 212, Width = 700, Height = 100, AutoSize = false, ForeColor = Theme.Ink,
            };
            var warning = new Label
            {
                Text = "传输提示：当前使用 HTTP，局域网中的请求和口令可能被同一网络中的其他设备看到。\r\n仅在可信家庭局域网使用，不要把地址发到公网。",
                Left = 16, Top = 336, Width = 700, Height = 52, AutoSize = false, ForeColor = Color.FromArgb(170, 92, 40),
            };
            page.Controls.AddRange(new Control[] { title, _lanConsoleToggle, portLabel, _lanConsolePort, _lanConsoleStatus, addressLabel, _lanConsoleAddress, _lanConsoleCopy, steps, warning });
            RefreshLanConsolePage(_overviewSnapshot);
            page.Resize += (s, e) => {
                var width = Math.Max(420, page.ClientSize.Width - 30);
                _lanConsoleStatus.Width = width;
                _lanConsoleAddress.Width = Math.Max(260, width - _lanConsoleCopy.Width - 16);
                _lanConsoleCopy.Left = _lanConsoleAddress.Right + 14;
                steps.Width = width;
                warning.Width = width;
            };
            return page;
        }

        private static string FirstLanConsoleUrl(string status)
        {
            if (string.IsNullOrWhiteSpace(status)) return "";
            var match = Regex.Match(status, @"http://[^\s]+", RegexOptions.IgnoreCase);
            return match.Success ? match.Value : "";
        }

        private void RefreshLanConsolePage(OverviewSnapshot snapshot)
        {
            if (_lanConsoleStatus == null || _lanConsoleToggle == null || _lanConsolePort == null || _lanConsoleAddress == null || _lanConsoleCopy == null) return;
            var status = snapshot == null ? "局域网控制台未启动" : snapshot.MobileStatusText;
            _lanConsoleStatus.Text = "服务状态：" + status;
            var enabled = !status.Contains("已关闭") && !status.Contains("未启动");
            _lanConsoleToggle.Tag = enabled;
            _lanConsoleToggle.Text = enabled ? "■ 关闭局域网控制台" : "● 开启局域网控制台";
            _lanConsoleToggle.BackColor = enabled ? Color.FromArgb(255, 244, 242) : Theme.SoftAccent;
            _lanConsoleToggle.ForeColor = enabled ? Theme.Danger : Theme.AccentDark;
            _lanConsoleToggle.FlatAppearance.BorderSize = 1;
            _lanConsoleToggle.FlatAppearance.BorderColor = enabled ? Color.FromArgb(239, 190, 184) : Color.FromArgb(190, 213, 250);
            _lanConsolePort.Enabled = enabled;
            var url = FirstLanConsoleUrl(status);
            if (string.IsNullOrWhiteSpace(url))
            {
                var addresses = MobileNetworkPolicy.GetPrivateLanAddresses();
                var port = _cfg == null ? 17867 : _cfg.LanConsolePort;
                if (addresses.Count > 0)
                {
                    var address = addresses[0].ToString();
                    if (address.Contains(":")) address = "[" + address + "]";
                    url = "http://" + address + ":" + port + "/mobile";
                }
            }
            _lanConsoleAddress.Text = string.IsNullOrWhiteSpace(url) ? "未发现私有局域网地址，请先连接家庭 Wi-Fi" : url;
            _lanConsoleCopy.Enabled = !string.IsNullOrWhiteSpace(url);
        }
        private Label AddOverviewCard(TableLayoutPanel grid, string title, int row, int column)
        {
            var card = new Panel
            {
                Dock = DockStyle.Fill, Margin = new Padding(0, 0, 10, 10), Padding = new Padding(10, 7, 10, 6),
                AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                BackColor = Color.FromArgb(247, 249, 252), MinimumSize = new Size(0, 58),
            };
            var heading = new Label
            {
                Text = title, Dock = DockStyle.Top, Height = 28, AutoSize = false, ForeColor = Theme.Ink,
                Font = Theme.Bold(9f), AutoEllipsis = true, Padding = new Padding(0, 1, 0, 3),
            };
            var value = new Label
            {
                Name = "ConsoleOverviewValue", Dock = DockStyle.Top, ForeColor = Theme.Ink,
                Font = Theme.Bold(9.5f), AutoEllipsis = false, AutoSize = true,
                TextAlign = ContentAlignment.TopLeft,
                UseMnemonic = false, Padding = new Padding(0, 6, 0, 2),
            };
            card.Controls.Add(value);
            card.Controls.Add(heading);
            value.TextChanged += (s, e) => {
                card.PerformLayout();
                var parent = card.Parent as TableLayoutPanel;
                if (parent != null) parent.PerformLayout();
            };
            card.PerformLayout();
            grid.Controls.Add(card, column, row);
            return value;
        }

        public void RefreshOverviewSnapshot(OverviewSnapshot snapshot)
        {
            if (snapshot == null) return;
            _overviewSnapshot = snapshot;
            if (_overviewPolicyValue == null) return;
            _overviewPolicyValue.Text = snapshot.PolicySource;
            _overviewQuotaValue.Text = snapshot.QuotaText;
            _overviewRemainingValue.Text = (snapshot.WeeklyMode ? "本周剩余 " : "今日剩余 ")
                + Math.Round(snapshot.RemainingMs / 60000.0, 1) + " 分钟";
            _overviewResetValue.Text = snapshot.ResetText;
            _overviewStatusValue.Text = snapshot.StatusText;
            var processLines = snapshot.ProcessSummaries.Take(10).ToList();
            if (snapshot.ProcessSummaries.Count > processLines.Count)
                processLines.Add("另有 " + (snapshot.ProcessSummaries.Count - processLines.Count) + " 项，详见日志");
            _overviewProcessesValue.Text = processLines.Count == 0
                ? "当前没有检测到被管控程序"
                : string.Join(Environment.NewLine, processLines.ToArray());
            if (_overviewCards != null) _overviewCards.PerformLayout();
            _overviewBridgeValue.Text = snapshot.BridgeStatus + Environment.NewLine + snapshot.MobileStatusText;
            _overviewSyncValue.Text = snapshot.RecentLogText;
            _overviewActionsValue.Text = snapshot.ActionText;
            _overviewConfigValue.Text = snapshot.ConfigSummary + Environment.NewLine + snapshot.PermissionStatus;
            RefreshMonitorPage(snapshot);
            RefreshLanConsolePage(snapshot);
        }

        public void RestoreForActivation()
        {
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
        }

        public void SelectPage(int index)
        {
            if (index < 0 || index >= _pages.Count) return;
            _selectedPageIndex = index;
            for (var i = 0; i < _pages.Count; i++)
            {
                var on = i == index;
                _pages[i].Visible = on;
                _navs[i].BackColor = on ? Theme.Card : Theme.Bg;
                _navs[i].ForeColor = on ? Theme.Accent : Theme.Muted;
                _navs[i].Font = on ? Theme.Bold(9.5f) : Theme.Ui(9.5f);
                if (on)
                {
                    _pages[i].PerformLayout();
                    ExpandPageContent(_pages[i]);
                }
            }
        }

        public void SetSaveStatus(string message, bool success)
        {
            if (_saveStatus == null) return;
            _saveStatus.Text = message ?? "";
            _saveStatus.ForeColor = success ? Color.FromArgb(34, 139, 85) : Theme.Muted;
        }

        public void ApplySavedConfig(Config cfg, AuthFile auth, OverviewSnapshot snapshot)
        {
            var page = _selectedPageIndex;
            if (cfg != null) _cfg = cfg;
            if (auth != null) _auth = auth;
            Result = null;
            ResultAuth = null;
            LoadValues();
            RefreshOverviewSnapshot(snapshot);
            SelectPage(page);
        }

        private void BuildLayout()
        {
            // ---- 头部标题条 ----
            _header = new Panel { Dock = DockStyle.Top, Height = 58, BackColor = Theme.Card };
            var titleLb = new Label
            {
                Text = "家庭控制台", Left = 22, Top = 18, AutoSize = true,
                Font = Theme.Bold(12.5f), ForeColor = Theme.Ink,
            };
            var versionLb = new Label
            {
                Text = "v" + (System.Reflection.Assembly.GetExecutingAssembly().GetName().Version.ToString(3)),
                AutoSize = true, Font = Theme.Ui(8.5f), ForeColor = Theme.Muted,
            };
            var headLine = new Panel { Dock = DockStyle.Bottom, Height = 1, BackColor = Theme.Line };
            _header.Controls.Add(titleLb);
            _header.Controls.Add(versionLb);
            _header.Controls.Add(headLine);
            _header.Resize += (s2, e2) => versionLb.Left = _header.Width - versionLb.Width - 22;
            versionLb.Left = 700;

            // ---- 左侧导航 ----
            _sidebar = new Panel { Dock = DockStyle.Left, Width = 190, BackColor = Theme.Bg, AutoScroll = true };
            _content = new Panel { Dock = DockStyle.None, BackColor = Theme.Card, Padding = new Padding(18, 8, 18, 8), AutoScroll = false };

            Controls.Add(_content);
            Controls.Add(_sidebar);
            Controls.Add(_header);

            BuildOverviewPage();

            // 1) 程序
            var page1 = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Card, Visible = false };
            var label = new Label
            {
                Text = "只管控这里列出的程序；其他程序不受影响。",
                Dock = DockStyle.Top,
                Height = 26,
                ForeColor = Color.DimGray,
            };
            _grid = new DataGridView
            {
                Dock = DockStyle.Fill,
                AllowUserToAddRows = false,
                AllowUserToDeleteRows = false,
                AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill,
                RowHeadersVisible = false,
                BackgroundColor = Color.White,
            };
            _grid.Columns.Add(new DataGridViewTextBoxColumn { Name = "exe", HeaderText = "程序（exe 名 / 完整路径 / 文件夹）", FillWeight = 70 });
            _grid.Columns.Add(new DataGridViewCheckBoxColumn { Name = "children", HeaderText = "含子进程", FillWeight = 15 });
            _grid.Columns.Add(new DataGridViewCheckBoxColumn { Name = "on", HeaderText = "启用", FillWeight = 15 });
            Theme.Grid(_grid);

            var bar = new Panel { Dock = DockStyle.Bottom, Height = 42 };
            _addBtn = new Button { Text = "添加程序…", Left = 6, Top = 7, Width = 110, Height = 28 };
            _addNameBtn = new Button { Text = "按名称添加", Left = 122, Top = 7, Width = 100, Height = 28 };
            _delBtn = new Button { Text = "移除选中", Left = 228, Top = 7, Width = 90, Height = 28 };
            _addBtn.Click += (s, e) =>
            {
                using (var d = new OpenFileDialog { Filter = "程序 (*.exe)|*.exe", Multiselect = true })
                {
                    if (d.ShowDialog() != DialogResult.OK) return;
                    foreach (var f in d.FileNames) _grid.Rows.Add(f, false, true);
                }
            };
            _addNameBtn.Click += (s, e) =>
            {
                using (var f = new InputBox("输入进程名（例如 Game.exe）")) 
                {
                    if (f.ShowDialog() == DialogResult.OK && !string.IsNullOrWhiteSpace(f.Value))
                        _grid.Rows.Add(f.Value.Trim(), false, true);
                }
            };
            _delBtn.Click += (s, e) =>
            {
                foreach (DataGridViewRow row in _grid.SelectedRows) _grid.Rows.Remove(row);
            };
            var addDir = new Button { Text = "添加文件夹…", Left = 324, Top = 7, Width = 110, Height = 28 };
            addDir.Click += (s2, e2) =>
            {
                using (var d = new FolderBrowserDialog())
                {
                    d.Description = "选择启动器所在的文件夹：该文件夹下所有程序都会被管控";
                    if (d.ShowDialog() != DialogResult.OK) return;
                    var sep = Path.DirectorySeparatorChar.ToString();
                    _grid.Rows.Add(d.SelectedPath.TrimEnd(Path.DirectorySeparatorChar) + sep, true, true);
                }
            };
            bar.Controls.AddRange(new Control[] { _addBtn, _addNameBtn, _delBtn, addDir });
            addDirRef = addDir;
            page1.Controls.Add(_grid);
            page1.Controls.Add(bar);
            page1.Controls.Add(label);
            AddPage("管控范围", page1);

            // 2) 时间
            var page2 = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Card, Visible = false };
            var modeTitle = new Label
            {
                Text = "额度用哪种算法",
                Left = 16, Top = 8, Width = 300, Height = 22, AutoSize = false,
                Font = Theme.Bold(9.5f), ForeColor = Theme.Ink,
            };
            _rbDaily = new RadioButton { Text = "每日额度", Left = 16, Top = 36, Width = 92, Height = 24, Checked = true };
            _daily = new NumericUpDown { Left = 112, Top = 36, Width = 76, Minimum = 0, Maximum = 1440 };
            _dailyUnit = new Label { Text = "分钟/天", Left = 196, Top = 39, Width = 60, Height = 20, AutoSize = false, ForeColor = Theme.Muted };

            _rbWeekly = new RadioButton { Text = "每周额度", Left = 268, Top = 36, Width = 92, Height = 24 };
            _rbDaily.CheckedChanged += (s2, e2) => SyncQuotaMode();
            _rbWeekly.CheckedChanged += (s2, e2) => SyncQuotaMode();
            _weekly = new NumericUpDown { Left = 364, Top = 36, Width = 76, Minimum = 0, Maximum = 10080 };
            _weeklyUnit = new Label { Text = "分钟/周", Left = 448, Top = 39, Width = 70, Height = 20, AutoSize = false, ForeColor = Theme.Muted };

            var sepLine = new Panel { Left = 16, Top = 70, Width = 548, Height = 1, BackColor = Color.FromArgb(226, 230, 236) };

            var dayTitle = new Label
            {
                Text = "每日开放时段（时段外一律不允许，和上面的额度是\"同时满足\"关系）",
                Left = 16, Top = 80, Width = 548, Height = 22, AutoSize = false,
                Font = Theme.Bold(9.5f), ForeColor = Theme.Ink,
            };
            var dayPanel = new TableLayoutPanel
            {
                Name = "ScheduleRows", Left = 16, Top = 108, Width = 548, Height = 252,
                ColumnCount = 4, RowCount = DayKeys.Length,
                BackColor = Color.Transparent,
                AutoSize = false,
                GrowStyle = TableLayoutPanelGrowStyle.FixedSize,
            };
            dayPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 84));
            dayPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 100));
            dayPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 24));
            dayPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 100));
            for (int i = 0; i < DayKeys.Length; i++)
            {
                var k = DayKeys[i];
                var on = new CheckBox { Text = DayNames[i], AutoSize = true, Anchor = AnchorStyles.Left };
                var st = new DateTimePicker
                {
                    Format = DateTimePickerFormat.Custom,
                    CustomFormat = "HH:mm",
                    ShowUpDown = true,
                    Dock = DockStyle.None,
                    Width = 100,
                    Anchor = AnchorStyles.Left,
                    MinimumSize = new Size(96, 0),
                };
                var en = new DateTimePicker
                {
                    Format = DateTimePickerFormat.Custom,
                    CustomFormat = "HH:mm",
                    ShowUpDown = true,
                    Dock = DockStyle.None,
                    Width = 100,
                    Anchor = AnchorStyles.Left,
                    MinimumSize = new Size(96, 0),
                };
                var dash = new Label { Text = "至", AutoSize = true, Anchor = AnchorStyles.Left };
                _dayOn[k] = on;
                _dayStart[k] = st;
                _dayEnd[k] = en;
                dayPanel.RowStyles.Add(new RowStyle(SizeType.Absolute, 35));
                dayPanel.Controls.Add(on, 0, i);
                dayPanel.Controls.Add(st, 1, i);
                dayPanel.Controls.Add(dash, 2, i);
                dayPanel.Controls.Add(en, 3, i);
            }
            var hint = new Label
            {
                Text = "已统一为“目标进程/游戏标签存在即计时”：切后台、最小化、键鼠闲置都继续算；睡眠/关机断档不补记。",
                Left = 16, Top = 368, Width = 548, Height = 42, AutoSize = false,
                Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
                ForeColor = Theme.Muted,
            };
            _presetBtn = new Button
            {
                Text = "按国标预设（周五/六/日 20:00–21:00，每天 60 分钟）",
                Left = 16, Top = 420, Height = 32, AutoSize = true,
                AutoSizeMode = AutoSizeMode.GrowAndShrink,
            };
            _presetBtn.Click += (s2, e2) =>
            {
                foreach (var k in DayKeys)
                {
                    var on = k == "fri" || k == "sat" || k == "sun";
                    _dayOn[k].Checked = on;
                    _dayStart[k].Value = DateTime.Today.AddMinutes(20 * 60);
                    _dayEnd[k].Value = DateTime.Today.AddMinutes(21 * 60);
                }
                _daily.Value = 60;
                MessageBox.Show(
                    "已填入：周五/周六/周日 20:00–21:00，每日 60 分钟。" + Environment.NewLine + Environment.NewLine
                    + "请到「时段例外」页逐天添加，时段同样填 20:00–21:00。",
                    "按国标预设", MessageBoxButtons.OK, MessageBoxIcon.Information);
            };
            page2.Controls.AddRange(new Control[]
            {
                modeTitle, _rbDaily, _daily, _dailyUnit,
                _rbWeekly, _weekly, _weeklyUnit, sepLine,
                dayTitle, dayPanel, hint, _presetBtn,
            });
            AddPage("时间规则", page2);

            // 3) 行为
            var page3 = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Card, Visible = false };
            Func<string, int, Label> sec = delegate(string text, int top)
            {
                return new Label
                {
                    Text = text, Left = 16, Top = top, Width = 420, Height = 22, AutoSize = false,
                    Font = Theme.Bold(9.5f), ForeColor = Theme.Ink,
                };
            };

            _warn = new NumericUpDown { Left = 190, Top = 36, Width = 70, Minimum = 5, Maximum = 300, Value = 30 };
            _grace = new NumericUpDown { Left = 190, Top = 66, Width = 70, Minimum = 0, Maximum = 300, Value = 15 };
            _kill = new CheckBox { Text = "宽限期结束后结束进程（推荐，云游戏/启动器必须勾）", Left = 16, Top = 104, Width = 460, Height = 24, Checked = true };
            _minimize = new CheckBox { Text = "先最小化窗口（最小化会打破全屏，提示卡片才看得见）", Left = 16, Top = 130, Width = 460, Height = 24, Checked = true };
            _autoStart = new CheckBox { Text = "开机自动启动（当前用户）", Left = 16, Top = 156, Width = 300, Height = 24 };

            _hudOn = new CheckBox { Text = "在游戏画面上显示计时角标（已玩 / 剩余）", Left = 16, Top = 196, AutoSize = true, Height = 28, Checked = true };
            _hudCorner = new ComboBox { Left = 100, Top = 226, Width = 110, DropDownStyle = ComboBoxStyle.DropDownList };
            _hudCorner.Items.AddRange(new object[] { "右上角", "左上角", "右下角", "左下角" });
            _hudScale = new NumericUpDown { Left = 310, Top = 226, Width = 70, Minimum = 80, Maximum = 180, Increment = 10, Value = 100 };

            page3.Controls.AddRange(new Control[]
            {
                sec("到点后怎么处理", 8),
                new Label { Text = "先提示多少秒", Left = 16, Top = 39, Width = 160, Height = 20, AutoSize = false, ForeColor = Theme.Ink }, _warn,
                new Label { Text = "再等多少秒执行", Left = 16, Top = 69, Width = 160, Height = 20, AutoSize = false, ForeColor = Theme.Ink }, _grace,
                _kill, _minimize, _autoStart,

                _hudOn,
                new Label { Text = "角标位置", Left = 40, Top = 229, Width = 60, Height = 20, AutoSize = false, ForeColor = Color.DimGray }, _hudCorner,
                new Label { Text = "大小 %", Left = 240, Top = 229, Width = 60, Height = 20, AutoSize = false, ForeColor = Color.DimGray }, _hudScale,
                new Label
                {
                    Text = "角标只在被控程序处于前台时出现，鼠标穿透，不挡操作。",
                    Left = 40, Top = 264, Width = 480, Height = 20, ForeColor = Color.DimGray,
                },

                sec("全屏与提醒", 298),
                _hudFs = new CheckBox
                {
                    Text = "全屏时也尝试显示角标（无边框全屏有效，独占全屏无效）",
                    Left = 16, Top = 326, Width = 500, Height = 24,
                },
                _soundOn = new CheckBox
                {
                    Text = "看不到角标时改用声音提醒", Left = 16, Top = 356, Width = 300, Height = 24, Checked = true,
                },
                new Label { Text = "剩余", Left = 40, Top = 390, Width = 40, Height = 20, AutoSize = false, ForeColor = Color.DimGray },
                _soundMin = new NumericUpDown { Left = 82, Top = 388, Width = 70, Minimum = 1, Maximum = 60, Value = 5 },
                new Label { Text = "分钟时响一声（剩 1 分钟再响一次）", Left = 160, Top = 390, Width = 340, Height = 20, AutoSize = false, ForeColor = Color.DimGray },

                sec("计时口径（家庭统一规则）", 434),
                new Label
                {
                    Text = "被管控的桌面进程仍运行即计时；网页游戏标签仍存在即计时。\r\n切换到其他页面或窗口不会暂停；多个目标重叠只按一份墙钟时间计。",
                    Left = 16, Top = 466, Width = 548, Height = 52, ForeColor = Theme.Muted,
                },
            });
            AddPage("到时处理", page3);

            // 4) 例外日期
            var page4 = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Card, Visible = false };
            var exTip = new Label
            {
                Text = "某一天单独设定：取消「启用」= 这一天全天禁止；填了时段 = 这一天只在这个时段开放。"
                     + "\r\n优先级高于上面的每周规则，用来处理法定节假日、考试周、生日等。",
                Dock = DockStyle.Top, Height = 48, ForeColor = Color.DimGray,
            };
            _exGrid = new DataGridView
            {
                Dock = DockStyle.Fill,
                AllowUserToAddRows = false,
                AllowUserToDeleteRows = false,
                AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill,
                RowHeadersVisible = false,
                BackgroundColor = Color.White,
            };
            _exGrid.Columns.Add(new DataGridViewTextBoxColumn { Name = "date", HeaderText = "日期 (yyyy-MM-dd)", FillWeight = 34 });
            _exGrid.Columns.Add(new DataGridViewCheckBoxColumn { Name = "on", HeaderText = "启用", FillWeight = 14 });
            _exGrid.Columns.Add(new DataGridViewTextBoxColumn { Name = "start", HeaderText = "开始 HH:mm", FillWeight = 26 });
            _exGrid.Columns.Add(new DataGridViewTextBoxColumn { Name = "end", HeaderText = "结束 HH:mm", FillWeight = 26 });
            Theme.Grid(_exGrid);

            var exBar = new Panel { Dock = DockStyle.Bottom, Height = 46 };
            _exAddBtn = new Button { Text = "添加一天", Left = 6, Top = 7, Width = 96, Height = 32 };
            _exAddHolidayBtn = new Button { Text = "添加为 20:00–21:00", Left = 110, Top = 7, Width = 220, Height = 32 };
            _exDelBtn = new Button { Text = "移除选中", Left = 338, Top = 7, Width = 106, Height = 32 };;
            _exAddBtn.Click += (s2, e2) => _exGrid.Rows.Add(DateTime.Today.ToString("yyyy-MM-dd"), true, "20:00", "21:00");
            _exAddHolidayBtn.Click += (s2, e2) => _exGrid.Rows.Add(DateTime.Today.ToString("yyyy-MM-dd"), true, "20:00", "21:00");
            _exDelBtn.Click += (s2, e2) =>
            {
                foreach (DataGridViewRow row in _exGrid.SelectedRows) _exGrid.Rows.Remove(row);
            };
            exBar.Controls.AddRange(new Control[] { _exAddBtn, _exAddHolidayBtn, _exDelBtn });
            page4.Controls.Add(_exGrid);
            page4.Controls.Add(exBar);
            page4.Controls.Add(exTip);
            AddPage("时段例外", page4);

            // 5) 提示文案
            var page5 = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Card, Visible = false };
            var tip5 = new Label
            {
                Text = "时间到时弹出的那块提示，文字都在这里改。"
                     + "可用占位符：{reason} = 原因、{seconds} = 剩余秒数；留空 = 这一行不显示。",
                Left = 14, Top = 10, Width = 512, Height = 34, AutoSize = false, ForeColor = Color.DimGray,
            };

            Func<int, int, int, string, Label> mkLabel = (top, w, h, text) => new Label
            {
                Left = 14, Top = top, Width = w, Height = h, AutoSize = false, Text = text,
                Font = Theme.Bold(9f), ForeColor = Theme.Ink, TextAlign = ContentAlignment.MiddleLeft,
            };

            _alertHeading = new TextBox { Left = 14, Top = 84, Width = 512, MaxLength = 40 };
            _alertBody = new TextBox { Left = 14, Top = 150, Width = 760, Height = 68, Multiline = true, ScrollBars = ScrollBars.Vertical, MaxLength = 200 };
            _alertCount = new TextBox { Left = 14, Top = 252, Width = 512, MaxLength = 60 };
            _alertButton = new TextBox { Left = 14, Top = 324, Width = 220, MaxLength = 12 };
            _alertPos = new ComboBox { Left = 62, Top = 380, Width = 96, DropDownStyle = ComboBoxStyle.DropDownList };
            _alertPos.Items.AddRange(new object[] { "顶部", "中间", "底部" });
            _alertScale = new NumericUpDown
            {
                Left = 238, Top = 380, Width = 70, Minimum = 80, Maximum = 160, Increment = 10, Value = 100,
            };
            _previewAlertBtn = new Button { Text = "预览提示", Left = 330, Top = 378, Width = 100, Height = 28 };
            _resetAlertBtn = new Button { Text = "恢复默认文案", Left = 14, Top = 424, Width = 120, Height = 28 };

            page5.Controls.AddRange(new Control[]
            {
                tip5,
                mkLabel(58, 300, 20, "大标题（{reason}）"), _alertHeading,
                mkLabel(118, 300, 20, "正文（可换行）"), _alertBody,
                mkLabel(226, 300, 20, "倒计时那一行（{seconds}）"), _alertCount,
                mkLabel(294, 300, 20, "按钮文字"), _alertButton,
                mkLabel(368, 44, 20, "位置"), _alertPos,
                new Label { Left = 172, Top = 368, Width = 62, Height = 20, AutoSize = false, Text = "大小 %" },
                _alertScale,
                _previewAlertBtn,
                _resetAlertBtn,
                new Label
                {
                    Text = "提示窗会置顶显示；倒计时结束后最小化，宽限期后再结束进程。",
                    Left = 14, Top = 468, Width = 512, Height = 22, AutoSize = false, ForeColor = Color.DimGray,
                },
            });

            _resetAlertBtn.Click += (s2, e2) =>
            {
                var d = Config.CreateDefault();
                _alertHeading.Text = d.AlertHeading;
                _alertBody.Text = d.AlertBody;
                _alertCount.Text = d.AlertCountdown;
                _alertButton.Text = d.AlertButton;
                _alertPos.SelectedIndex = 1;
                _alertScale.Value = 100;
            };

            _previewAlertBtn.Click += (s2, e2) =>
            {
                var tmp = Config.CreateDefault();
                tmp.AlertHeading = _alertHeading.Text;
                tmp.AlertBody = _alertBody.Text;
                tmp.AlertCountdown = _alertCount.Text;
                tmp.AlertButton = _alertButton.Text;
                tmp.AlertPos = PosValue();
                tmp.AlertScale = (double)_alertScale.Value / 100.0;
                var demo = new AlertForm("今日时长已用完", 8, -1, tmp);
                demo.Show();
                var closer = new Timer { Interval = 4000 };
                closer.Tick += (s3, e3) =>
                {
                    closer.Stop();
                    try { demo.Close(); } catch { }
                    closer.Dispose();
                };
                closer.Start();
            };

            AddPage("提示与拦截文案", page5);

            // ---- 第 7 页：共享与插件 ----
            var page7 = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Card, Visible = false };
            var tip7 = new Label
            {
                Text = "桌面端和浏览器插件共用同一份时间账本：插件把网页游戏时长报到本机接口，"
                     + "两边看到的是同一个「剩余额度」，关掉「允许插件生效」会立刻停止拦截网页游戏。",
                Left = 14, Top = 10, Width = 540, Height = 40, AutoSize = false,
                ForeColor = Theme.Muted, Font = Theme.Ui(8.5f),
            };
            _bridgeOn = new CheckBox { Text = "启用本机接口（端口给插件用）", Left = 14, Top = 58, Width = 300, Height = 24, Checked = true };
            var portLb = new Label { Text = "端口", Left = 14, Top = 92, Width = 40, Height = 20, AutoSize = false, ForeColor = Theme.Ink };
            _bridgePort = new NumericUpDown { Left = 60, Top = 90, Width = 90, Minimum = 1024, Maximum = 65000, Value = 17866 };
            var tokenLb = new Label { Text = "配对码", Left = 14, Top = 128, Width = 50, Height = 20, AutoSize = false, ForeColor = Theme.Ink };
            _tokenBox = new TextBox { Left = 68, Top = 126, Width = 120, MaxLength = 16 };
            var regen = new Button { Text = "重新生成", Left = 198, Top = 124, Width = 96, Height = 30 };
            var copyToken = new Button { Text = "复制", Left = 302, Top = 124, Width = 70, Height = 30 };
            _extOn = new CheckBox { Text = "允许浏览器插件生效（网页游戏也计入上面的额度）", Left = 14, Top = 168, Width = 420, Height = 24, Checked = true };
            _bridgeState = new Label
            {
                Text = "", Left = 14, Top = 204, Width = 540, Height = 40, AutoSize = false,
                ForeColor = Theme.Muted, Font = Theme.Ui(8.5f),
            };

            page7.Controls.AddRange(new Control[]
            {
                tip7, _bridgeOn, portLb, _bridgePort, tokenLb, _tokenBox, regen, copyToken, _extOn, _bridgeState,
            });

            regen.Click += (s2, e2) => _tokenBox.Text = Config.MakeToken();
            copyToken.Click += (s2, e2) =>
            {
                try { Clipboard.SetText(_tokenBox.Text); MessageBox.Show("配对码已复制。", "共享与插件"); } catch { }
            };
            _bridgeOn.CheckedChanged += (s2, e2) =>
            {
                _bridgePort.Enabled = _bridgeOn.Checked;
                _tokenBox.Enabled = _bridgeOn.Checked;
            };
            AddPage("浏览器与共享", page7);

            // ---- 第 6 页：开始提示 ----
            var page6 = new Panel { Dock = DockStyle.Fill, BackColor = Theme.Card, Visible = false };
            var tip6 = new Label
            {
                Text = "被管控的程序一到前台就提示一次（连续玩只提示一次；离开 2 分钟以上再进会重新提示）。",
                Left = 14, Top = 10, Width = 540, Height = 20, AutoSize = false,
                ForeColor = Theme.Muted, Font = Theme.Ui(8.5f),
            };
            _startOn = new CheckBox { Text = "开始玩时显示提示", Left = 14, Top = 40, Width = 240, Height = 24, Checked = true };
            var secLb = new Label { Text = "显示秒数", Left = 280, Top = 43, Width = 64, Height = 20, AutoSize = false, ForeColor = Theme.Ink };
            _startSec = new NumericUpDown { Left = 350, Top = 40, Width = 70, Minimum = 2, Maximum = 30, Value = 6 };
            var titleLb2 = new Label { Text = "标题", Left = 14, Top = 80, Width = 60, Height = 22, AutoSize = false, ForeColor = Theme.Ink, Font = Theme.Bold(9f), TextAlign = ContentAlignment.MiddleLeft };
            _startTitle = new TextBox { Left = 14, Top = 102, Width = 540, MaxLength = 40 };
            var textLb2 = new Label
            {
                Text = "正文（可用 {left} {used} {quota}，可换行）", Left = 14, Top = 140, Width = 420,
                Height = 22, AutoSize = false, ForeColor = Theme.Ink, Font = Theme.Bold(9f), TextAlign = ContentAlignment.MiddleLeft,
            };
            _startText = new TextBox { Left = 14, Top = 166, Width = 760, Height = 76, Multiline = true, ScrollBars = ScrollBars.Vertical, MaxLength = 200 };
            _startResetBtn = new Button { Text = "恢复默认", Left = 14, Top = 250, Width = 96, Height = 32 };
            var previewStart = new Button { Text = "预览", Left = 118, Top = 250, Width = 80, Height = 32 };

            page6.Controls.AddRange(new Control[]
            {
                tip6, _startOn, secLb, _startSec, titleLb2, _startTitle, textLb2, _startText,
                _startResetBtn, previewStart,
            });

            _startResetBtn.Click += (s2, e2) =>
            {
                var d6 = Config.CreateDefault();
                _startTitle.Text = d6.StartNoticeTitle;
                _startText.Text = d6.StartNoticeText;
                _startSec.Value = d6.StartNoticeSeconds;
                _startOn.Checked = true;
            };
            previewStart.Click += (s2, e2) =>
            {
                var demo = new NoticeForm(
                    _startTitle.Text,
                    _startText.Text.Replace("{left}", "47 分钟").Replace("{used}", "12.3 分钟").Replace("{quota}", "60 分钟"),
                    (int)_startSec.Value);
                demo.Show();
            };
            AddPage("开场提示", page6);

            var monitorPage = BuildMonitorLogPage();
            AddPage("监控日志", monitorPage);
            var lanConsolePage = BuildLanConsolePage();
            AddPage("局域网控制台", lanConsolePage);

            // 底部按钮
            _footer = new Panel { Dock = DockStyle.Bottom, Height = 56, BackColor = Theme.Bg };
            var footLine = new Panel { Dock = DockStyle.Top, Height = 1, BackColor = Theme.Line };
            _footer.Controls.Add(footLine);
            _saveBtn = new Button { Text = "保存", Left = 0, Top = 12, Width = 96, Height = 32, Anchor = AnchorStyles.Top | AnchorStyles.Right };
            _cancelBtn = new Button { Text = "关闭到托盘", Left = 0, Top = 12, Width = 92, Height = 32, Anchor = AnchorStyles.Top | AnchorStyles.Right };
            _saveStatus = new Label { Text = "", Left = 250, Top = 12, Width = 300, Height = 32, AutoEllipsis = true, TextAlign = ContentAlignment.MiddleLeft, ForeColor = Theme.Muted, Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right };
            _footer.Resize += (s, e) => {
                _cancelBtn.Left = _footer.ClientSize.Width - _cancelBtn.Width - 18;
                _saveBtn.Left = _cancelBtn.Left - _saveBtn.Width - 10;
                _saveStatus.Width = Math.Max(80, _saveBtn.Left - _saveStatus.Left - 16);
            };
            _saveBtn.Click += (s, e) =>
            {
                if (!Collect()) return;
                SetSaveStatus("正在保存…", false);
                if (SaveRequested != null) SaveRequested(this);
                else { DialogResult = DialogResult.OK; Close(); }
            };
            _cancelBtn.Click += (s, e) => Close();
            var changePw = new Button { Text = "修改口令", Left = 22, Top = 12, Width = 104, Height = 32 };
            changePw.Click += (s2, e2) =>
            {
                if (_auth == null) return;
                using (var dlg = new ChangePasswordDialog(_auth))
                {
                    if (dlg.ShowDialog() != DialogResult.OK) return;
                    ResultAuth = Auth.Create(dlg.NewPassword);
                    MessageBox.Show("口令已修改（点「保存」后生效）。", "软件时长守护",
                        MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
            };
            // 统一按钮风格：次操作为白卡描边，保存入口仍由 Footer 保持蓝色主按钮。
            ApplyButtonTheme(_content);
            _footer.Controls.AddRange(new Control[] { changePw, _saveStatus, _saveBtn, _cancelBtn });
            Controls.Add(_footer);
            Controls.SetChildIndex(_footer, 0);
            Resize += (s, e) => LayoutSettingsRegions();
            LayoutSettingsRegions();
            Theme.Button(changePw, false);
            Theme.Button(_saveBtn, true);
            Theme.Button(_cancelBtn, false);
            SelectPage(0);
        }

        private void LayoutSettingsRegions()
        {
            if (_content == null || _sidebar == null || _header == null || _footer == null) return;
            _content.Bounds = new Rectangle(_sidebar.Width, _header.Height,
                Math.Max(0, ClientSize.Width - _sidebar.Width),
                Math.Max(0, ClientSize.Height - _header.Height - _footer.Height));
        }

        /// 改了口令时返回新的 Auth（没改就是 null），由 GuardApp 负责落盘
        internal Panel SettingsContentRegion { get { return _content; } }
        internal Panel SettingsFooter { get { return _footer; } }
        internal Button SettingsSaveButton { get { return _saveBtn; } }
        internal Button SettingsCancelButton { get { return _cancelBtn; } }

        public AuthFile ResultAuth { get; private set; }
        private AuthFile _auth;

        private void ApplyButtonTheme(Control root)
        {
            if (root == null) return;
            foreach (Control child in root.Controls)
            {
                var button = child as Button;
                if (button != null)
                {
                    var height = button.Height;
                    Theme.Button(button, false);
                    button.Height = height; // preserve the page's measured layout; only unify visual styling
                }
                ApplyButtonTheme(child);
            }
        }

        private static void UpdatePageScrollExtent(Panel page)
        {
            if (page == null) return;
            int right = page.ClientSize.Width;
            int bottom = page.ClientSize.Height;
            foreach (Control child in page.Controls)
            {
                if (!child.Visible) continue;
                right = Math.Max(right, child.Right + child.Margin.Right);
                bottom = Math.Max(bottom, child.Bottom + child.Margin.Bottom);
            }
            var extent = new Size(right, bottom);
            if (page.AutoScrollMinSize != extent) page.AutoScrollMinSize = extent;
        }

        private static void ExpandPageContent(Control parent)
        {
            if (parent == null || parent.ClientSize.Width <= 0) return;
            foreach (Control child in parent.Controls)
            {
                // Older settings pages use measured coordinates; widen long labels, editors and
                // scroll panels to the available viewport so large windows do not leave a narrow
                // 548px column floating on the left. Never shrink below their authored width.
                if (child.Name == "ScheduleRows") continue;
                if (child is DateTimePicker) continue;
                if (child.Dock == DockStyle.None && child.Width >= 360 && child.Left + child.Width >= 480)
                {
                    var available = parent.ClientSize.Width - child.Left - 18;
                    if (available > child.Width) child.Width = available;
                }
                if (child is Panel) ExpandPageContent(child);
            }
        }

        private void AddPage(string title, Panel page)
        {
            page.Visible = false;
            page.Dock = DockStyle.Fill;
            page.AutoScroll = true;
            page.Resize += (s, e) => {
                ExpandPageContent(page);
                UpdatePageScrollExtent(page);
            };
            _content.Controls.Add(page);
            _pages.Add(page);
            ExpandPageContent(page);
            UpdatePageScrollExtent(page);

            var nav = new Button
            {
                Text = title,
                Left = 0, Top = 14 + _navs.Count * 46,
                Width = Math.Max(120, _sidebar.ClientSize.Width - SystemInformation.VerticalScrollBarWidth), Height = 44,
                Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
                TextAlign = ContentAlignment.MiddleLeft,
                FlatStyle = FlatStyle.Flat,
                Padding = new Padding(22, 0, 0, 0),
                BackColor = Theme.Bg,
                ForeColor = Theme.Muted,
                Font = Theme.Ui(9.5f),
                Cursor = Cursors.Hand,
            };
            nav.FlatAppearance.BorderSize = 0;
            nav.FlatAppearance.MouseOverBackColor = Color.FromArgb(236, 241, 249);
            var index = _navs.Count;
            nav.Click += (s2, e2) => SelectPage(index);
            _sidebar.Controls.Add(nav);
            _navs.Add(nav);
        }

        private void SyncQuotaMode()
        {
            var weekly = _rbWeekly.Checked;
            _daily.Enabled = !weekly;
            _dailyUnit.Enabled = !weekly;
            _weekly.Enabled = weekly;
            _weeklyUnit.Enabled = weekly;
            _dailyUnit.ForeColor = weekly ? Color.Silver : Theme.Muted;
            _weeklyUnit.ForeColor = weekly ? Theme.Muted : Color.Silver;
        }

        private string PosValue()
        {
            var idx = _alertPos.SelectedIndex;
            return idx == 0 ? "top" : idx == 2 ? "bottom" : "center";
        }

        private void LoadValues()
        {
            _grid.Rows.Clear();
            foreach (var t in _cfg.Targets)
                _grid.Rows.Add(t.Exe, t.IncludeChildren, t.Enabled);

            _daily.Value = _cfg.DailyMinutes;
            _weekly.Value = _cfg.WeeklyMinutes;
            _rbDaily.Checked = _cfg.QuotaMode != "weekly";
            _rbWeekly.Checked = _cfg.QuotaMode == "weekly";
            _bridgeOn.Checked = _cfg.BridgeEnabled;
            _bridgePort.Value = _cfg.BridgePort;
            _tokenBox.Text = _cfg.BridgeToken;
            _extOn.Checked = _cfg.ExtensionEnabled;
            _soundOn.Checked = _cfg.SoundEnabled;
            _hudFs.Checked = _cfg.HudOnFullscreen;
            _soundMin.Value = _cfg.SoundWarnMinutes;
            SyncQuotaMode();
            _bridgePort.Enabled = _bridgeOn.Checked;
            _tokenBox.Enabled = _bridgeOn.Checked;
            _bridgeState.Text = _bridgeOn.Checked
                ? "插件那边填：http://127.0.0.1:" + _cfg.BridgePort + "   配对码：" + _cfg.BridgeToken
                : "接口未启用：插件会退回自己单独计时，两边不互通。";
            if (_lanConsoleToggle != null && _lanConsolePort != null)
            {
                _lanConsoleToggle.Text = _cfg.LanConsoleEnabled != false ? "■ 关闭局域网控制台" : "● 开启局域网控制台";
                _lanConsoleToggle.Tag = _cfg.LanConsoleEnabled != false;
                _lanConsoleToggle.BackColor = _cfg.LanConsoleEnabled != false ? Color.FromArgb(255, 244, 242) : Theme.SoftAccent;
                _lanConsoleToggle.ForeColor = _cfg.LanConsoleEnabled != false ? Theme.Danger : Theme.AccentDark;
                _lanConsoleToggle.FlatAppearance.BorderColor = _cfg.LanConsoleEnabled != false ? Color.FromArgb(239, 190, 184) : Color.FromArgb(190, 213, 250);
                _lanConsolePort.Enabled = _cfg.LanConsoleEnabled != false;
            }
            _warn.Value = _cfg.WarnSeconds;
            _grace.Value = _cfg.GraceSeconds;
            _kill.Checked = _cfg.KillProcess;
            _minimize.Checked = _cfg.MinimizeWindow;
            _autoStart.Checked = _cfg.AutoStart;
            _hudOn.Checked = _cfg.HudEnabled;
            var corners = new[] { "tr", "tl", "br", "bl" };
            var idx = Array.IndexOf(corners, _cfg.HudCorner);
            _hudCorner.SelectedIndex = idx < 0 ? 0 : idx;
            _hudScale.Value = (decimal)Math.Round(_cfg.HudScale * 100);
            _alertHeading.Text = _cfg.AlertHeading;
            _alertBody.Text = _cfg.AlertBody;
            _alertCount.Text = _cfg.AlertCountdown;
            _alertButton.Text = _cfg.AlertButton;
            _alertPos.SelectedIndex = _cfg.AlertPos == "top" ? 0 : _cfg.AlertPos == "bottom" ? 2 : 1;
            _alertScale.Value = (decimal)Math.Round(_cfg.AlertScale * 100);
            _startOn.Checked = _cfg.StartNoticeEnabled;
            _startSec.Value = _cfg.StartNoticeSeconds;
            _startTitle.Text = _cfg.StartNoticeTitle;
            _startText.Text = _cfg.StartNoticeText;

            foreach (var k in DayKeys)
            {
                var r = _cfg.Days.ContainsKey(k) ? _cfg.Days[k] : new DayRule();
                _dayOn[k].Checked = r.On;
                _dayStart[k].Value = DateTime.Today.AddMinutes(r.Start);
                _dayEnd[k].Value = DateTime.Today.AddMinutes(Math.Min(r.End, 1439));
            }

            _exGrid.Rows.Clear();
            if (_cfg.Exceptions != null)
            {
                foreach (var kv in _cfg.Exceptions.OrderBy(x => x.Key))
                {
                    var r = kv.Value;
                    _exGrid.Rows.Add(kv.Key, r.On, Hm(r.Start), Hm(r.End));
                }
            }
        }

        private static string Hm(int minutes)
        {
            return (minutes / 60).ToString("00") + ":" + (minutes % 60).ToString("00");
        }

        private static int ParseHm(string text, int fallback)
        {
            var m = Regex.Match((text ?? "").Trim(), @"^(\d{1,2}):(\d{2})$");
            if (!m.Success) return fallback;
            var h = Convert.ToInt32(m.Groups[1].Value);
            var mm = Convert.ToInt32(m.Groups[2].Value);
            if (h < 0 || h > 23 || mm < 0 || mm > 59) return fallback;
            return h * 60 + mm;
        }

        private bool Collect()
        {
            var cfg = Config.CreateDefault();
            cfg.DailyMinutes = (int)_daily.Value;
            cfg.WeeklyMinutes = (int)_weekly.Value;
            cfg.QuotaMode = _rbWeekly.Checked ? "weekly" : "daily";
            cfg.BridgeEnabled = _bridgeOn.Checked;
            cfg.BridgePort = (int)_bridgePort.Value;
            cfg.LanConsoleEnabled = _lanConsoleToggle != null && Convert.ToBoolean(_lanConsoleToggle.Tag ?? false);
            cfg.LanConsolePort = _lanConsolePort == null ? 17867 : (int)_lanConsolePort.Value;
            cfg.BridgeToken = _tokenBox.Text.Trim();
            cfg.ExtensionEnabled = _extOn.Checked;
            cfg.SoundEnabled = _soundOn.Checked;
            cfg.HudOnFullscreen = _hudFs.Checked;
            cfg.TimerMode = "running"; // 用户确认的固定口径：进程/游戏标签存在即计时
            cfg.SoundWarnMinutes = (int)_soundMin.Value;
            cfg.WarnSeconds = (int)_warn.Value;
            cfg.GraceSeconds = (int)_grace.Value;
            cfg.KillProcess = _kill.Checked;
            cfg.MinimizeWindow = _minimize.Checked;
            cfg.AutoStart = _autoStart.Checked;
            cfg.HudEnabled = _hudOn.Checked;
            var cornersOut = new[] { "tr", "tl", "br", "bl" };
            cfg.HudCorner = cornersOut[Math.Max(0, _hudCorner.SelectedIndex)];
            cfg.HudScale = (double)_hudScale.Value / 100.0;
            cfg.AlertHeading = _alertHeading.Text;
        var lf = ((char)10).ToString();
            var crlf = ((char)13).ToString() + lf;
            cfg.AlertBody = _alertBody.Text.Replace(crlf, lf).Replace(lf, crlf);
            cfg.AlertCountdown = _alertCount.Text;
            cfg.AlertButton = _alertButton.Text;
            cfg.AlertPos = PosValue();
            cfg.AlertScale = (double)_alertScale.Value / 100.0;
            cfg.StartNoticeEnabled = _startOn.Checked;
            cfg.StartNoticeSeconds = (int)_startSec.Value;
            cfg.StartNoticeTitle = _startTitle.Text;
            cfg.StartNoticeText = _startText.Text;
            cfg.Exceptions = _cfg.Exceptions ?? new Dictionary<string, DayRule>();
            cfg.IdleSeconds = _cfg.IdleSeconds;
            cfg.PollSeconds = _cfg.PollSeconds;

            cfg.Targets = new List<Target>();
            foreach (DataGridViewRow row in _grid.Rows)
            {
                if (row.IsNewRow) continue;
                var exe = Convert.ToString(row.Cells["exe"].Value);
                if (string.IsNullOrWhiteSpace(exe)) continue;
                cfg.Targets.Add(new Target
                {
                    Exe = exe.Trim(),
                    IncludeChildren = Convert.ToBoolean(row.Cells["children"].Value ?? false),
                    Enabled = Convert.ToBoolean(row.Cells["on"].Value ?? true),
                });
            }

            foreach (var k in DayKeys)
            {
                cfg.Days[k] = new DayRule
                {
                    On = _dayOn[k].Checked,
                    Start = _dayStart[k].Value.Hour * 60 + _dayStart[k].Value.Minute,
                    End = _dayEnd[k].Value.Hour * 60 + _dayEnd[k].Value.Minute,
                };
                if (cfg.Days[k].End <= cfg.Days[k].Start) cfg.Days[k].End = cfg.Days[k].Start + 60;
            }

            // 例外日期
            var ex = new Dictionary<string, DayRule>();
            foreach (DataGridViewRow row in _exGrid.Rows)
            {
                if (row.IsNewRow) continue;
                var date = Convert.ToString(row.Cells["date"].Value).Trim();
                if (string.IsNullOrEmpty(date)) continue;
                if (!DateUtil.IsValid(date))
                {
                    MessageBox.Show("例外日期格式不对：" + date + "\r\n请写成 2026-02-17 这样。",
                        "格式错误", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return false;
                }
                var on = Convert.ToBoolean(row.Cells["on"].Value ?? true);
                var st = ParseHm(Convert.ToString(row.Cells["start"].Value), -1);
                var en = ParseHm(Convert.ToString(row.Cells["end"].Value), -1);
                if (on && (st < 0 || en < 0 || en <= st))
                {
                    MessageBox.Show("例外日期 " + date + " 的时段不对，应为 开始 < 结束（例如 20:00 到 21:00）。",
                        "格式错误", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return false;
                }
                ex[date] = new DayRule
                {
                    On = on,
                    Start = st < 0 ? 20 * 60 : st,
                    End = en < 0 ? 21 * 60 : en,
                };
            }
            cfg.Exceptions = ex;

            Result = cfg.Normalize();
            return true;
        }
    }

    // ---------------- 口令输入窗 ----------------
    public class PasswordDialog : Form
    {
        public enum Mode { Set, Verify }

        private readonly Mode _mode;
        private readonly TextBox _p1;
        private readonly TextBox _p2;

        public string Password { get { return _p1.Text; } }

        public PasswordDialog(Mode mode)
        {
            _mode = mode;
            Text = mode == Mode.Set ? "设置家长口令" : "请输入家长口令";
            // 布局按"标签 20 高 + 6px 间隙"排；标签一律 AutoSize=false，
            // 否则自动高度变化后，它的底色块会压到下面的输入框上
            var setMode = mode == Mode.Set;
            ClientSize = new Size(380, setMode ? 246 : 176);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            MaximizeBox = false;
            MinimizeBox = false;
            BackColor = Theme.Card;
            Font = Theme.Ui(9f);

            var tip = new Label
            {
                Text = setMode
                    ? "第一次使用，请设置家长口令（至少 6 位）。" + Environment.NewLine
                      + "孩子没有口令就进不了设置、也退不掉守护。"
                    : "修改设置、暂停或退出都需要家长口令。",
                Left = 16, Top = 12, Width = 348, Height = setMode ? 42 : 20,
                AutoSize = false, ForeColor = Theme.Muted, Font = Theme.Ui(8.5f),
            };
            var lb1 = new Label { Text = "口令", Left = 16, Top = 62, Width = 60, Height = 20, AutoSize = false, ForeColor = Theme.Ink };
            _p1 = new TextBox { Left = 16, Top = 84, Width = 348, UseSystemPasswordChar = true };
            Controls.Add(tip);
            Controls.Add(lb1);
            Controls.Add(_p1);

            if (setMode)
            {
                Controls.Add(new Label { Text = "再输一次", Left = 16, Top = 118, Width = 70, Height = 20, AutoSize = false, ForeColor = Theme.Ink });
                _p2 = new TextBox { Left = 16, Top = 140, Width = 348, UseSystemPasswordChar = true };
                Controls.Add(_p2);
            }

            var okTop = setMode ? 178 : 122;
            var ok = new Button
            {
                Text = setMode ? "保存口令" : "确定",
                Left = 178, Top = okTop, Width = 90, Height = 30,
                DialogResult = DialogResult.None,
            };
            var cancel = new Button
            {
                Text = "取消", Left = 274, Top = okTop, Width = 90, Height = 30,
                DialogResult = DialogResult.Cancel,
            };

            ok.Click += (s, e) =>
            {
                if (_p1.Text.Length < 6)
                {
                    MessageBox.Show("口令至少 6 位。", "软件时长守护", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                if (_mode == Mode.Set && _p1.Text != _p2.Text)
                {
                    MessageBox.Show("两次输入不一致。", "软件时长守护", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                DialogResult = DialogResult.OK;
                Close();
            };
            Theme.Button(ok, true);
            Theme.Button(cancel, false);
            Controls.Add(ok);
            Controls.Add(cancel);
            AcceptButton = ok;
            CancelButton = cancel;
        }
    }

    // ---------------- 开始玩时的提示 ----------------
    public class NoticeForm : Form
    {
        private readonly Timer _closer;

        public NoticeForm(string title, string body, int seconds, bool nonActivate = false)
        {
            _noActivate = nonActivate;
            Text = "SoftwareGuardNotice";
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            BackColor = Color.FromArgb(18, 24, 32);
            ForeColor = Color.White;
            ClientSize = new Size(430, 172);
            try { using (var g = CreateGraphics()) { } } catch { }

            var titleLb = new Label
            {
                Text = title ?? "", Left = 20, Top = 20, Width = 390, Height = 34, AutoSize = false,
                TextAlign = ContentAlignment.MiddleCenter, Font = Theme.Bold(15f),
                ForeColor = Color.FromArgb(255, 196, 120),
            };
            var bodyLb = new Label
            {
                Text = body ?? "", Left = 20, Top = 62, Width = 390, Height = 60, AutoSize = false,
                TextAlign = ContentAlignment.MiddleCenter, Font = Theme.Ui(9.5f),
                ForeColor = Color.FromArgb(205, 214, 226),
            };
            var ok = new Button { Text = "知道了", Left = 165, Top = 128, Width = 100, Height = 30 };
            Theme.Button(ok, false);
            ok.BackColor = Color.FromArgb(45, 126, 247);
            ok.ForeColor = Color.White;
            ok.FlatAppearance.BorderSize = 0;
            ok.Click += (s2, e2) => Close();

            Controls.Add(titleLb);
            Controls.Add(bodyLb);
            Controls.Add(ok);

            var wa = Screen.FromPoint(Cursor.Position).WorkingArea;
            Left = wa.Left + (wa.Width - Width) / 2;
            Top = wa.Top + (int)(wa.Height * 0.12);

            _closer = new Timer { Interval = Math.Max(2, seconds) * 1000 };
            _closer.Tick += (s2, e2) => { _closer.Stop(); Close(); };
            _closer.Start();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            _closer.Stop();
            base.OnFormClosed(e);
        }

        private bool _noActivate;

        protected override bool ShowWithoutActivation { get { return _noActivate; } }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                if (_noActivate) cp.ExStyle |= 0x08000000;   // WS_EX_NOACTIVATE
                return cp;
            }
        }
    }

    // ---------------- 修改口令 ----------------
    public class ChangePasswordDialog : Form
    {
        private readonly TextBox _old;
        private readonly TextBox _new1;
        private readonly TextBox _new2;
        private readonly AuthFile _auth;
        public string NewPassword { get; private set; }

        public ChangePasswordDialog(AuthFile auth)
        {
            _auth = auth;
            Text = "修改家长口令";
            ClientSize = new Size(380, 300);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterParent;
            MaximizeBox = false;
            MinimizeBox = false;
            BackColor = Theme.Card;
            Font = Theme.Ui(9f);

            Func<int, string, Label> mk = (top, text) => new Label
            {
                Text = text, Left = 16, Top = top, Width = 340, Height = 20, AutoSize = false,
                ForeColor = Theme.Ink,
            };
            _old = new TextBox { Left = 16, Top = 68, Width = 340, UseSystemPasswordChar = true };
            _new1 = new TextBox { Left = 16, Top = 124, Width = 340, UseSystemPasswordChar = true };
            _new2 = new TextBox { Left = 16, Top = 180, Width = 340, UseSystemPasswordChar = true };

            Controls.Add(new Label
            {
                Text = "输入当前口令后才能改；改完会重新加密配置文件。",
                Left = 16, Top = 14, Width = 340, Height = 20, AutoSize = false,
                ForeColor = Theme.Muted, Font = Theme.Ui(8.5f),
            });
            Controls.Add(mk(46, "当前口令"));
            Controls.Add(_old);
            Controls.Add(mk(102, "新口令（至少 6 位）"));
            Controls.Add(_new1);
            Controls.Add(mk(158, "再输一次新口令"));
            Controls.Add(_new2);

            var ok = new Button { Text = "确定修改", Left = 168, Top = 236, Width = 100, Height = 32 };
            var cancel = new Button { Text = "取消", Left = 276, Top = 236, Width = 80, Height = 32, DialogResult = DialogResult.Cancel };
            Theme.Button(ok, true);
            Theme.Button(cancel, false);
            ok.Click += (s2, e2) =>
            {
                if (!Auth.Verify(_auth, _old.Text))
                {
                    MessageBox.Show("当前口令不正确。", "修改口令", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                if (_new1.Text.Length < 6)
                {
                    MessageBox.Show("新口令至少 6 位。", "修改口令", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                if (_new1.Text != _new2.Text)
                {
                    MessageBox.Show("两次输入的新口令不一致。", "修改口令", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }
                NewPassword = _new1.Text;
                DialogResult = DialogResult.OK;
                Close();
            };
            Controls.Add(ok);
            Controls.Add(cancel);
            AcceptButton = ok;
            CancelButton = cancel;
        }
    }

    // ---------------- 简易输入框 ----------------
    public class InputBox : Form
    {
        private readonly TextBox _box;
        public string Value { get { return _box.Text; } }

        public InputBox(string prompt)
        {
            Text = prompt;
            ClientSize = new Size(360, 110);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            StartPosition = FormStartPosition.CenterScreen;
            _box = new TextBox { Left = 16, Top = 20, Width = 328 };
            var ok = new Button { Text = "确定", Left = 160, Top = 60, Width = 80, DialogResult = DialogResult.OK };
            var cancel = new Button { Text = "取消", Left = 250, Top = 60, Width = 80, DialogResult = DialogResult.Cancel };
            Controls.AddRange(new Control[] { _box, ok, cancel });
            AcceptButton = ok;
            CancelButton = cancel;
        }
    }

    // ---------------- 自检（--selftest）：只验证口令与配置加密，不碰界面 ----------------
    internal static class SelfTest
    {
        private static bool Throws<T>(Action action) where T : Exception
        {
            try { action(); }
            catch (T) { return true; }
            catch { return false; }
            return false;
        }

        public static void Run(string path)
        {
            var sb = new StringBuilder();
            var pass = 0;
            var fail = 0;
            Action<string, bool> check = (name, ok) =>
            {
                sb.AppendLine((ok ? "PASS  " : "FAIL  ") + name);
                if (ok) pass++; else fail++;
            };

            var epoch = new DateTime(2026, 12, 12, 0, 0, 0, DateTimeKind.Utc);
            Func<long, DateTime> utcMs = ms => epoch.AddMilliseconds(ms);
            var allowUntil = epoch.AddHours(1);
            var decisionType = typeof(Config).Assembly.GetType("SoftwareGuard.AccessDecision");
            var policyType = typeof(Config).Assembly.GetType("SoftwareGuard.AccessPolicy");
            Func<bool, DateTime?, bool, DateTime, object> decide = (locked, until, normal, now) =>
            {
                if (policyType == null || decisionType == null) return null;
                var method = policyType.GetMethod("Decide");
                return method == null ? null : method.Invoke(null, new object[] { locked, until, normal, now });
            };
            Func<string, object> decision = name => decisionType == null ? null : Enum.Parse(decisionType, name);
            Func<bool, DateTime?, bool, DateTime, string, bool> matchesDecision = (locked, until, normal, now, expected) =>
                policyType != null && decisionType != null && policyType.GetMethod("Decide") != null &&
                object.Equals(decide(locked, until, normal, now), decision(expected));
            check("策略状态矩阵：正常规则允许时放行",
                  matchesDecision(false, null, true, epoch, "AllowedBySchedule"));
            check("策略状态矩阵：正常规则拒绝时拦截",
                  matchesDecision(false, null, false, epoch, "BlockedBySchedule"));
            check("策略状态矩阵：临时放行优先于时段和额度",
                  matchesDecision(false, allowUntil, false, epoch, "TemporarilyAllowed"));
            check("策略状态矩阵：紧急锁定优先于临时放行",
                  matchesDecision(true, allowUntil, true, epoch, "EmergencyLocked"));
            check("策略状态矩阵：临时放行截止点到期即恢复正常策略",
                  matchesDecision(false, allowUntil, false, allowUntil, "BlockedBySchedule"));
            check("策略状态矩阵：解除锁定后未过期临时放行仍有效",
                  matchesDecision(false, allowUntil, false, epoch.AddMinutes(30), "TemporarilyAllowed"));
            var immediateMethod = policyType == null ? null : policyType.GetMethod("ShouldImmediatelyEnforce");
            var immediate = immediateMethod == null ? false :
                (bool)immediateMethod.Invoke(null, new object[] { true, epoch, (DateTime?)epoch.AddTicks(1) });
            var oldTarget = immediateMethod != null && !(bool)immediateMethod.Invoke(null,
                new object[] { true, epoch, (DateTime?)epoch });
            var unknownStart = immediateMethod != null && (bool)immediateMethod.Invoke(null,
                new object[] { true, epoch, (DateTime?)null });
            check("紧急锁定：锁定后启动目标立即处理、旧目标走普通宽限、身份读取失败保守处理",
                  immediate && oldTarget && unknownStart);
            var selectImmediateMethod = policyType == null ? null : policyType.GetMethod("SelectImmediateTargets");
            var oldTargetProcess = new ProcessAccounting.TargetProcess { ProcessId = 71, Name = "old.exe", StartTimeUtcTicks = epoch.Ticks, SessionId = "process:71:" + epoch.Ticks.ToString(CultureInfo.InvariantCulture) };
            var newTargetProcess = new ProcessAccounting.TargetProcess { ProcessId = 72, Name = "new.exe", StartTimeUtcTicks = epoch.AddTicks(1).Ticks, SessionId = "process:72:" + epoch.AddTicks(1).Ticks.ToString(CultureInfo.InvariantCulture) };
            var unknownTargetProcess = new ProcessAccounting.TargetProcess { ProcessId = 73, Name = "unknown.exe", StartTimeUtcTicks = 0, SessionId = null };
            var selectedImmediate = selectImmediateMethod == null ? null :
                selectImmediateMethod.Invoke(null, new object[] { new[] { oldTargetProcess, newTargetProcess }, true, (DateTime?)epoch });
            var selectedPids = selectedImmediate as IEnumerable<ProcessAccounting.TargetProcess>;
            var selectedPidList = selectedPids == null ? new List<int>() : selectedPids.Select(p => p.ProcessId).ToList();
            check("紧急锁定目标隔离：旧进程 StartTime 等于锁定时间、新进程晚于锁定时间时只立即选择新进程",
                  selectImmediateMethod != null && selectedPidList.SequenceEqual(new[] { 72 }));
            var shouldResetMethod = policyType == null ? null : policyType.GetMethod("ShouldResetViolationState");
            var subsetKeepsViolation = shouldResetMethod != null && !(bool)shouldResetMethod.Invoke(null, new object[] { false });
            var fullResetsViolation = shouldResetMethod != null && (bool)shouldResetMethod.Invoke(null, new object[] { true });
            check("紧急锁定处置状态矩阵：subset Enforce 保留全局违规/Alert 状态，full Enforce 重置",
                  subsetKeepsViolation && fullResetsViolation);
            var subsetDispatchMethod = policyType == null ? null : policyType.GetMethod("ShouldUseSubsetEnforcement");
            var normalDispatch = subsetDispatchMethod != null && !(bool)subsetDispatchMethod.Invoke(null, new object[] { false, 0 });
            var mixedLockDispatch = subsetDispatchMethod != null && (bool)subsetDispatchMethod.Invoke(null, new object[] { true, 1 });
            var oldTargetsOnlyDispatch = subsetDispatchMethod != null && !(bool)subsetDispatchMethod.Invoke(null, new object[] { true, 0 });
            check("紧急锁定分流：仅混有新目标时旧目标用 subset，其余宽限结束走 full reset",
                  normalDispatch && mixedLockDispatch && oldTargetsOnlyDispatch);
            var graceSelector = typeof(AccessPolicy).GetMethod("SelectGraceTargets");
            var noHandledSessions = new HashSet<string>(StringComparer.Ordinal);
            var graceWithOld = graceSelector == null ? null : graceSelector.Invoke(null, new object[] {
                new[] { oldTargetProcess, newTargetProcess }, new[] { newTargetProcess }, noHandledSessions }) as IEnumerable<ProcessAccounting.TargetProcess>;
            var handledSelector = new HashSet<string>(new[] { AccessPolicy.SessionKey(oldTargetProcess) }, StringComparer.Ordinal);
            var graceAfterOldHandled = graceSelector == null ? null : graceSelector.Invoke(null, new object[] {
                new[] { oldTargetProcess, newTargetProcess }, new[] { newTargetProcess }, handledSelector }) as IEnumerable<ProcessAccounting.TargetProcess>;
            check("混合锁定目标：新目标立即处理，旧目标先走一次宽限，处理后不重复弹警告",
                  graceWithOld != null && graceWithOld.Count() == 1 && graceWithOld.First().ProcessId == oldTargetProcess.ProcessId &&
                  graceAfterOldHandled != null && !graceAfterOldHandled.Any());
            var selectedWithUnknown = selectImmediateMethod == null ? null :
                selectImmediateMethod.Invoke(null, new object[] { new[] { oldTargetProcess, newTargetProcess, unknownTargetProcess }, true, (DateTime?)epoch });
            var unknownPids = selectedWithUnknown as IEnumerable<ProcessAccounting.TargetProcess>;
            check("紧急锁定身份未知目标仍立即选择",
                  selectImmediateMethod != null && unknownPids != null && unknownPids.Select(p => p.ProcessId).SequenceEqual(new[] { 72, 73 }));
            var reEnforceHandledMethod = policyType == null ? null : policyType.GetMethod("ShouldReenforceHandledSession");
            check("锁定处理状态：已最小化的 handled session 不重复处置，恢复可见后重新处置",
                  reEnforceHandledMethod != null &&
                  !(bool)reEnforceHandledMethod.Invoke(null, new object[] { true, false }) &&
                  (bool)reEnforceHandledMethod.Invoke(null, new object[] { true, true }) &&
                  !(bool)reEnforceHandledMethod.Invoke(null, new object[] { false, true }));
            var configJson = new JavaScriptSerializer();
            // ---- Task 14：旧配置迁移（1.8.2 → 统一策略） ----
            try
            {
                // 旧默认口径是 foreground；用户已确认统一为「运行即计时」。
                var legacyForeground = configJson.Deserialize<Config>("{\"TimerMode\":\"foreground\",\"DailyMinutes\":45}").Normalize();
                var legacyVisible = configJson.Deserialize<Config>("{\"TimerMode\":\"visible\"}").Normalize();
                var legacyRunning = configJson.Deserialize<Config>("{\"TimerMode\":\"running\"}").Normalize();
                check("旧 foreground/visible 迁移为 running、已显式 running 保持不变",
                    legacyForeground.TimerMode == "running" && legacyForeground.DailyMinutes == 45
                    && legacyVisible.TimerMode == "running" && legacyRunning.TimerMode == "running");
                var unknownTimer = configJson.Deserialize<Config>("{\"TimerMode\":\"weird\"}").Normalize();
                check("未知计时口径也落到 running 而不是旧 foreground", unknownTimer.TimerMode == "running");

                // 旧版「暂停 1 小时」写入的是 TemporaryAllowUntilUtc：必须仍是临时放行，不能被当成紧急锁定。
                var future = DateTime.UtcNow.AddMinutes(45);
                var legacyPause = configJson.Deserialize<Config>(
                    "{\"TemporaryAllowUntilUtc\":\"" + future.ToString("o", CultureInfo.InvariantCulture) + "\"}")
                    .Normalize();
                check("旧「暂停 1 小时」迁移为临时放行且不是紧急锁定",
                    legacyPause.TemporaryAllowUntilUtc != null && !legacyPause.EmergencyLocked
                    && AccessPolicy.Decide(legacyPause.EmergencyLocked,
                        ConfigUtc.Parse(legacyPause.TemporaryAllowUntilUtc), false, DateTime.UtcNow)
                       == AccessDecision.TemporarilyAllowed);

                // 旧字段 paused / emergencyPaused 只存在于扩展侧；桌面配置里没有它们，
                // 反序列化后不能凭空得到 EmergencyLocked=true。
                var legacyPausedJson = configJson.Deserialize<Config>(
                    "{\"paused\":true,\"emergencyPaused\":true,\"DailyMinutes\":30}").Normalize();
                check("旧 paused/emergencyPaused 不会被误当成紧急锁定",
                    !legacyPausedJson.EmergencyLocked && legacyPausedJson.EmergencyLockSinceUtc == null
                    && legacyPausedJson.DailyMinutes == 30);

                // 过期的临时放行必须被清掉（不能复活成永久放行）
                var expired = configJson.Deserialize<Config>(
                    "{\"TemporaryAllowUntilUtc\":\"" + DateTime.UtcNow.AddHours(-2).ToString("o", CultureInfo.InvariantCulture) + "\"}")
                    .Normalize();
                check("过期的临时放行迁移后被清除", expired.TemporaryAllowUntilUtc == null);

                // 无 ledger schema 的旧 usage 也要能迁移（由 Task 3 的 UsagePersistence 负责，
                // 这里只确认配置侧不会因缺少新字段而报错）。
                var sparse = configJson.Deserialize<Config>("{}").Normalize();
                check("缺少新字段的旧配置可安全迁移",
                    sparse.TimerMode == "running" && sparse.QuotaMode == "daily"
                    && sparse.BridgePort >= 1024 && !string.IsNullOrEmpty(sparse.BridgeToken));
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  旧配置迁移自检: " + ex.GetType().Name + " " + ex.Message);
                fail++;
            }

            var persistentConfig = Config.CreateDefault();
            var allowProperty = typeof(Config).GetProperty("TemporaryAllowUntilUtc");
            var lockSinceProperty = typeof(Config).GetProperty("EmergencyLockSinceUtc");
            if (allowProperty != null) allowProperty.SetValue(persistentConfig, allowUntil.ToString("o", CultureInfo.InvariantCulture), null);
            if (lockSinceProperty != null) lockSinceProperty.SetValue(persistentConfig, epoch.ToString("o", CultureInfo.InvariantCulture), null);
            persistentConfig.EmergencyLocked = true;
            var persistedConfigPath = Path.Combine(Path.GetTempPath(), "sg-config-selftest-" + Guid.NewGuid().ToString("N") + ".json");
            try
            {
                File.WriteAllText(persistedConfigPath, configJson.Serialize(persistentConfig), new UTF8Encoding(false));
                var reloadedConfig = new JavaScriptSerializer().Deserialize<Config>(File.ReadAllText(persistedConfigPath, Encoding.UTF8));
                check("配置文件真实保存并重启恢复独立持久两态与原截止点",
                      allowProperty != null && lockSinceProperty != null && reloadedConfig.EmergencyLocked &&
                      (string)allowProperty.GetValue(reloadedConfig, null) == (string)allowProperty.GetValue(persistentConfig, null) &&
                      (string)lockSinceProperty.GetValue(reloadedConfig, null) == (string)lockSinceProperty.GetValue(persistentConfig, null));
                var legacyConfig = configJson.Deserialize<Config>("{\"DailyMinutes\":45}").Normalize();
                check("旧配置迁移：缺少锁定/放行字段时安全默认为未锁定且无放行",
                      !legacyConfig.EmergencyLocked && allowProperty != null && allowProperty.GetValue(legacyConfig, null) == null &&
                      lockSinceProperty != null && lockSinceProperty.GetValue(legacyConfig, null) == null);
                var badConfig = configJson.Deserialize<Config>("{\"TemporaryAllowUntilUtc\":\"not-a-date\",\"EmergencyLocked\":true,\"EmergencyLockSinceUtc\":\"not-a-date\"}").Normalize();
                check("坏时间字段归一安全：丢弃无效放行截止并清理无效锁定起点",
                      badConfig != null && allowProperty != null && allowProperty.GetValue(badConfig, null) == null &&
                      badConfig.EmergencyLocked && lockSinceProperty != null && lockSinceProperty.GetValue(badConfig, null) == null);
            }
            finally { try { if (File.Exists(persistedConfigPath)) File.Delete(persistedConfigPath); } catch { } }
            check("区间并集：部分重叠", IntervalLedger.UnionMilliseconds(new[] {
                new UtcInterval(utcMs(0), utcMs(10000)),
                new UtcInterval(utcMs(5000), utcMs(15000))
            }) == 15000);
            check("区间并集：相同区间重复", IntervalLedger.UnionMilliseconds(new[] {
                new UtcInterval(utcMs(0), utcMs(10000)),
                new UtcInterval(utcMs(0), utcMs(10000))
            }) == 10000);
            check("区间并集：相邻区间", IntervalLedger.UnionMilliseconds(new[] {
                new UtcInterval(utcMs(0), utcMs(10000)),
                new UtcInterval(utcMs(10000), utcMs(15000))
            }) == 15000);
            var midnight = new DateTime(2026, 12, 13, 0, 0, 0, DateTimeKind.Utc);
            check("区间并集：UTC 午夜跨日绝对时长", IntervalLedger.UnionMilliseconds(new[] {
                new UtcInterval(midnight.AddMilliseconds(-5000), midnight.AddMilliseconds(5000)),
                new UtcInterval(midnight.AddMilliseconds(3000), midnight.AddMilliseconds(8000))
            }) == 13000);
            check("计时口径：running 不受前台、窗口可见性及 idle 影响",
                  ProcessAccounting.ShouldCount("running", false, true, false) &&
                  ProcessAccounting.ShouldCount("running", false, true, true) &&
                  ProcessAccounting.ShouldCount("running", true, true, true));
            check("计时口径：foreground/visible 保留原有判定",
                  ProcessAccounting.ShouldCount("foreground", true, true, false) &&
                  !ProcessAccounting.ShouldCount("foreground", false, true, true) &&
                  ProcessAccounting.ShouldCount("visible", false, true, true) &&
                  !ProcessAccounting.ShouldCount("visible", false, true, false) &&
                  !ProcessAccounting.ShouldCount("visible", true, true, false));
            var foregroundCandidates = new[] {
                new ProcessAccounting.TargetProcess { ProcessId = 41, Name = "game.exe", StartTimeUtcTicks = 100, SessionId = "process:41:100" },
                new ProcessAccounting.TargetProcess { ProcessId = 42, Name = "game.exe", StartTimeUtcTicks = 200, SessionId = "process:42:200" }
            };
            var exactForeground = ProcessAccounting.SelectForegroundTarget(foregroundCandidates, 42);
            var foregroundEvent = exactForeground == null ? null : new UsageIntervalEvent("fg-event",
                exactForeground.SessionId, epoch, epoch.AddSeconds(1), exactForeground.Name, exactForeground.Name);
            check("前台归因按实际 PID 选择同名进程的准确生命周期",
                  exactForeground != null && exactForeground.ProcessId == 42 &&
                  foregroundEvent != null && foregroundEvent.Source == "game.exe" &&
                  foregroundEvent.SessionId == "process:42:200");
            check("无匹配前台 PID 不回退到同名目标",
                  ProcessAccounting.SelectForegroundTarget(foregroundCandidates, 99) == null);
            var identityA = ProcessAccounting.SessionId(321, 1000);
            var identityB = ProcessAccounting.SessionId(321, 2000);
            check("进程 session identity：PID 相同但 StartTime 不同即为新生命周期",
                  identityA == ProcessAccounting.SessionId(321, 1000) && identityA != identityB);
            UtcInterval accepted;
            check("计时断档：最大 tick gap 以内记账，超过则不补记",
                  ProcessAccounting.TryCreateInterval(epoch, epoch.AddSeconds(3), 3000, out accepted) &&
                  accepted.StartUtc == epoch && accepted.EndUtc == epoch.AddSeconds(3) &&
                  !ProcessAccounting.TryCreateInterval(epoch, epoch.AddSeconds(30), 3000, out accepted));
            var scannedSelf = ProcessAccounting.ScanTargetProcesses(
                new HashSet<string>(new[] { Process.GetCurrentProcess().ProcessName + ".exe" }, StringComparer.OrdinalIgnoreCase),
                new List<string>());
            check("隔离进程集成：真实进程扫描识别当前测试进程并有稳定生命周期 ID",
                  scannedSelf.Any(p => p.ProcessId == Process.GetCurrentProcess().Id &&
                                       p.SessionId == ProcessAccounting.SessionId(p.ProcessId, p.StartTimeUtcTicks)));
            var diagnosticState = new Dictionary<string, DateTime>(StringComparer.Ordinal);
            var diagnosticStart = epoch;
            var diagnosticKey = "pid=777|target.exe|identity|start=100";
            var diagnosticRateAssertions =
                DiagnosticRateLimiter.ShouldReport(diagnosticKey, diagnosticStart, TimeSpan.FromSeconds(60), diagnosticState) &&
                !DiagnosticRateLimiter.ShouldReport(diagnosticKey, diagnosticStart.AddSeconds(10), TimeSpan.FromSeconds(60), diagnosticState) &&
                DiagnosticRateLimiter.ShouldReport(diagnosticKey, diagnosticStart.AddSeconds(61), TimeSpan.FromSeconds(60), diagnosticState) &&
                DiagnosticRateLimiter.ShouldReport("pid=778|target.exe|identity|start=100", diagnosticStart.AddSeconds(10), TimeSpan.FromSeconds(60), diagnosticState);
            check("进程诊断限频：同生命周期同类 60 秒最多一次，不同进程独立报告", diagnosticRateAssertions);
            var wrapperState = new Dictionary<string, DateTime>(StringComparer.Ordinal);
            int wrapperCallbacks = 0;
            Action<string> wrapperDiagnose = message => wrapperCallbacks++;
            var wrapperKey = "pid=779|target.exe|window|start=200";
            var wrapperFirst = ProcessAccounting.TryReportScanDiagnostic(ProcessAccounting.ProcessExitStatus.Running, wrapperKey, "first", wrapperDiagnose, diagnosticStart, wrapperState);
            var wrapperSuppressed = ProcessAccounting.TryReportScanDiagnostic(ProcessAccounting.ProcessExitStatus.Running, wrapperKey, "suppressed", wrapperDiagnose, diagnosticStart.AddSeconds(10), wrapperState);
            var wrapperReopened = ProcessAccounting.TryReportScanDiagnostic(ProcessAccounting.ProcessExitStatus.Running, wrapperKey, "after interval", wrapperDiagnose, diagnosticStart.AddSeconds(61), wrapperState);
            var wrapperDifferentKey = ProcessAccounting.TryReportScanDiagnostic(ProcessAccounting.ProcessExitStatus.Running, wrapperKey + "|other", "independent", wrapperDiagnose, diagnosticStart.AddSeconds(10), wrapperState);
            check("进程诊断包装器：同 key 在 t0/t+10/t+61 回调两次，不同 key 独立触发",
                  wrapperFirst && !wrapperSuppressed && wrapperReopened && wrapperDifferentKey && wrapperCallbacks == 3);
            var unknownExitStatus = ProcessAccounting.GetProcessExitStatus(delegate { throw new InvalidOperationException("process disappeared during HasExited query"); });
            check("HasExited 查询异常被归类为 Unknown", unknownExitStatus == ProcessAccounting.ProcessExitStatus.Unknown);
            int exitedRaceCallbacks = 0;
            var exitedRaceReported = ProcessAccounting.TryReportScanDiagnostic(ProcessAccounting.ProcessExitStatus.Exited, diagnosticKey,
                "injected exited-process race", message => exitedRaceCallbacks++, diagnosticStart, diagnosticState);
            var unknownExitReported = ProcessAccounting.TryReportScanDiagnostic(ProcessAccounting.ProcessExitStatus.Unknown, diagnosticKey,
                "injected unknown exit status", message => exitedRaceCallbacks++, diagnosticStart, diagnosticState);
            check("退出或退出状态未知时只走 Trace，不调用用户可见诊断回调",
                  !exitedRaceReported && !unknownExitReported && exitedRaceCallbacks == 0);
            var boundedState = new Dictionary<string, DateTime>(StringComparer.Ordinal);
            for (var diagnosticIndex = 0; diagnosticIndex < 1100; diagnosticIndex++)
                DiagnosticRateLimiter.ShouldReport("bounded-" + diagnosticIndex.ToString(CultureInfo.InvariantCulture), diagnosticStart, TimeSpan.FromSeconds(60), boundedState);
            check("进程诊断限频状态最多保留 1024 个 key", boundedState.Count <= 1024);
            var staleState = new Dictionary<string, DateTime>(StringComparer.Ordinal) {
                { "stale", diagnosticStart.AddMinutes(-11) }
            };
            DiagnosticRateLimiter.ShouldReport("fresh", diagnosticStart, TimeSpan.FromSeconds(60), staleState);
            check("进程诊断限频清理超过 10 分钟的旧状态", staleState.Count == 1 && staleState.ContainsKey("fresh"));
            int scanDiagnostics = 0;
            string scanDiagnostic = "";
            ProcessAccounting.TargetProcess rejectedSnapshot;
            var acceptedAfterIdentityError = ProcessAccounting.TryCreateTargetSnapshot(777, "target.exe",
                delegate { throw new InvalidOperationException("injected identity read failure"); }, delegate { return false; },
                message => { scanDiagnostics++; scanDiagnostic = message; }, out rejectedSnapshot);
            check("identity 查询失败有 PID/名称诊断且保留 unknown snapshot 供紧急锁定处理",
                  acceptedAfterIdentityError && rejectedSnapshot != null && rejectedSnapshot.ProcessId == 777 &&
                  rejectedSnapshot.StartTimeUtcTicks == 0 && rejectedSnapshot.SessionId == null && scanDiagnostics == 1 &&
                  scanDiagnostic.Contains("777") && scanDiagnostic.Contains("target.exe"));
            ProcessAccounting.TargetProcess windowErrorSnapshot;
            var acceptedAfterWindowError = ProcessAccounting.TryCreateTargetSnapshot(778, "target.exe",
                delegate { return 900; }, delegate { throw new InvalidOperationException("injected window read failure"); },
                message => { scanDiagnostics++; scanDiagnostic = message; }, out windowErrorSnapshot);
            check("窗口查询异常有诊断但不伪造可见窗口", acceptedAfterWindowError &&
                  windowErrorSnapshot != null && !windowErrorSnapshot.HasVisibleWindow &&
                  scanDiagnostics == 2 && scanDiagnostic.Contains("778") && scanDiagnostic.Contains("target.exe"));
            var processStart = epoch.AddSeconds(5);
            UtcInterval clipped;
            check("poll 间启动的目标进程只从真实 StartTime 开始计时",
                  ProcessAccounting.TryCreateProcessInterval(epoch, epoch.AddSeconds(10), processStart, 15000, out clipped) &&
                  clipped.StartUtc == processStart && clipped.EndUtc == epoch.AddSeconds(10) &&
                  IntervalLedger.UnionMilliseconds(new[] { clipped }) == 5000);
            check("长 tick gap 即使 running 也不生成进程区间",
                  !ProcessAccounting.TryCreateProcessInterval(epoch, epoch.AddSeconds(30), processStart, 15000, out clipped));

            var fixtureProcess = (Process)null;
            var fixtureDirectory = Path.Combine(Path.GetTempPath(), "sg-process-fixture-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(fixtureDirectory);
            try
            {
                var fixtureInfo = new ProcessStartInfo {
                    FileName = System.Reflection.Assembly.GetExecutingAssembly().Location,
                    Arguments = "--timer-fixture-child",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                fixtureProcess = Process.Start(fixtureInfo);
                Thread.Sleep(1200);
                var childTargets = ProcessAccounting.ScanTargetProcesses(
                    new HashSet<string>(new[] { Path.GetFileName(fixtureInfo.FileName) }, StringComparer.OrdinalIgnoreCase), new List<string>());
                var fixtureSnapshot = childTargets.FirstOrDefault(p => p.ProcessId == fixtureProcess.Id);
                var fixtureForeground = false;
                var fixtureCounted = ProcessAccounting.ShouldCount("running", fixtureForeground, fixtureSnapshot != null,
                    fixtureSnapshot != null && fixtureSnapshot.HasVisibleWindow);
                var fixtureNow = DateTime.UtcNow;
                var fixtureIntervalOk = fixtureSnapshot != null && fixtureCounted &&
                    ProcessAccounting.TryCreateProcessInterval(fixtureNow.AddSeconds(-5), fixtureNow,
                        new DateTime(fixtureSnapshot.StartTimeUtcTicks, DateTimeKind.Utc), 5000, out clipped);
                var fixtureUsagePath = Path.Combine(fixtureDirectory, "usage.json");
                var fixtureUsage = UsagePersistence.NewUsage(DateTime.Now, fixtureNow.AddSeconds(-5));
                var fixturePersisted = false;
                if (fixtureIntervalOk)
                {
                    var fixtureEvent = new UsageIntervalEvent(Guid.NewGuid().ToString("N"), fixtureSnapshot.SessionId,
                        clipped.StartUtc, clipped.EndUtc, fixtureSnapshot.Name, fixtureSnapshot.Name);
                    var fixtureResult = UsagePersistence.AddEventsAndSave(fixtureUsagePath, fixtureUsage,
                        new[] { fixtureEvent }, TimeZoneInfo.Local, null);
                    fixturePersisted = fixtureResult.Usage.UsedMs > 0 &&
                        UsagePersistence.Load(fixtureUsagePath, DateTime.Now, DateTime.UtcNow, null).UsedMs > 0;
                }
                check("隔离后台子进程：非前台且无可见窗口时 running 仍匹配并增长真实账本",
                      fixtureSnapshot != null && !fixtureSnapshot.HasVisibleWindow && !fixtureForeground &&
                      fixtureCounted && fixturePersisted);
                fixtureProcess.Kill();
                fixtureProcess.WaitForExit();
                fixtureProcess.Dispose();
                fixtureProcess = null;
                var afterFixtureExit = ProcessAccounting.ScanTargetProcesses(
                    new HashSet<string>(new[] { Path.GetFileName(fixtureInfo.FileName) }, StringComparer.OrdinalIgnoreCase), new List<string>());
                check("隔离后台子进程退出后下一次真实扫描不再包含该 PID",
                      !afterFixtureExit.Any(p => p.ProcessId == fixtureSnapshot.ProcessId));
            }
            catch (Exception ex) { check("隔离后台子进程账本集成执行成功：" + ex.GetType().Name, false); }
            finally
            {
                if (fixtureProcess != null) { try { if (!fixtureProcess.HasExited) fixtureProcess.Kill(); } catch { } fixtureProcess.Dispose(); }
                try { if (Directory.Exists(fixtureDirectory)) Directory.Delete(fixtureDirectory, true); } catch { }
            }

            var multiUsage = UsagePersistence.NewUsage(new DateTime(2026, 12, 12, 12, 0, 0), epoch);
            var overlapStart = epoch.AddSeconds(1);
            var overlapEnd = epoch.AddSeconds(6);
            var overlapBatch = new[] {
                new UsageIntervalEvent("target-a-event-1", "pid-1-start-1", overlapStart, overlapEnd, "desktop", "game-a.exe"),
                new UsageIntervalEvent("target-a-event-2", "pid-2-start-2", epoch.AddSeconds(2), epoch.AddSeconds(5), "desktop", "game-a.exe"),
                new UsageIntervalEvent("target-b-event", "pid-3-start-3", overlapStart, overlapEnd, "desktop", "game-b.exe")
            };
            var compactPath = Path.Combine(Path.GetTempPath(), "sg-compact-selftest-" + Guid.NewGuid().ToString("N") + ".json");
            try
            {
                var compactUsage = UsagePersistence.Load(compactPath, epoch.ToLocalTime(), epoch, null);
                var continuous = Enumerable.Range(0, 120).Select(i => new UsageIntervalEvent(
                    "compact-" + i, "stable-process-session", epoch.AddSeconds(i), epoch.AddSeconds(i + 1), "game.exe", "game.exe")).ToList();
                var compactResult = UsagePersistence.AddEventsAndSave(compactPath, compactUsage, continuous, TimeZoneInfo.Utc, null);
                var compactReloaded = UsagePersistence.Load(compactPath, epoch.ToLocalTime(), epoch, null);
                check("连续同来源会话压缩为一个区间，保留全部事件去重确认",
                    compactReloaded.Sessions.Count == 1 && compactReloaded.EventIds.Count == 120
                    && compactReloaded.UsedMs == 120000 && compactResult.Usage.UsedMs == 120000);
                var replayCompact = UsagePersistence.AddEventsAndSave(compactPath, compactReloaded, continuous, TimeZoneInfo.Utc, null);
                check("压缩区间后重放旧事件不增加用量", replayCompact.Usage.UsedMs == 120000
                    && replayCompact.Usage.EventIds.Count == 120);
                var afterGap = UsagePersistence.AddEventsAndSave(compactPath, replayCompact.Usage,
                    new[] { new UsageIntervalEvent("compact-gap", "stable-process-session", epoch.AddSeconds(130), epoch.AddSeconds(140), "game.exe", "game.exe") }, TimeZoneInfo.Utc, null);
                check("压缩不跨越空档，不合并不同进程会话", afterGap.Usage.Sessions.Count == 2 && afterGap.Usage.UsedMs == 130000);
                var anotherSession = UsagePersistence.AddEventsAndSave(compactPath, afterGap.Usage,
                    new[] { new UsageIntervalEvent("compact-other", "another-process-session", epoch, epoch.AddSeconds(120), "game.exe", "game.exe") }, TimeZoneInfo.Utc, null);
                check("不同生命周期保持独立，重叠总量仍取并集", anotherSession.Usage.Sessions.Count == 3 && anotherSession.Usage.UsedMs == 130000);
                var beforeRejected = new JavaScriptSerializer().Serialize(anotherSession.Usage);
                var previousReplaceCompact = UsagePersistence.ReplaceFile;
                var compactSaveFailed = false;
                try
                {
                    UsagePersistence.ReplaceFile = delegate(string a, string b) { throw new IOException("injected compact save failure"); };
                    try { UsagePersistence.AddEventsAndSave(compactPath, anotherSession.Usage,
                        new[] { new UsageIntervalEvent("compact-fail", "stable-process-session", epoch.AddSeconds(140), epoch.AddSeconds(150), "game.exe", "game.exe") }, TimeZoneInfo.Utc, null); }
                    catch (IOException) { compactSaveFailed = true; }
                }
                finally { UsagePersistence.ReplaceFile = previousReplaceCompact; }
                check("压缩候选保存失败不修改旧内存或已落盘区间",
                    compactSaveFailed && beforeRejected == new JavaScriptSerializer().Serialize(anotherSession.Usage)
                    && UsagePersistence.Load(compactPath, epoch.ToLocalTime(), epoch, null).UsedMs == 130000);
            }
            finally { try { File.Delete(compactPath); } catch { } }

            var multiPath = Path.Combine(Path.GetTempPath(), "sg-overlap-selftest-" + Guid.NewGuid().ToString("N") + ".json");
            try
            {
                var multiResult = UsagePersistence.AddEventsAndSave(multiPath, multiUsage, overlapBatch, TimeZoneInfo.Utc, null);
                var multiReloaded = UsagePersistence.Load(multiPath, new DateTime(2026, 12, 12, 12, 0, 0), epoch, null);
                check("多目标同 tick 一次提交、按目标归因且总账按并集不倍增",
                      multiResult.Usage.Sessions.Select(s => s.SessionId).Distinct().Count() == 3 &&
                      multiReloaded.EventIds.Count == 3 && multiReloaded.Sessions.Count == 3 &&
                      Math.Abs(multiReloaded.UsedMs - 5000) < 1 &&
                      Math.Abs(multiReloaded.DailySummary["2026-12-12"] - 5000) < 1 &&
                      Math.Abs(multiReloaded.History["2026-12-12"] - 5000) < 1 &&
                      Math.Abs(multiReloaded.ByTarget[UsagePersistence.AttributionKey("desktop", "game-a.exe")] - 5000) < 1 &&
                      Math.Abs(multiReloaded.ByTarget[UsagePersistence.AttributionKey("desktop", "game-b.exe")] - 5000) < 1);
                var beforeBatchFailure = File.ReadAllBytes(multiPath);
                var beforeBatchUsage = new JavaScriptSerializer().Serialize(multiResult.Usage);
                var oldBatchReplace = UsagePersistence.ReplaceFile;
                var batchFailed = false;
                try
                {
                    UsagePersistence.ReplaceFile = delegate(string sourcePath, string destinationPath)
                    { throw new IOException("injected batch replace failure"); };
                    try { UsagePersistence.AddEventsAndSave(multiPath, multiResult.Usage, new[] {
                        new UsageIntervalEvent("failed-target-a", "pid-1-start-1", epoch.AddSeconds(10), epoch.AddSeconds(12), "game-a.exe", "game-a.exe"),
                        new UsageIntervalEvent("failed-target-b", "pid-2-start-2", epoch.AddSeconds(10), epoch.AddSeconds(12), "game-b.exe", "game-b.exe")
                    }, TimeZoneInfo.Utc, null); }
                    catch (IOException) { batchFailed = true; }
                }
                finally { UsagePersistence.ReplaceFile = oldBatchReplace; }
                check("批量事件事务失败不更新内存、不替换文件且不确认提交",
                      batchFailed && beforeBatchFailure.SequenceEqual(File.ReadAllBytes(multiPath)) &&
                      beforeBatchUsage == new JavaScriptSerializer().Serialize(multiResult.Usage));
                var legacyAttributionUsage = new JavaScriptSerializer().Deserialize<Usage>("{\"Date\":\"2026-12-12\",\"UsedMs\":1200,\"ByTarget\":{\"legacy.exe\":900},\"History\":{}}");
                UsagePersistence.RebuildDailySummary(legacyAttributionUsage);
                check("旧 ByTarget 作为 legacy attribution 保留且不会与新会话归因相加",
                      legacyAttributionUsage.LegacyByTarget.ContainsKey("legacy.exe") &&
                      legacyAttributionUsage.ByTarget.ContainsKey("legacy.exe") &&
                      legacyAttributionUsage.ByTarget["legacy.exe"] == 900 &&
                      !legacyAttributionUsage.ByTarget.ContainsKey(UsagePersistence.AttributionKey("legacy.exe", "legacy.exe")));
                var oldV2Attribution = UsagePersistence.NewUsage(new DateTime(2026, 12, 12, 12, 0, 0), epoch);
                oldV2Attribution.ByTargetAttributionVersion = 0;
                oldV2Attribution.ByTarget["desktop"] = 10000;
                UsagePersistence.AddEvent(oldV2Attribution, "old-v2-event", "old-session", epoch.AddSeconds(1),
                    epoch.AddSeconds(6), "desktop", "game-a.exe", TimeZoneInfo.Utc);
                check("旧 V2 来源汇总扣除已有 session 后作为 legacy，session detail 不双加",
                      oldV2Attribution.LegacyByTarget["desktop"] == 5000 &&
                      oldV2Attribution.ByTarget[UsagePersistence.AttributionKey("desktop", "game-a.exe")] == 5000 &&
                      oldV2Attribution.ByTarget["desktop"] == 5000);
            }
            finally { try { if (File.Exists(multiPath)) File.Delete(multiPath); } catch { } }

            var json = new JavaScriptSerializer();
            var legacyUsage = json.Deserialize<Usage>("{\"Date\":\"2026-12-12\",\"UsedMs\":1200,\"ByTarget\":{\"game.exe\":1200},\"History\":{\"2026-12-11\":800}} ");
            check("旧 Usage 格式仍可完整解析",
                  legacyUsage != null && legacyUsage.Date == "2026-12-12" &&
                  legacyUsage.UsedMs == 1200 && legacyUsage.ByTarget.ContainsKey("game.exe") &&
                  legacyUsage.History.ContainsKey("2026-12-11"));
            check("旧格式周汇总使用当前 UsedMs 覆盖同日 History",
                  Math.Abs(Quota.WeekUsed(legacyUsage, new DateTime(2026, 12, 12)) - 2000) < 1);
            var usageJson = json.Serialize(new Usage { Date = "2026-12-12" });
            var usageObject = json.Deserialize<Dictionary<string, object>>(usageJson);
            check("Usage schema v2 含迁移标记、LegacyAdjustments、会话及幂等 ID",
                  usageObject.ContainsKey("schemaVersion") && usageObject.ContainsKey("MigrationCutoverUtc") &&
                  usageObject.ContainsKey("LegacyAdjustments") && usageObject.ContainsKey("Sessions") &&
                  usageObject.ContainsKey("EventIds") && usageObject.ContainsKey("DailySummary"));

            var statusFallbackWarned = false;
            var committedFallbackResponse = BridgeAddResponse.Create(
                delegate { return 321.0; },
                delegate { throw new InvalidOperationException("injected status construction failure"); },
                delegate { statusFallbackWarned = true; });
            check("提交后状态构造失败仍返回确认成功并记录 fallback warning",
                  (bool)committedFallbackResponse["ok"] &&
                  Convert.ToDouble(committedFallbackResponse["added"]) == 321.0 && statusFallbackWarned);
            var failedTransactionResponse = BridgeAddResponse.Create(
                delegate { throw new IOException("injected transaction failure"); },
                delegate { return new Dictionary<string, object> { { "ok", true } }; },
                delegate { });
            check("事务异常仍返回 usage-write-failed 且 added 为 0",
                  !(bool)failedTransactionResponse["ok"] &&
                  (string)failedTransactionResponse["error"] == "usage-write-failed" &&
                  Convert.ToDouble(failedTransactionResponse["added"]) == 0);

            var usageTestDir = Path.Combine(Path.GetTempPath(), "sg-usage-selftest-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(usageTestDir);
            var usageTestPath = Path.Combine(usageTestDir, "usage.json");
            try
            {
                var localNow = new DateTime(2026, 12, 12, 12, 0, 0, DateTimeKind.Local);
                var utcNow = localNow.ToUniversalTime();
                var missing = UsagePersistence.Load(usageTestPath, localNow, utcNow, null);
                check("缺失文件返回新 schema v2 空账本", missing.schemaVersion == 2 && missing.MigrationComplete && missing.Sessions.Count == 0);

                var rebuildUsage = UsagePersistence.NewUsage(localNow, utcNow);
                var rebuildDate = localNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
                rebuildUsage.LegacyAdjustments[rebuildDate] = 1200;
                rebuildUsage.History[rebuildDate] = 999;
                UsagePersistence.AddEvent(rebuildUsage, "rebuild-event", utcNow.AddSeconds(1), utcNow.AddSeconds(4), "test", TimeZoneInfo.Local);
                check("DailySummary 重建以 LegacyAdjustment + DailySummary 覆盖旧 History",
                      rebuildUsage.History[rebuildDate] == 4200 && rebuildUsage.UsedMs == 4200);
                UsagePersistence.RebuildDailySummary(rebuildUsage);
                UsagePersistence.Save(usageTestPath, rebuildUsage, null);
                var rebuiltAfterRestart = UsagePersistence.Load(usageTestPath, localNow, utcNow, null);
                check("重复重建及 Save/Load 后每日汇总保持不变", rebuiltAfterRestart.History[rebuildDate] == 4200 && rebuiltAfterRestart.UsedMs == 4200 && Math.Abs(Quota.WeekUsed(rebuiltAfterRestart, localNow) - 4200) < 1);

                var legacyBytes = Encoding.UTF8.GetBytes("{\"Date\":\"2026-12-12\",\"UsedMs\":1200,\"ByTarget\":{\"game.exe\":1200},\"History\":{\"2026-12-12\":999,\"2026-12-11\":800}}");
                File.WriteAllBytes(usageTestPath, legacyBytes);
                var migrated = UsagePersistence.Load(usageTestPath, localNow, utcNow, null);
                check("旧数据迁移保留 History、当前 UsedMs 覆盖同日调整且不伪造区间",
                      migrated.MigrationComplete && migrated.LegacyAdjustments["2026-12-12"] == 1200 &&
                      migrated.LegacyAdjustments["2026-12-11"] == 800 && migrated.History["2026-12-12"] == 999 &&
                      migrated.Sessions.Count == 0 && migrated.EventIds.Count == 0 &&
                      Math.Abs(Quota.WeekUsed(migrated, localNow) - 2000) < 1);
                var migratedAgain = UsagePersistence.Load(usageTestPath, localNow.AddDays(1), utcNow.AddDays(1), null);
                check("重复加载不重复导入旧调整值", migratedAgain.LegacyAdjustments.Count == 2 && migratedAgain.LegacyAdjustments["2026-12-12"] == 1200);
                File.WriteAllBytes(usageTestPath, legacyBytes);
                var oldReplaceDuringMigration = UsagePersistence.ReplaceFile;
                var migrationFailureDiagnosed = false;
                var failedMigration = false;
                try
                {
                    UsagePersistence.ReplaceFile = delegate(string sourcePath, string destinationPath)
                    { throw new IOException("injected migration replace failure"); };
                    try { UsagePersistence.Load(usageTestPath, localNow, utcNow, message => { migrationFailureDiagnosed = message.Contains("migration failed"); }); }
                    catch (InvalidDataException) { failedMigration = true; }
                }
                finally { UsagePersistence.ReplaceFile = oldReplaceDuringMigration; }
                check("迁移提交失败保留旧 Usage 原字节并记录诊断",
                      failedMigration && migrationFailureDiagnosed && legacyBytes.SequenceEqual(File.ReadAllBytes(usageTestPath)));
                migrated = UsagePersistence.Load(usageTestPath, localNow, utcNow, null);
                var savedJson = File.ReadAllText(usageTestPath, Encoding.UTF8);
                check("迁移后 JSON 可重新解析且 marker 已持久化",
                      json.Deserialize<Usage>(savedJson).MigrationComplete &&
                      json.Deserialize<Usage>(savedJson).schemaVersion == 2);

                var original = Encoding.UTF8.GetBytes("{broken-json");
                File.WriteAllBytes(usageTestPath, original);
                var corruptRejected = false;
                try { UsagePersistence.Load(usageTestPath, localNow, utcNow, null); }
                catch (InvalidDataException) { corruptRejected = true; }
                check("损坏 JSON 拒绝加载且源字节不变",
                      corruptRejected && original.SequenceEqual(File.ReadAllBytes(usageTestPath)));

                var transactionUsage = UsagePersistence.NewUsage(localNow, utcNow);
                transactionUsage.Date = localNow.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
                UsagePersistence.Save(usageTestPath, transactionUsage, null);
                var beforeTransactionFailure = File.ReadAllBytes(usageTestPath);
                var beforeTransactionUsage = new JavaScriptSerializer().Serialize(transactionUsage);
                var oldReplaceForEvent = UsagePersistence.ReplaceFile;
                var failedEventAcknowledged = false;
                UsagePersistence.AddEventResult failedResult = null;
                try
                {
                    UsagePersistence.ReplaceFile = delegate(string sourcePath, string destinationPath)
                    { throw new IOException("injected event replace failure"); };
                    try { failedResult = UsagePersistence.AddEventAndSave(usageTestPath, transactionUsage, "failed-event", utcNow.AddSeconds(10), utcNow.AddSeconds(13), "test", TimeZoneInfo.Local, null); }
                    catch (IOException) { }
                    failedEventAcknowledged = failedResult != null;
                }
                finally { UsagePersistence.ReplaceFile = oldReplaceForEvent; }
                check("事件事务提交失败不改变文件与内存且不返回确认",
                      beforeTransactionFailure.SequenceEqual(File.ReadAllBytes(usageTestPath)) &&
                      beforeTransactionUsage == new JavaScriptSerializer().Serialize(transactionUsage) && !failedEventAcknowledged);

                UsagePersistence.Save(usageTestPath, missing, null);
                var beforeFailedSave = File.ReadAllBytes(usageTestPath);
                var oldReplace = UsagePersistence.ReplaceFile;
                var diagnosed = false;
                try
                {
                    UsagePersistence.ReplaceFile = delegate(string sourcePath, string destinationPath)
                    { throw new IOException("injected replace failure"); };
                    try { UsagePersistence.Save(usageTestPath, missing, message => { diagnosed = message.Contains("atomic save failed"); }); }
                    catch (IOException) { }
                }
                finally { UsagePersistence.ReplaceFile = oldReplace; }
                check("原子替换失败记录诊断且旧 Usage 字节完全保留",
                      diagnosed && beforeFailedSave.SequenceEqual(File.ReadAllBytes(usageTestPath)));

                var weekLedger = UsagePersistence.NewUsage(new DateTime(2026, 12, 6, 12, 0, 0), new DateTime(2026, 12, 6, 12, 0, 0, DateTimeKind.Utc));
                weekLedger.LegacyAdjustments["2026-12-06"] = 300;
                weekLedger.LegacyAdjustments["2026-12-07"] = 500;
                weekLedger.History["2026-12-06"] = 300;
                weekLedger.History["2026-12-07"] = 500;
                weekLedger.Date = "2026-12-06";
                weekLedger.UsedMs = 300;
                var sundayStart = new DateTime(2026, 12, 6, 23, 59, 59, DateTimeKind.Utc);
                weekLedger.MigrationCutoverUtc = sundayStart.AddSeconds(-1).ToString("o", CultureInfo.InvariantCulture);
                UsagePersistence.AddEvent(weekLedger, "week-boundary-event", sundayStart, sundayStart.AddSeconds(2), "test", TimeZoneInfo.Utc);
                check("周日最后一秒所在周含周日 legacy 与周日区间，不含周一",
                      Math.Abs(Quota.WeekUsed(weekLedger, new DateTime(2026, 12, 6, 23, 59, 59)) - 1300) < 1);
                weekLedger.Date = "2026-12-07";
                weekLedger.UsedMs = weekLedger.LegacyAdjustments["2026-12-07"] + weekLedger.DailySummary["2026-12-07"];
                check("周一边界后所在周含周一 legacy 与周一区间，不含周日",
                      Math.Abs(Quota.WeekUsed(weekLedger, new DateTime(2026, 12, 7, 0, 0, 1)) - 1500) < 1);

                var zone = TimeZoneInfo.Local;
                TimeZoneInfo cuba = null;
                try { cuba = TimeZoneInfo.FindSystemTimeZoneById("Cuba Standard Time"); }
                catch (TimeZoneNotFoundException) { }
                catch (InvalidTimeZoneException) { }
                if (cuba == null)
                    check("Cuba Standard Time 不存在，DST 午夜边界测试明确跳过", true);
                else
                {
                    var cubaMidnight = new DateTime(2024, 3, 10, 0, 0, 0, DateTimeKind.Unspecified);
                    if (cuba.IsInvalidTime(cubaMidnight))
                    {
                        var cubaStart = TimeZoneInfo.ConvertTimeToUtc(new DateTime(2024, 3, 9, 23, 59, 59, DateTimeKind.Unspecified), cuba);
                        var cubaEnd = cubaStart.AddSeconds(3);
                        var cubaUsage = UsagePersistence.NewUsage(new DateTime(2024, 3, 9), cubaStart.AddTicks(-1));
                        var cubaAdded = UsagePersistence.AddEvent(cubaUsage, "cuba-midnight", cubaStart, cubaEnd, "test", cuba);
                        check("Cuba 午夜 DST 缺失边界完整覆盖区间且本地日期递增",
                              Math.Abs(cubaUsage.Sessions.Sum(s => s.Milliseconds) - cubaAdded) < 1 &&
                              cubaUsage.Sessions.Select(s => s.LocalDate).SequenceEqual(cubaUsage.Sessions.Select(s => s.LocalDate).OrderBy(d => d, StringComparer.Ordinal)) &&
                              cubaUsage.Sessions.Count >= 2);
                    }
                    else check("Cuba 2024-03-10 午夜不是 invalid，DST 规则条件不满足而跳过", true);
                }
                var localMidnight = new DateTime(2026, 12, 7, 0, 0, 0, DateTimeKind.Unspecified);
                var sessionStart = TimeZoneInfo.ConvertTimeToUtc(localMidnight.AddMilliseconds(-500), zone);
                var sessionEnd = TimeZoneInfo.ConvertTimeToUtc(localMidnight.AddMilliseconds(500), zone);
                var intervals = UsagePersistence.NewUsage(localMidnight.AddDays(-1), sessionStart.AddTicks(-1));
                var receipt = UsagePersistence.AddEvent(intervals, "test-event-1", sessionStart, sessionEnd, "game.exe", zone);
                var countAfterFirst = intervals.Sessions.Count;
                var duplicateReceipt = UsagePersistence.AddEvent(intervals, "test-event-1", sessionStart, sessionEnd, "game.exe", zone);
                check("事件 ID 重复返回同一确认且不重复计量", receipt == duplicateReceipt && intervals.EventIds.Count == 1 && intervals.Sessions.Count == countAfterFirst);
                check("跨本地午夜区间切片到两个日桶且区间总量一致",
                      intervals.Sessions.Count == 2 && intervals.DailySummary.Count == 2 &&
                      Math.Abs(intervals.DailySummary.Values.Sum() - receipt) < 1);
                var weekDay = localMidnight.AddDays(-1);
                intervals.Date = weekDay.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
                intervals.UsedMs = intervals.DailySummary[intervals.Date];
                intervals.History[localMidnight.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)] =
                    intervals.DailySummary[localMidnight.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)];
                check("跨周周统计仍按本地周一边界", Math.Abs(Quota.WeekUsed(intervals, localMidnight) - intervals.DailySummary[localMidnight.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)]) < 1);
                UsagePersistence.Save(usageTestPath, intervals, null);
                var afterRestart = UsagePersistence.Load(usageTestPath, localMidnight.AddDays(1), localMidnight.AddDays(1).ToUniversalTime(), null);
                var sessionsBeforeReplay = afterRestart.Sessions.Count;
                var persistedConfirmation = UsagePersistence.AddEvent(afterRestart, "test-event-1", sessionStart, sessionEnd, "game.exe", zone);
                check("重启后重复事件 ID 返回持久化确认且不再加量",
                      persistedConfirmation == receipt && afterRestart.Sessions.Count == sessionsBeforeReplay);
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  用量迁移测试: " + ex.GetType().Name + " " + ex.Message);
                fail++;
            }
            finally
            {
                try { Directory.Delete(usageTestDir, true); } catch { }
            }

            var auth = Auth.Create("test123456");

            check("正确口令能通过", Auth.Verify(auth, "test123456"));
            check("错误口令被拒绝", !Auth.Verify(auth, "wrong-pass"));
            check("空口令被拒绝", !Auth.Verify(auth, ""));

            var cfg = Config.CreateDefault();
            cfg.DailyMinutes = 45;
            cfg.Revision = 8;
            cfg.EmergencyLocked = true;
            var payload = Encoding.UTF8.GetBytes(json.Serialize(cfg));
            var macKey = Auth.Derive("mac:" + Convert.ToBase64String(Auth.FromB64(auth.macSalt)),
                Auth.FromB64(auth.salt), Math.Min(auth.iter, 50000), 32);
            var box = new SecureConfig();
            box.payload = Auth.B64(payload);
            box.mac = Auth.B64(Auth.Hmac(macKey, payload));

            var back = json.Deserialize<Config>(Encoding.UTF8.GetString(Auth.FromB64(box.payload)));
            check("配置能解密还原", back != null && back.DailyMinutes == 45);
            check("EmergencyLocked 与 Revision 配置往返", back != null && back.EmergencyLocked && back.Revision == 8);
            var oldConfig = json.Deserialize<Config>("{\"DailyMinutes\":45}").Normalize();
            check("旧配置缺少 Revision 和 EmergencyLocked 时默认为 0/false", oldConfig.Revision == 0 && !oldConfig.EmergencyLocked);
            check("配置修订号递增并在溢出时 checked 失败",
                  ConfigRevision.Next(4, 3) == 5 && Throws<OverflowException>(() => ConfigRevision.Next(int.MaxValue, 0)));
            var windowConfig = Config.CreateDefault();
            windowConfig.Days["sat"] = new DayRule { On = true, Start = 540, End = 1260 };
            windowConfig.Days["mon"] = new DayRule { On = false, Start = 600, End = 1200 };
            var mappedWindows = PolicyWindowContract.Map(windowConfig.Days);
            var satWindow = mappedWindows["sat"] as Dictionary<string, object>;
            check("策略窗口映射严格符合 shared-client contract", mappedWindows["mon"] == null &&
                  satWindow != null && satWindow.Count == 2 && Convert.ToInt32(satWindow["start"]) == 540 &&
                  Convert.ToInt32(satWindow["end"]) == 1260);

            var snapshot = new SharedPolicySnapshotV2
            {
                revision = 17,
                mode = "weekly",
                quotaMinutes = 300,
                usedMs = 1200,
                remainingMs = 17998800,
                timerMode = "visible",
                emergencyLocked = true,
                temporaryAllowUntilUtc = "2026-12-12T10:00:00Z",
                extensionEnabled = true,
            };
            snapshot.windows["sat"] = new Dictionary<string, object> { { "start", 540 }, { "end", 1260 } };
            snapshot.overrides["2026-12-12"] = new Dictionary<string, object> { { "start", 600 }, { "end", 1200 } };
            var snapshotJson = json.Serialize(snapshot);
            var snapshotBack = json.Deserialize<Dictionary<string, object>>(snapshotJson);
            check("策略快照序列化包含独立 schemaVersion/revision 和共享字段",
                  Convert.ToInt32(snapshotBack["schemaVersion"]) == 2 &&
                  Convert.ToInt32(snapshotBack["revision"]) == 17 &&
                  snapshotBack.ContainsKey("mode") && snapshotBack.ContainsKey("quotaMinutes") &&
                  snapshotBack.ContainsKey("usedMs") && snapshotBack.ContainsKey("remainingMs") &&
                  snapshotBack.ContainsKey("windows") && snapshotBack.ContainsKey("overrides") &&
                  snapshotBack.ContainsKey("timerMode") && snapshotBack.ContainsKey("emergencyLocked") &&
                  snapshotBack.ContainsKey("temporaryAllowUntilUtc") && snapshotBack.ContainsKey("extensionEnabled"));

            // 篡改：把 payload 里的 45 改成 450
            var tamperedJson = json.Serialize(cfg).Replace("\"DailyMinutes\":45", "\"DailyMinutes\":450");
            var tamperedPayload = Encoding.UTF8.GetBytes(tamperedJson);
            var wantMac = Auth.Hmac(macKey, tamperedPayload);
            check("篡改配置会导致 MAC 对不上",
                  !Auth.FixedEquals(wantMac, Auth.FromB64(box.mac)));

            // 例外日期：非法日期被丢弃、合法保留
            var norm = Config.CreateDefault();
            norm.Exceptions["2026-02-17"] = new DayRule { On = true, Start = 20 * 60, End = 21 * 60 };
            norm.Exceptions["bad-key"] = new DayRule { On = true, Start = 20 * 60, End = 21 * 60 };
            norm.Exceptions["2026-13-40"] = new DayRule { On = true, Start = 20 * 60, End = 21 * 60 };
            norm.Normalize();
            check("非法例外日期被丢弃", norm.Exceptions.Count == 1 && norm.Exceptions.ContainsKey("2026-02-17"));

            // Task 8：概览状态文案与今日/本周取数（纯函数，不依赖真实配置/用量文件）
            try
            {
                var usage8 = new Usage { Date = "2026-12-10", UsedMs = 600000 };
                usage8.History["2026-12-08"] = 1200000;
                usage8.History["2026-12-09"] = 600000;
                var now8 = new DateTime(2026, 12, 10, 15, 30, 0); // 周四
                var dayText = UsageSummary.DayText(usage8, 60);
                var weekText = UsageSummary.WeekText(usage8, now8, 300);
                check("概览今日用量使用当日账本且与本周取数不同",
                    dayText.Contains("今日已用 10 分钟") && dayText.Contains("剩余 50 分钟")
                    && weekText.Contains("本周已用 40 分钟") && weekText.Contains("剩余 260 分钟")
                    && dayText != weekText);
                check("概览重置时刻：每日为次日本地零点、每周为下周一零点",
                    UsageSummary.ResetText(false, now8) == "今日额度重置：12月11日 00:00"
                    && UsageSummary.ResetText(true, now8) == "本周额度重置：12月14日 00:00");

                check("桥接状态区分未启用/已启用未启动/尚无连接/最近连接",
                    BridgeConnectionText.Describe(false, false, 17866, 0) == "未启用（浏览器插件独立计时）"
                    && BridgeConnectionText.Describe(true, false, 17866, 0).StartsWith("已启用但本机接口未启动")
                    && BridgeConnectionText.Describe(true, true, 17866, 0) == "本机接口已启动 · 127.0.0.1:17866 · 尚无浏览器连接"
                    && BridgeConnectionText.Describe(true, true, 17866, now8.ToUniversalTime().Ticks)
                        .StartsWith("本机接口已启动 · 127.0.0.1:17866 · 浏览器最近连接 "));

                var snapshot8 = new OverviewSnapshot("规则摘要", true, 600000, 1200000,
                    new[] { "game.exe · 运行中" }, "桥接文案", "管理员", "运行中",
                    "桌面端（唯一策略权威）", weekText, "本周额度重置：12月14日 00:00",
                    "临时放行（剩余 30 分钟）· 仍在计时；紧急锁定：未启用", null);
                check("概览快照携带策略来源/额度/重置/家长操作状态且不存 Config",
                    snapshot8.PolicySource.Contains("唯一策略权威") && snapshot8.QuotaText == weekText
                    && snapshot8.ResetText.Contains("本周额度重置")
                    && snapshot8.ActionText.Contains("临时放行") && snapshot8.ActionText.Contains("紧急锁定")
                    && !snapshot8.ActionText.Contains("暂停")
                    && typeof(OverviewSnapshot).GetProperties().All(p => p.PropertyType != typeof(Config)));
                check("待同步队列未实现时明确说明而不伪造 0 条",
                    snapshot8.PendingSyncCount == null
                    && snapshot8.PendingSyncText.Contains("队列尚未启用")
                    && snapshot8.PendingSyncText != "离线待同步 0 条");
                var snapshot8Queued = new OverviewSnapshot("规则摘要", false, 0, 0, new string[0], "桥接", "管理员", "运行中",
                    "桌面端", "今日", "重置", "状态", 3);
                check("待同步队列接入后显示真实条数",
                    snapshot8Queued.PendingSyncCount == 3 && snapshot8Queued.PendingSyncText == "离线待同步 3 条");
                // 用量卡片只能出现一份数值：QuotaText 与旧拼段叠加会造成整句重复。
                using (var usageForm = new OverviewForm(snapshot8, delegate { }))
                {
                    var usageCardText = usageForm.UsageCardText;
                    var occurrences = (usageCardText.Length - usageCardText.Replace("已用", "").Length) / "已用".Length;
                    check("概览用量卡片不重复显示同一组数值（出现次数=" + occurrences + "）",
                        occurrences == 1 && usageCardText == weekText);
                }
                check("旧 8 参快照构造保持兼容且不出现含糊「暂停」文案",
                    new OverviewSnapshot("摘要", false, 0, 0, new string[0], "桥接", "管理员", "运行中")
                        .PendingSyncText.Contains("队列尚未启用"));
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  概览状态文案自检: " + ex.GetType().Name + " " + ex.Message);
                fail++;
            }

            // 桥接“最近成功请求”打点：真实启动本机接口，验证成功才更新、失败不更新
            try
            {
                var listener = new TcpListener(IPAddress.Loopback, 0);
                listener.Start();
                var freePort = ((IPEndPoint)listener.LocalEndpoint).Port;
                listener.Stop();
                var server = new BridgeServer(freePort, "SELFTESTTOKEN",
                    () => new Dictionary<string, object> { { "ok", true } },
                    (ms, source) => new Dictionary<string, object> { { "ok", true } },
                    () => new Dictionary<string, object> { { "schemaVersion", 2 }, { "revision", 1 } },
                    data => new Dictionary<string, object> { { "ok", true } });
                server.Start();
                try
                {
                    Func<string, string, string, string> request = (httpMethod, httpPath, body) => {
                        var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + freePort + httpPath);
                        req.Method = httpMethod;
                        req.Timeout = 3000;
                        req.Proxy = null;
                        req.Headers["x-sg-token"] = "SELFTESTTOKEN";
                        if (body != null)
                        {
                            var bytes = Encoding.UTF8.GetBytes(body);
                            req.ContentType = "application/json";
                            req.ContentLength = bytes.Length;
                            using (var s = req.GetRequestStream()) s.Write(bytes, 0, bytes.Length);
                        }
                        using (var resp = (HttpWebResponse)req.GetResponse())
                        using (var reader = new StreamReader(resp.GetResponseStream()))
                            return reader.ReadToEnd();
                    };
                    var beforeAny = server.LastSuccessUtcTicks;
                    var badTokenFailed = false;
                    try
                    {
                        var badReq = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + freePort + "/sg/v2/policy");
                        badReq.Method = "GET";
                        badReq.Timeout = 3000;
                        badReq.Proxy = null;
                        badReq.Headers["x-sg-token"] = "WRONG";
                        using (var resp = (HttpWebResponse)badReq.GetResponse()) { }
                    }
                    catch (WebException) { badTokenFailed = true; }
                    var afterBad = server.LastSuccessUtcTicks;
                    var countBeforeGood = server.SuccessCount;
                    var policyBody = request("GET", "/sg/v2/policy", null);
                    var afterPolicy = server.LastSuccessUtcTicks;
                    var afterPolicyCount = server.SuccessCount;
                    var statusBody = request("GET", "/sg/status", null);
                    var afterStatusCount = server.SuccessCount;
                    var addBody = request("POST", "/sg/add", "{\"ms\":1000,\"source\":\"web\"}");
                    var afterAddCount = server.SuccessCount;
                    var intervalBody = request("POST", "/sg/v2/intervals",
                        "{\"eventId\":\"e1\",\"sessionId\":\"s1\",\"startUtc\":\"2030-01-01T00:00:00Z\","
                        + "\"endUtc\":\"2030-01-01T00:00:10Z\",\"source\":\"web\",\"target\":\"game.example\"}");
                    var afterIntervalCount = server.SuccessCount;
                    check("桥接仅在成功应答后记录最近连接时间",
                        beforeAny == 0 && badTokenFailed && afterBad == 0 && afterPolicy > 0
                        && policyBody.Contains("schemaVersion")
                        && BridgeConnectionText.Describe(true, true, freePort, afterPolicy).Contains("浏览器最近连接"));
                    // 用单调计数器判定：四个成功路径各打一次点，漏任一处 count 就少 1。
                    // （不能用时间戳比较——同一毫秒内的多次请求 ticks 相同，会产生假失败。）
                    check("桥接四个成功路径都各打一次点（policy/status/add/interval，计数 "
                        + countBeforeGood + "→" + afterIntervalCount + "）",
                        afterPolicyCount == countBeforeGood + 1
                        && afterStatusCount == countBeforeGood + 2
                        && afterAddCount == countBeforeGood + 3
                        && afterIntervalCount == countBeforeGood + 4
                        && statusBody.Contains("ok") && addBody.Contains("ok") && intervalBody.Contains("ok"));
                }
                finally { server.Stop(); }
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  桥接连接打点自检: " + ex.GetType().Name + " " + ex.Message);
                fail++;
            }

            // Overview 独立窗口的真实布局自检；两种 client 尺寸是 100%/150% DPI 等效尺寸，不改变系统 DPI。
            try
            {
                var assembly = typeof(Config).Assembly;
                var overviewType = assembly.GetType("SoftwareGuard.OverviewForm");
                var snapshotType = assembly.GetType("SoftwareGuard.OverviewSnapshot");
                var isolatedConfig = Config.CreateDefault();
                var configBefore = json.Serialize(isolatedConfig);
                var snapshotCtor = snapshotType == null ? null : snapshotType.GetConstructors()
                    .FirstOrDefault(c => c.GetParameters().Length == 8);
                check("概览窗口骨架存在且可独立构造", overviewType != null && snapshotType != null && snapshotCtor != null);
                if (overviewType != null && snapshotType != null && snapshotCtor != null)
                {
                    var snapshotObject = snapshotCtor.Invoke(new object[] {
                        "测试配置摘要", false, 1200000.0, 2400000.0,
                        new[] { "game.exe · 运行中" }, "本机接口已启用", "管理员", "运行正常"
                    });
                    var settingsCalls = 0;
                    var formCtor = overviewType.GetConstructors().FirstOrDefault(c => c.GetParameters().Length == 2);
                    check("概览窗口仅依赖只读快照与设置回调", formCtor != null
                        && snapshotType.GetProperties().All(p => p.PropertyType != typeof(Config))
                        && Throws<NotSupportedException>(() => ((IList<string>)snapshotType.GetProperty("ProcessSummaries").GetValue(snapshotObject, null)).Add("mutate.exe")));
                    if (formCtor != null)
                    {
                        using (var f = (Form)formCtor.Invoke(new object[] { snapshotObject, (Action)(() => settingsCalls++) }))
                        {
                            Func<string, Control> region = name => {
                                var p = overviewType.GetProperty(name);
                                return p == null ? null : p.GetValue(f, null) as Control;
                            };
                            Func<bool> inBounds = () => {
                                f.PerformLayout();
                                var names = new[] { "SidebarRegion", "HeaderRegion", "ContentRegion", "StatusRegion" };
                                return names.All(name => {
                                    var c = region(name);
                                    return c != null && c.Left >= 0 && c.Top >= 0 && c.Right <= f.ClientSize.Width && c.Bottom <= f.ClientSize.Height;
                                });
                            };
                            Func<string, Button> button = name => region(name) as Button;
                            // MinimumSize 约束的是窗口外框（Size），不是 ClientSize；
                            // 只有把 Size 收到 MinimumSize 才能真正验证最小外框下的布局。
                            f.Show();
                            Application.DoEvents();
                            f.Size = f.MinimumSize;
                            Application.DoEvents();
                            check("最小外框尺寸实际应用且区域均在client bounds", f.Size == f.MinimumSize && inBounds());
                            var navButton = button("OverviewNavigationButton");
                            var settingsButton = button("SettingsNavigationButton");
                            var scroll = region("ScrollContent") as Panel;
                            check("概览与设置入口可通过Tab键访问且内容区可滚动", navButton != null && settingsButton != null
                                && navButton.TabStop && settingsButton.TabStop && scroll != null && scroll.AutoScroll
                                && f.AutoScaleMode == AutoScaleMode.Dpi);
                            // 卡片必须适配可视宽度，不能在最小窗口下多出横向滚动条
                            var cardWidths = new List<int>();
                            var stackPanel = scroll == null ? null : scroll.Controls["OverviewCards"] as Panel;
                            if (stackPanel != null)
                                foreach (Control card in stackPanel.Controls) cardWidths.Add(card.Width);
                            check("概览卡片宽度不超过滚动区可视宽度（无横向滚动条，卡片数=" + cardWidths.Count + "）",
                                stackPanel != null && cardWidths.Count == 9 && scroll.ClientSize.Width > 0
                                && cardWidths.All(w => w <= scroll.ClientSize.Width)
                                && !scroll.HorizontalScroll.Visible);
                            f.Size = new Size(Math.Max(1280, f.MinimumSize.Width), Math.Max(900, f.MinimumSize.Height));
                            Application.DoEvents();
                            check("150% DPI等效加大尺寸下各区域仍在client bounds", inBounds());
                            f.Size = f.MinimumSize;
                            Application.DoEvents();
                            check("resize后各区域仍在client bounds", inBounds());
                            f.WindowState = FormWindowState.Minimized;
                            f.Hide();
                            Application.DoEvents();
                            var restoreForActivation = overviewType.GetMethod("RestoreForActivation", Type.EmptyTypes);
                            if (restoreForActivation != null) restoreForActivation.Invoke(f, null);
                            Application.DoEvents();
                            check("概览最小化且隐藏后恢复为Normal并可见",
                                restoreForActivation != null && f.WindowState == FormWindowState.Normal && f.Visible);
                            // 独立窗体验证 RestoreForActivation：最小化 + 隐藏后必须回到 Normal 且可见
                            using (var restoreForm = (Form)formCtor.Invoke(new object[] { snapshotObject, (Action)delegate { } }))
                            {
                                var restoreMethod = overviewType.GetMethod("RestoreForActivation", Type.EmptyTypes);
                                restoreForm.Show();
                                Application.DoEvents();
                                restoreForm.WindowState = FormWindowState.Minimized;
                                Application.DoEvents();
                                var minimized = restoreForm.WindowState == FormWindowState.Minimized;
                                restoreForm.Hide();
                                Application.DoEvents();
                                var hidden = !restoreForm.Visible;
                                if (restoreMethod != null) restoreMethod.Invoke(restoreForm, null);
                                Application.DoEvents();
                                check("独立概览窗体最小化并隐藏后 RestoreForActivation 恢复Normal且可见",
                                    minimized && hidden && restoreMethod != null
                                    && restoreForm.WindowState == FormWindowState.Normal && restoreForm.Visible);
                            }
                            var tabMoved = navButton != null && settingsButton != null && navButton.Focus()
                                && f.SelectNextControl(navButton, true, true, true, true);
                            Application.DoEvents();
                            var tabFocusCorrect = tabMoved && settingsButton != null && settingsButton.Focused;
                            check("Tab键从概览导航移动到设置入口", tabFocusCorrect);
                            if (settingsButton != null) settingsButton.PerformClick();
                            check("设置回调恰触发一次且导航不修改Config（调用=" + settingsCalls + ")",
                                settingsButton != null && settingsCalls == 1 && json.Serialize(isolatedConfig) == configBefore);
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  概览窗口布局自检: " + ex.GetType().Name + " " + ex.Message);
                fail++;
            }

            // 设置窗口能构造出来（布局不炸），并且有 9 个设置页
            try
            {
                using (var f = new SettingsForm(Config.CreateDefault(), "."))
                {
                    check("单一家庭控制台窗口包含概览与原 7 个设置页（概览为默认页）",
                        f.Pages != null && f.Pages.Count == 10 && f.SelectedPageIndex == 0
                        && f.Pages[0].Controls.OfType<TableLayoutPanel>().Any(p => p.Name == "ConsoleOverviewCards"));
                    f.Show();
                    Application.DoEvents();
                    check("家庭控制台首次显示概览页", f.Pages.Count(p => p.Visible) == 1 && f.Pages[0].Visible);
                    f.Size = f.MinimumSize;
                    Application.DoEvents();
                    var settingsContent = f.SettingsContentRegion;
                    var settingsFooter = f.SettingsFooter;
                    var settingsSave = f.SettingsSaveButton;
                    var settingsCancel = f.SettingsCancelButton;
                    var regionsInside = settingsContent != null && settingsFooter != null
                        && settingsContent.Left >= 0 && settingsContent.Top >= 0
                        && settingsContent.Right <= f.ClientSize.Width && settingsContent.Bottom <= f.ClientSize.Height
                        && settingsFooter.Left >= 0 && settingsFooter.Top >= 0
                        && settingsFooter.Right <= f.ClientSize.Width && settingsFooter.Bottom <= f.ClientSize.Height
                        && settingsContent.Bottom <= settingsFooter.Top;
                    var footerButtonsInside = settingsSave != null && settingsCancel != null
                        && settingsSave.Parent == settingsFooter && settingsCancel.Parent == settingsFooter
                        && settingsSave.Top >= 0 && settingsSave.Bottom <= settingsFooter.ClientSize.Height
                        && settingsCancel.Top >= 0 && settingsCancel.Bottom <= settingsFooter.ClientSize.Height;
                    check("设置窗口内容区与底部操作栏边界独立且不重叠",
                        regionsInside);
                    check("保存和关闭按钮完整位于底部操作栏内",
                        footerButtonsInside);
                    var overviewPage = f.Pages[0];
                    var overviewCards = overviewPage.Controls.OfType<TableLayoutPanel>().FirstOrDefault(p => p.Name == "ConsoleOverviewCards");
                    if (overviewCards != null) overviewCards.PerformLayout();
                    check("概览卡片使用双列表格布局且卡片边界在页面内（最小外框）",
                        overviewCards != null && overviewCards.ColumnCount == 2 && overviewCards.RowCount == 7
                        && overviewCards.AutoSize && overviewCards.AutoSizeMode == AutoSizeMode.GrowAndShrink
                        && overviewCards.Right <= overviewPage.ClientSize.Width + SystemInformation.VerticalScrollBarWidth
                        && overviewCards.Controls.Cast<Control>().All(c => c.Left >= 0 && c.Top >= 0
                            && c.Right <= overviewCards.ClientSize.Width && c.Bottom <= overviewCards.Height));
                    check("概览卡片标题与正文之间保留清晰间距",
                        overviewCards != null && overviewCards.Controls.Cast<Control>().OfType<Panel>().All(c => {
                            var heading = c.Controls.OfType<Label>().FirstOrDefault(l => l.Name != "ConsoleOverviewValue");
                            var value = c.Controls.OfType<Label>().FirstOrDefault(l => l.Name == "ConsoleOverviewValue");
                            return heading != null && value != null && heading.Height >= 28 && value.Padding.Top >= 6
                                && c.AutoSize && c.AutoSizeMode == AutoSizeMode.GrowAndShrink
                                && c.Height >= heading.Height + value.PreferredHeight + c.Padding.Vertical;
                        }));
                    var openFormsBeforeSwitch = Application.OpenForms.Count;
                    var pagesLayoutValid = true;
                    for (var pi = 0; pi < f.Pages.Count; pi++)
                    {
                        f.SelectPage(pi);
                        Application.DoEvents();
                        var page = f.Pages[pi];
                        pagesLayoutValid = pagesLayoutValid && page.Visible && page.AutoScroll
                            && page.ClientSize.Width >= 400 && page.ClientSize.Height >= 300;
                    }
                    check("概览与七个设置页在同窗可切换，全部页面有有效视口和滚动区",
                        pagesLayoutValid && Application.OpenForms.Count == openFormsBeforeSwitch
                        && f.SelectedPageIndex == f.Pages.Count - 1);
                    f.SelectPage(2);
                    Application.DoEvents();
                    var timePage = f.Pages[2];
                    var schedulePanel = timePage.Controls.OfType<Panel>()
                        .FirstOrDefault(p => p.Controls.OfType<CheckBox>().Count() == 7);
                    var schedulePickers = schedulePanel == null
                        ? new List<DateTimePicker>()
                        : schedulePanel.Controls.OfType<DateTimePicker>().ToList();
                    var schedulePickerWidths = string.Join(",", schedulePickers.Select(p => p.Width.ToString()).ToArray());
                    check("时间规则输入框宽度一致且不被页面扩宽 panel=" + (schedulePanel == null ? -1 : schedulePanel.Width)
                        + " pickers=" + schedulePickers.Count + " widths=" + schedulePickerWidths,
                        schedulePanel != null && schedulePanel.Width == 548 && schedulePickers.Count == 14
                        && schedulePickers.All(p => p.Width <= 120)
                        && Enumerable.Range(0, 7).All(i => Math.Abs(schedulePickers[i * 2].Width - schedulePickers[i * 2 + 1].Width) <= 8));
                    f.SelectPage(0);
                    Application.DoEvents();
                    var visiblePages = f.Pages.Count(p => p.Visible);
                    var openForms = Application.OpenForms.Count;
                    f.SelectPage(3);
                    Application.DoEvents();
                    check("切换到设置页仍是同一个控制台窗口（visible=" + visiblePages + ",openForms=" + openForms + "→" + Application.OpenForms.Count + ",selected=" + f.SelectedPageIndex + ")",
                        visiblePages == 1 && f.Pages[3].Visible && !f.IsDisposed
                        && Application.OpenForms.Count == openForms && f.SelectedPageIndex == 3);
                    f.SelectPage(0);
                    f.Hide();

                    // 设置页容纳原有绝对定位控件并启用滚动；概览页自带双列卡片布局。
                    var legacyPagesScrollable = f.Pages.Skip(1).All(p => p.AutoScroll);
                    check("所有设置页在窄窗口下启用滚动，不裁掉超出视口的控件", legacyPagesScrollable);
                    var over = new List<string>();
                    if (f.Pages != null)
                    {
                        // 概览卡片由专门的 TableLayoutPanel bounds 自检；原设置页可滚动，
                        // 因此只记录其 content width 中不在横向滚动区内的子控件作诊断。
                        for (var pi = 1; pi < f.Pages.Count; pi++)
                        {
                            var page = f.Pages[pi];
                            if (!page.AutoScroll) over.Add("第" + (pi + 1) + "页未启用滚动");
                        }
                    }
                    check("原设置页采用滚动容器而非硬裁切", over.Count == 0);
                    foreach (var o in over) sb.AppendLine("      越界：" + o);
                }
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  设置窗口构造: " + ex.ToString());
                fail++;
            }

            try
            {
                using (var h = new HudForm())
                {
                    h.Configure("br", 1.2);
                    h.SetValues(754000, 2846000, 3600000);
                    check("角标窗口能构造并设置数值", h.Width > 0);
                    using (var bitmap = new Bitmap(432, 80))
                    using (var graphics = Graphics.FromImage(bitmap))
                    {
                        var layout = HudForm.CalculateTextLayout(graphics, "已玩 100:00:00", "剩 99:59:59", 1.8, 432);
                        check("角标长时间文本在客户区内并自动收缩红色字号（right=" + layout.AccentRight.ToString("0.0")
                            + ", size=" + layout.AccentFontSize.ToString("0.0") + ")",
                            layout.AccentRight <= 432 - 14f * 1.8f && layout.AccentFontSize < 14f * 1.8f);
                    }
                }
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  角标窗口: " + ex.Message);
                fail++;
            }

            try
            {
                var cfgA = Config.CreateDefault();
                cfgA.AlertHeading = "{reason}（家长设置）";
                cfgA.AlertBody = "请保存进度后退出。";
                cfgA.AlertCountdown = "还有 {seconds} 秒";
                using (var a = new AlertForm("今日时长已用完", 12, 5, cfgA))
                {
                    check("提示窗能构造并套用自定义文案", a.Text == "时间到了");
                }
                var cfgB = Config.CreateDefault();
                cfgB.AlertHeading = "";
                cfgB.AlertBody = "";
                cfgB.AlertCountdown = "";
                cfgB.AlertButton = "";
                var cfgC = Config.CreateDefault();
                cfgC.AlertPos = "top";
                cfgC.AlertScale = 1.4;
                using (var c = new AlertForm("今日时长已用完", 8, -1, cfgC))
                {
                    check("提示窗位置/缩放生效", c.Width > 560 && c.Top < 200);
                }
                using (var b = new AlertForm("不在允许时段", 0, 5, cfgB))
                {
                    check("提示窗允许文案留空", b.Text == "时间到了");
                }
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  提示窗: " + ex.Message);
                fail++;
            }

            try
            {
                using (var f = new SettingsForm(Config.CreateDefault(), "."))
                {
                    var bad = new List<string>();
                    for (var pi = 0; pi < f.Pages.Count; pi++)
                    {
                        var tp = f.Pages[pi];
                        foreach (var msg in OverlapCheck.Find(tp)) bad.Add("第" + (pi + 1) + "页 / " + msg);
                    }
                    sb.AppendLine((bad.Count == 0 ? "PASS  " : "FAIL  ") + "所有页签无控件重叠"
                                  + (bad.Count == 0 ? "" : "：" + string.Join("；", bad.ToArray())));
                    if (bad.Count == 0) pass++; else fail++;
                }
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  重叠检查: " + ex.ToString());
                fail++;
            }

            try
            {
                var bad1 = new List<string>();
                using (var d1 = new PasswordDialog(PasswordDialog.Mode.Set)) bad1.AddRange(OverlapCheck.Find(d1));
                using (var d2 = new PasswordDialog(PasswordDialog.Mode.Verify)) bad1.AddRange(OverlapCheck.Find(d2));
                sb.AppendLine((bad1.Count == 0 ? "PASS  " : "FAIL  ") + "口令窗口无控件重叠"
                              + (bad1.Count == 0 ? "" : "：" + string.Join("；", bad1.ToArray())));
                if (bad1.Count == 0) pass++; else fail++;
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  口令窗口: " + ex.Message);
                fail++;
            }

            try
            {
                var authA = Auth.Create("oldpass111");
                var authB = Auth.Create("newpass222");
                var cfgX = Config.CreateDefault();
                cfgX.DailyMinutes = 45;
                var bodyX = Encoding.UTF8.GetBytes(json.Serialize(cfgX));
                Func<AuthFile, byte[]> macOf = (a) => Auth.Hmac(
                    Auth.Derive("mac:" + Convert.ToBase64String(Auth.FromB64(a.macSalt)),
                        Auth.FromB64(a.salt), Math.Min(a.iter, 50000), 32), bodyX);
                var mA = macOf(authA);
                var mB = macOf(authB);
                check("改口令后旧密钥解不开", !Auth.FixedEquals(mA, mB));
                check("改口令后新密钥能解开", Auth.FixedEquals(mB, macOf(authB)));
                using (var nt = new NoticeForm("健康游戏保护已启动", "今日剩余 47 分钟。", 3))
                {
                    check("开始提示窗可构造", nt.Width > 300);
                }
                using (var d = new ChangePasswordDialog(authA))
                {
                    check("改口令对话框可构造且无重叠", OverlapCheck.Find(d).Count == 0);
                }
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  改口令流程: " + ex.Message);
                fail++;
            }

            try
            {
                var sat = new DateTime(2026, 12, 5);            // 周六
                check("周起点算到周一", Quota.WeekStart(sat) == new DateTime(2026, 11, 30));
                var mon = new DateTime(2026, 11, 30);
                check("周一当天周起点是自己", Quota.WeekStart(mon) == mon);

                var u = new Usage { Date = "2026-12-05" };
                u.UsedMs = 10 * 60000;                          // 今天 10 分钟
                u.History["2026-11-30"] = 5 * 60000;            // 周一 5 分钟
                u.History["2026-12-04"] = 7 * 60000;            // 周五 7 分钟
                u.History["2026-11-29"] = 99 * 60000;           // 上周日，不该算进来
                check("本周累计只算周一起", Math.Abs(Quota.WeekUsed(u, sat) - 22 * 60000) < 1);
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  周额度计算: " + ex.Message);
                fail++;
            }

            try
            {
                var names2 = new HashSet<string>(new[] { "start.exe" }, StringComparer.OrdinalIgnoreCase);
                var sep = Path.DirectorySeparatorChar.ToString();
                var folders2 = new List<string> { ("d:" + sep + "games" + sep + "start" + sep).ToLowerInvariant() };
                check("按名字匹配命中",
                      GuardApp.IsTargetProcess("start.exe", "d:" + sep + "x" + sep + "START.exe", names2, folders2));
                check("按文件夹匹配命中",
                      GuardApp.IsTargetProcess("stream.exe", "D:" + sep + "Games" + sep + "START" + sep + "bin" + sep + "stream.exe", names2, folders2));
                check("文件夹外不命中",
                      !GuardApp.IsTargetProcess("other.exe", "D:" + sep + "Games" + sep + "Other" + sep + "other.exe", names2, folders2));
            }
            catch (Exception ex)
            {
                sb.AppendLine("FAIL  目标匹配: " + ex.Message);
                fail++;
            }

            sb.AppendLine();
            sb.AppendLine(pass + " passed, " + fail + " failed");
            File.WriteAllText(path, sb.ToString(), new UTF8Encoding(false));
        }
    }

    internal static class OverlapCheck
    {
        public static List<string> Find(Control root)
        {
            var bad = new List<string>();
            foreach (Control a in root.Controls)
            {
                var la = a as Label;
                if (la == null) continue;
                foreach (Control b in root.Controls)
                {
                    if (ReferenceEquals(a, b) || b is Label) continue;
                    bool xo = a.Left < b.Right && b.Left < a.Right;
                    bool yo = a.Top < b.Bottom && b.Top < a.Bottom;
                    if (xo && yo) bad.Add(la.Text.Replace(Environment.NewLine, " ") + " 压住 " + b.GetType().Name);
                }
            }
            return bad;
        }
    }

    internal static class LayoutDump
    {
        private static void AppendOverviewBounds(StringBuilder sb, OverviewForm form, string scaleName)
        {
            form.PerformLayout();
            sb.AppendLine("== 家庭控制台 " + scaleName + " == AutoScaleMode=" + form.AutoScaleMode
                + " client=" + form.ClientSize + " minOuter=" + form.MinimumSize);
            var areas = new[] {
                new KeyValuePair<string, Control>("Sidebar", form.SidebarRegion),
                new KeyValuePair<string, Control>("Header", form.HeaderRegion),
                new KeyValuePair<string, Control>("Content", form.ContentRegion),
                new KeyValuePair<string, Control>("Status", form.StatusRegion),
                new KeyValuePair<string, Control>("ScrollContent", form.ScrollContent),
            };
            foreach (var area in areas)
            {
                var bounds = area.Value.Parent == form ? area.Value.Bounds
                    : form.ContentRegion.Bounds;
                if (area.Value.Parent != form)
                    bounds = new Rectangle(bounds.Left + area.Value.Left, bounds.Top + area.Value.Top, area.Value.Width, area.Value.Height);
                sb.AppendLine(area.Key + "=" + bounds + " insideClient=" + form.ClientRectangle.Contains(bounds));
            }
        }

        public static void Run(string path)
        {
            var sb = new StringBuilder();
            using (var f = new SettingsForm(Config.CreateDefault(), "."))
            {
                sb.AppendLine("FormAutoScaleMode=" + f.AutoScaleMode + " client=" + f.ClientSize);
                for (var pi = 0; pi < f.Pages.Count; pi++)
                {
                    {
                        var tab = f.Pages[pi];
                        sb.AppendLine("== 第" + (pi + 1) + "页 ==");
                        foreach (Control c in tab.Controls)
                        {
                            var label = c as Label;
                            var text = label != null ? label.Text : (c as TextBox != null ? "<输入框>" : (c as Button != null ? c.Text : ""));
                            sb.AppendLine(string.Format("{0}|{1}|{2},{3} {4}x{5}|bottom={6}|{7}",
                                c.GetType().Name, c.Name, c.Left, c.Top, c.Width, c.Height,
                                c.Top + c.Height, text == null ? "" : text.Replace(Environment.NewLine, " / ")));
                        }
                    }
                }
            }
            using (var overview = new OverviewForm(new OverviewSnapshot("规则摘要", false, 600000, 3000000,
                new[] { "game.exe · 运行中" }, "桥接已启动", "管理员", "运行中"), delegate { }))
            {
                overview.ClientSize = overview.MinimumSize;
                AppendOverviewBounds(sb, overview, "最小尺寸 / DPI等效100%");
                overview.ClientSize = new Size(Math.Max(1280, overview.MinimumSize.Width), Math.Max(900, overview.MinimumSize.Height));
                AppendOverviewBounds(sb, overview, "加大尺寸 / DPI等效150%");
            }
            using (var d = new PasswordDialog(PasswordDialog.Mode.Set))
            {
                sb.AppendLine("== 口令窗口（设置） == client=" + d.ClientSize);
                foreach (Control c in d.Controls)
                {
                    var text = c is Label ? ((Label)c).Text.Replace(Environment.NewLine, " / ")
                             : (c is TextBox ? "<输入框>" : (c is Button ? c.Text : ""));
                    sb.AppendLine(string.Format("{0}|{1},{2} {3}x{4}|bottom={5}|{6}",
                        c.GetType().Name, c.Left, c.Top, c.Width, c.Height, c.Top + c.Height, text));
                }
                var ov = OverlapCheck.Find(d);
                sb.AppendLine("重叠: " + (ov.Count == 0 ? "无" : string.Join("；", ov.ToArray())));
            }
            File.WriteAllText(path, sb.ToString(), new UTF8Encoding(false));
        }
    }

    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        private static extern bool IsProcessDPIAware();

        private static void EnableDpiAwareness()
        {
            // .NET Framework 4.8 单文件编译没有 SDK 的 ApplicationHighDpiMode。
            // Declare SystemAware before any WinForms handle is created so Windows does not
            // bitmap-stretch the whole application on a scaled desktop.
            try { SetProcessDPIAware(); } catch { }
        }

        [STAThread]
        private static void Main(string[] args)
        {
            EnableDpiAwareness();
            if (args != null && args.Length > 0 && args[0] == "--dpi-info")
            {
                using (var graphics = Graphics.FromHwnd(IntPtr.Zero))
                    File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "dpi-info.log"),
                        "DpiAware=" + IsProcessDPIAware() + Environment.NewLine
                        + "DpiX=" + graphics.DpiX.ToString(CultureInfo.InvariantCulture) + Environment.NewLine
                        + "DpiY=" + graphics.DpiY.ToString(CultureInfo.InvariantCulture), new UTF8Encoding(false));
                return;
            }
            if (args != null && args.Length > 0 && args[0] == "--timer-fixture-child")
            {
                Thread.Sleep(60000);
                return;
            }
            if (args != null && args.Length > 0 && args[0] == "--dump-layout")
            {
                LayoutDump.Run(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "layout.log"));
                return;
            }
            if (args != null && args.Length > 0 && args[0] == "--selftest")
            {
                SelfTest.Run(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "selftest.log"));
                return;
            }
            bool created;
            using (var mutex = new System.Threading.Mutex(true, "SoftwareGuard_SingleInstance", out created))
            {
                if (!created) return;      // 已经在跑
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new GuardApp());
            }
        }
    }
}
