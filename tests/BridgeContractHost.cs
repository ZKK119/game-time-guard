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
    private static readonly DateTime SnapshotNow = new DateTime(2030, 1, 1, 12, 0, 0, DateTimeKind.Local);

    private static Dictionary<string, object> Policy()
    {
        config = Config.CreateDefault();
        config.Revision = 17;
        config.QuotaMode = "weekly";
        config.WeeklyMinutes = 300;
        config.EmergencyLocked = true;
        config.Days["sat"] = new DayRule { On = true, Start = 540, End = 1260 };
        config.Days["mon"] = new DayRule { On = false, Start = 600, End = 1200 };
        config.Exceptions["2026-12-12"] = new DayRule { On = false, Start = 600, End = 1200 };
        var policy = DesktopBridgeContract.BuildPolicySnapshot(config, usage, SnapshotNow, DateTime.MinValue);
        policy["testUsageDate"] = usage.Date;
        policy["testHistory"] = usage.History;
        policy["testWeekUsed"] = Quota.WeekUsed(usage, SnapshotNow);
        return policy;
    }

    private static Dictionary<string, object> AddInterval(Dictionary<string, object> interval)
    {
        var oldReplace = UsagePersistence.ReplaceFile;
        var failMarker = usagePath + ".fail-next-save";
        var injectFailure = System.IO.File.Exists(failMarker);
        if (injectFailure) System.IO.File.Delete(failMarker);
        try
        {
            if (injectFailure)
                UsagePersistence.ReplaceFile = delegate(string sourcePath, string destinationPath)
                { throw new System.IO.IOException("injected bridge persistence failure"); };
            var result = DesktopBridgeContract.CommitInterval(usagePath, usage, interval, TimeZoneInfo.Utc, null);
            usage = UsagePersistence.Load(usagePath, DateTime.UtcNow.ToLocalTime(), DateTime.UtcNow, null);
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
        var now = new DateTime(2030, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        usage = UsagePersistence.Load(usagePath, now.ToLocalTime(), now, null);
        usage.Date = "2030-01-01";
        usage.MigrationCutoverUtc = now.ToString("o", CultureInfo.InvariantCulture);
        UsagePersistence.Save(usagePath, usage, null);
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
