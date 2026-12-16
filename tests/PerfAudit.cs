using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Web.Script.Serialization;
using SoftwareGuard;
internal static class PerfAudit {
 static void Main(string[] args) {
  var root=args[0]; Directory.CreateDirectory(root);
  var epoch=new DateTime(2026,12,1,0,0,0,DateTimeKind.Utc);
  foreach(var n in new[]{100,1000,3600,7200,10000}) {
   var u=new Usage{MigrationComplete=true,MigrationCutoverUtc=epoch.ToString("o"),Date=epoch.ToLocalTime().ToString("yyyy-MM-dd")};
   for(int i=0;i<n;i++) {
    var id="perf-"+i; var s=epoch.AddSeconds(i); var e=s.AddSeconds(1);
    u.EventIds[id]=1000;
    u.Sessions.Add(new UsageSession{EventId=id,SessionId="perf-session",StartUtc=s.ToString("o"),EndUtc=e.ToString("o"),LocalDate=s.ToLocalTime().ToString("yyyy-MM-dd"),Milliseconds=1000,Source="fixture.exe",Target="fixture.exe"});
   }
   var sw=Stopwatch.StartNew(); UsagePersistence.RebuildDailySummary(u); sw.Stop();
   Console.WriteLine("events="+n+" rebuild_ms="+sw.Elapsed.TotalMilliseconds.ToString("F2",CultureInfo.InvariantCulture));
   try {
    var cfg=Config.CreateDefault(); sw.Restart();
    for(int k=0;k<3;k++) DesktopBridgeContract.BuildPolicySnapshot(cfg,u,epoch.ToLocalTime(),DateTime.MinValue);
    sw.Stop();Console.WriteLine("policy_read_avg_ms="+(sw.Elapsed.TotalMilliseconds/3).ToString("F2",CultureInfo.InvariantCulture));
    sw.Restart();
    var p=Path.Combine(root,"usage-"+n+".json");
    UsagePersistence.AddEventsAndSave(p,u,new[]{new UsageIntervalEvent("perf-new", "perf-session",epoch.AddSeconds(n),epoch.AddSeconds(n+1),"fixture.exe","fixture.exe")},TimeZoneInfo.Local,null);
    sw.Stop();Console.WriteLine("commit_ms="+sw.Elapsed.TotalMilliseconds.ToString("F2",CultureInfo.InvariantCulture)+" file_bytes="+new FileInfo(p).Length);
   } catch(Exception ex){Console.WriteLine("ERROR="+ex.GetType().Name+" "+ex.Message);}
  }
 }
}
