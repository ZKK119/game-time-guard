using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Reflection;
using SoftwareGuard;

internal static class MobileServiceContractHost
{
    private static int passed;
    private static int failed;

    private static void Check(string name, bool ok)
    {
        Console.WriteLine((ok ? "PASS " : "FAIL ") + name);
        if (ok) passed++; else failed++;
    }

    private static object CallStatic(Type type, string method, params object[] args)
    {
        var m = type.GetMethod(method, BindingFlags.Public | BindingFlags.Static);
        if (m == null) throw new MissingMethodException(type.FullName, method);
        return m.Invoke(null, args);
    }

    private static object CallInstance(Type type, object instance, string method, params object[] args)
    {
        var m = type.GetMethod(method, BindingFlags.Public | BindingFlags.Instance);
        if (m == null) throw new MissingMethodException(type.FullName, method);
        return m.Invoke(instance, args);
    }

    private static void Main()
    {
        try
        {
            var policy = typeof(Config).Assembly.GetType("SoftwareGuard.MobileNetworkPolicy");
            Check("LAN policy model exists", policy != null);
            if (policy != null)
            {
                Func<string, bool> isPrivate = text => (bool)CallStatic(policy, "IsPrivateAddress", IPAddress.Parse(text));
                Check("allows RFC1918 10/8", isPrivate("10.1.2.3"));
                Check("allows RFC1918 172.16/12", isPrivate("172.31.4.8"));
                Check("allows RFC1918 192.168/16", isPrivate("192.168.1.20"));
                Check("allows IPv6 ULA", isPrivate("fd12:3456::20"));
                Check("rejects loopback", !isPrivate("127.0.0.1") && !isPrivate("::1"));
                Check("rejects public IPv4", !isPrivate("8.8.8.8"));
                Check("rejects IPv4 link-local", !isPrivate("169.254.4.3"));
                Check("normalizes IPv4-mapped private address", isPrivate("::ffff:192.168.1.20"));
                Check("rejects IPv4-mapped public address", !isPrivate("::ffff:8.8.8.8"));
            }

            var controlType = typeof(Config).Assembly.GetType("SoftwareGuard.MobileControlState");
            Check("mobile target snapshot model exists", controlType != null);
            if (controlType != null)
            {
                var control = Activator.CreateInstance(controlType);
                var now = new DateTime(2026, 12, 19, 10, 0, 0, DateTimeKind.Utc);
                var web = new Dictionary<string, object> {
                    { "tabId", 5 }, { "sessionId", "tab:5:generation-2" }, { "host", "4399.com" },
                    { "url", "https://www.4399.com/game" }, { "browser", "Edge" },
                    { "startedAtUtc", now.AddSeconds(-20).ToString("o") }
                };
                CallInstance(controlType, control, "UpdateWeb", new[] { web }, now);
                var targets = (MobileTarget[])controlType.GetMethod("Snapshot").Invoke(control, null);
                Check("web activity creates live target with elapsed duration and browser label",
                    targets.Length == 1 && targets[0].Type == "web" && targets[0].Host == "4399.com"
                    && targets[0].Browser == "Edge" && targets[0].UsedMs >= 19000);
                web["host"] = "different.example"; web["url"] = "https://different.example/";
                CallInstance(controlType, control, "UpdateWeb", new[] { web }, now.AddSeconds(5));
                targets = (MobileTarget[])controlType.GetMethod("Snapshot").Invoke(control, null);
                Check("changed host invalidates old web generation", targets.Length == 0
                    && !(bool)controlType.GetProperty("HasActivity").GetValue(control, null));
                CallInstance(controlType, control, "UpdateWeb", new Dictionary<string, object>[0], now.AddSeconds(6));
                Check("empty web activity starts stop grace", !(bool)CallInstance(controlType, control, "ShouldStop", now.AddSeconds(34), TimeSpan.FromSeconds(30))
                    && (bool)CallInstance(controlType, control, "ShouldStop", now.AddSeconds(35), TimeSpan.FromSeconds(30)));
            }

            var sessionType = typeof(Config).Assembly.GetType("SoftwareGuard.MobileSessionStore");
            Check("mobile session store exists", sessionType != null);
            if (sessionType != null)
            {
                var sessions = Activator.CreateInstance(sessionType);
                var auth = Auth.Create("parentsafe123");
                var now = new DateTime(2026,12,19,10,0,0,DateTimeKind.Utc);
                var args = new object[] { "192.168.1.8", "parentsafe123", auth, now, null, null };
                var ok = (bool)CallInstance(sessionType, sessions, "Login", args);
                var cookie = (string)args[4]; var csrf = (string)args[5];
                Check("correct family password creates session and csrf", ok && !string.IsNullOrEmpty(cookie) && !string.IsNullOrEmpty(csrf));
                Check("read session validates without CSRF, write requires CSRF",
                    (bool)CallInstance(sessionType,sessions,"Validate",cookie,null,now,false)
                    && !(bool)CallInstance(sessionType,sessions,"Validate",cookie,null,now,true)
                    && (bool)CallInstance(sessionType,sessions,"Validate",cookie,csrf,now,true));
                Check("expired mobile session is rejected", !(bool)CallInstance(sessionType,sessions,"Validate",cookie,csrf,now.AddHours(9),true));
            }

            var commandType = typeof(Config).Assembly.GetType("SoftwareGuard.MobileCommandStore");
            Check("mobile web command store exists", commandType != null);
            if (commandType != null)
            {
                var commands = Activator.CreateInstance(commandType);
                var now = new DateTime(2026,12,19,10,0,0,DateTimeKind.Utc);
                var commandId = (string)CallInstance(commandType, commands, "CreateCloseTab", "browser-a", 7L, "web-session-1", "4399.com", "https://4399.com/play", now);
                var pending = (Dictionary<string, object>[])CallInstance(commandType, commands, "ClaimPending", "browser-a", now);
                Check("close-tab command is bound to browser instance, tab generation, URL and host",
                    pending.Length == 1 && (string)pending[0]["clientId"] == "browser-a" && Convert.ToInt64(pending[0]["tabId"]) == 7
                    && (string)pending[0]["sessionId"] == "web-session-1" && (string)pending[0]["host"] == "4399.com" && (string)pending[0]["url"] == "https://4399.com/play");
                Check("different browser cannot claim another profile's command", ((Dictionary<string, object>[])CallInstance(commandType, commands, "ClaimPending", "browser-b", now)).Length == 0);
                Check("duplicate poll does not issue an in-flight command twice",
                    ((Dictionary<string, object>[])CallInstance(commandType, commands, "ClaimPending", "browser-a", now.AddSeconds(1))).Length == 0);
                var pendingResult = (Dictionary<string, object>)CallInstance(commandType, commands, "Get", commandId, now.AddSeconds(1));
                Check("mobile poll sees pending and does not report closure", pendingResult != null && (string)pendingResult["state"] == "pending");
                Check("different browser cannot acknowledge command", !(bool)CallInstance(commandType, commands, "Complete", commandId, "browser-b", true, "", now.AddSeconds(2)));
                Check("command result accepts matching one-time id", (bool)CallInstance(commandType, commands, "Complete", commandId, "browser-a", true, "", now.AddSeconds(2)));
                var completedResult = (Dictionary<string, object>)CallInstance(commandType, commands, "Get", commandId, now.AddSeconds(2));
                Check("mobile sees actual extension completion result", completedResult != null && (string)completedResult["state"] == "completed" && Convert.ToBoolean(completedResult["ok"]));
                Check("command completion cannot replay", !(bool)CallInstance(commandType, commands, "Complete", commandId, "browser-a", true, "", now.AddSeconds(3)));
                var expiredId = (string)CallInstance(commandType, commands, "CreateCloseTab", "browser-a", 8L, "web-session-2", "example.test", "https://example.test/game", now);
                Check("expired close-tab command is not delivered", ((Dictionary<string, object>[])CallInstance(commandType, commands, "ClaimPending", "browser-a", now.AddSeconds(121))).Length == 0);
            }

            var ticketType = typeof(Config).Assembly.GetType("SoftwareGuard.MobileConfirmationStore");
            Check("one-time confirmation ticket store exists", ticketType != null);
            if (ticketType != null)
            {
                var tickets = Activator.CreateInstance(ticketType);
                var now = new DateTime(2026,12,19,10,0,0,DateTimeKind.Utc);
                var ticket = (string)CallInstance(ticketType,tickets,"Prepare","pid:123:start:456",now);
                Check("confirmation ticket is one-time and target-bound",
                    (bool)CallInstance(ticketType,tickets,"Consume",ticket,"pid:123:start:456",now.AddSeconds(1))
                    && !(bool)CallInstance(ticketType,tickets,"Consume",ticket,"pid:123:start:456",now.AddSeconds(2)));
                var stale = (string)CallInstance(ticketType,tickets,"Prepare","web:8:2",now);
                Check("confirmation ticket expires", !(bool)CallInstance(ticketType,tickets,"Consume",stale,"web:8:2",now.AddSeconds(31)));
            }

            var trackerType = typeof(Config).Assembly.GetType("SoftwareGuard.MobileActivityTracker");
            Check("activity tracker exists", trackerType != null);
            if (trackerType != null)
            {
                var tracker = Activator.CreateInstance(trackerType);
                var now = new DateTime(2026, 12, 19, 10, 0, 0, DateTimeKind.Utc);
                CallInstance(trackerType, tracker, "Update", new[] { "pid:123:456" }, new string[0], now);
                Check("desktop process starts service activity", (bool)trackerType.GetProperty("HasActivity").GetValue(tracker, null));
                CallInstance(trackerType, tracker, "Update", new[] { "pid:123:456" }, new[] { "tab:7:1" }, now.AddSeconds(10));
                Check("web activity is tracked alongside desktop activity", ((System.Collections.ICollection)trackerType.GetProperty("ActiveTargets").GetValue(tracker, null)).Count == 2);
                CallInstance(trackerType, tracker, "Update", new string[0], new[] { "tab:7:1" }, now.AddSeconds(20));
                Check("one remaining web target keeps service active", (bool)trackerType.GetProperty("HasActivity").GetValue(tracker, null));
                CallInstance(trackerType, tracker, "Update", new string[0], new string[0], now.AddSeconds(30));
                Check("empty activity waits grace period", !(bool)CallInstance(trackerType, tracker, "ShouldStop", now.AddSeconds(59), TimeSpan.FromSeconds(30)));
                Check("empty activity stops after grace period", (bool)CallInstance(trackerType, tracker, "ShouldStop", now.AddSeconds(60), TimeSpan.FromSeconds(30)));
                CallInstance(trackerType, tracker, "Update", new[] { "pid:456:789" }, new string[0], now.AddSeconds(61));
                Check("new game cancels stop grace and keeps service active", (bool)trackerType.GetProperty("HasActivity").GetValue(tracker, null));
            }
        }
        catch (Exception ex)
        {
            Console.WriteLine("HARNESS ERROR " + ex.GetType().Name + " " + ex.Message);
            failed++;
        }
        Console.WriteLine(passed + " passed, " + failed + " failed");
        Environment.ExitCode = failed == 0 ? 0 : 1;
    }
}
