using System;
using System.Collections.Generic;
using System.Globalization;
using System.Threading;
using SoftwareGuard;

internal static class BridgeContractHost
{
    private static Usage usage;
    private static string usagePath;
    private static Config config;

    private static Dictionary<string, object> Policy()
    {
        config = Config.CreateDefault();
        config.Revision = 17;
        config.EmergencyLocked = true;
        config.Days["sat"] = new DayRule { On = true, Start = 540, End = 1260 };
        config.Days["mon"] = new DayRule { On = false, Start = 600, End = 1200 };
        config.Exceptions["2026-12-12"] = new DayRule { On = false, Start = 600, End = 1200 };
        var windows = PolicyWindowContract.Map(config.Days);
        var overrides = PolicyWindowContract.Map(config.Exceptions);
        UsagePersistence.RebuildDailySummary(usage);
        var snapshot = new SharedPolicySnapshotV2 {
            revision = config.Revision,
            mode = config.QuotaMode,
            quotaMinutes = config.DailyMinutes,
            usedMs = usage.UsedMs,
            remainingMs = Math.Max(0, config.DailyMinutes * 60000 - usage.UsedMs),
            windows = windows,
            overrides = overrides,
            timerMode = config.TimerMode,
            emergencyLocked = config.EmergencyLocked,
            temporaryAllowUntilUtc = null,
            extensionEnabled = config.ExtensionEnabled
        };
        return new System.Web.Script.Serialization.JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
            new System.Web.Script.Serialization.JavaScriptSerializer().Serialize(snapshot));
    }

    private static Dictionary<string, object> AddInterval(Dictionary<string, object> interval)
    {
        var start = DateTime.Parse((string)interval["startUtc"], CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime();
        var end = DateTime.Parse((string)interval["endUtc"], CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).ToUniversalTime();
        var oldReplace = UsagePersistence.ReplaceFile;
        var failMarker = usagePath + ".fail-next-save";
        var injectFailure = System.IO.File.Exists(failMarker);
        if (injectFailure) System.IO.File.Delete(failMarker);
        try
        {
            if (injectFailure)
                UsagePersistence.ReplaceFile = delegate(string sourcePath, string destinationPath)
                { throw new System.IO.IOException("injected bridge persistence failure"); };
            var result = UsagePersistence.AddEventAndSave(usagePath, usage, (string)interval["eventId"], start, end,
                (string)interval["source"], (string)interval["target"], TimeZoneInfo.Utc, null, BridgeServer.IntervalFingerprint(interval));
            usage = result.Usage;
            return new Dictionary<string, object> {
                { "ok", true }, { "eventId", interval["eventId"] },
                { "sessionId", interval["sessionId"] }, { "added", result.AcknowledgedMilliseconds }
            };
        }
        finally { UsagePersistence.ReplaceFile = oldReplace; }
    }

    private static void Main(string[] args)
    {
        if (args.Length < 2) throw new ArgumentException("port and usage path required");
        var port = int.Parse(args[0]);
        usagePath = args[1];
        config = Config.CreateDefault();
        config.Revision = 17;
        config.EmergencyLocked = true;
        var now = DateTime.UtcNow;
        usage = UsagePersistence.Load(usagePath, now.ToLocalTime(), now, null);
        var server = new BridgeServer(port, "TESTTOKEN",
            () => new Dictionary<string, object> { { "ok", true }, { "date", usage.Date }, { "usedMs", usage.UsedMs } },
            (ms, source) => new Dictionary<string, object> { { "ok", true }, { "added", ms }, { "source", source } },
            Policy, AddInterval);
        server.Start();
        Console.WriteLine("READY " + port);
        Console.Out.Flush();
        while (true) Thread.Sleep(1000);
    }
}
