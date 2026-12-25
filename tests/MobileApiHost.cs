using System;
using System.Collections.Generic;
using System.Net;
using System.Text;
using System.Web.Script.Serialization;
using SoftwareGuard;
internal static class MobileApiHost {
 static int count; static JavaScriptSerializer json=new JavaScriptSerializer();
 static void Check(bool b,string n){if(!b)throw new Exception(n);count++;Console.WriteLine("PASS "+n);}
 static Dictionary<string,object> Data(MobileHttpResponse r){return json.Deserialize<Dictionary<string,object>>(Encoding.UTF8.GetString(r.Body));}
 static void Main(){try{ Run();Console.WriteLine(count+" passed, 0 failed");}catch(Exception e){Console.Error.WriteLine(e);Environment.ExitCode=1;}}
 static void Run(){
  var now=new DateTime(2026,12,19,10,0,0,DateTimeKind.Utc);
  var cfg=Config.CreateDefault(); var auth=Auth.Create("test-parent-password");
  var usage=new Usage {Date="2026-12-19",UsedMs=1000};
  var targets=new MobileControlState(); var sessions=new MobileSessionStore();var tickets=new MobileConfirmationStore();var commands=new MobileCommandStore();int killed=0;int saved=0;
  targets.Upsert(new MobileTarget {Id="desktop:1:20",Type="desktop",Name="fixture.exe",LifecycleId="process:1:20",StartedUtc=now,LastSeenUtc=now});
  var api=new MobileApi(()=>auth,()=>cfg,()=>usage,targets,sessions,tickets,commands,c=>{cfg=c;saved++;},s=>{killed++;return "";},"C:/tmp",()=>now);
  string cookie="",csrf="";
  Func<string,string,object,MobileHttpResponse> call=(method,path,body)=>api.Handle(new MobileHttpRequest {
   Method=method,Path=path,Headers=new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase){{"host","192.168.1.2:17900"},{"cookie",cookie},{"x-sg-csrf",csrf}},
   Body=Encoding.UTF8.GetBytes(body==null?"":json.Serialize(body)),RemoteAddress=IPAddress.Parse("192.168.1.8"),LocalAddress=IPAddress.Parse("192.168.1.2")});
  Check(call("GET","/mobile/state",null).StatusCode==401,"anonymous state denied");
  Check(call("POST","/mobile/login",new {password="bad"}).StatusCode==401,"wrong password denied");
  var login=call("POST","/mobile/login",new {password="test-parent-password"});
  Check(login.StatusCode==200,"correct password creates session");
  var raw=login.Headers["Set-Cookie"];cookie=raw.Split(';')[0];csrf=(string)Data(login)["csrf"];
  Check(!raw.Contains("Secure")&&raw.Contains("HttpOnly")&&raw.Contains("SameSite=Strict"),"HTTP cookie flags: no Secure, HttpOnly and SameSite");
  Check(csrf.Length>=32,"csrf entropy length");
  Check(call("GET","/mobile/state",null).StatusCode==200,"authenticated state reads real targets");
  Check(!Encoding.UTF8.GetString(call("GET","/mobile/state",null).Body).Contains("test-parent-password"),"state has no password");
  var oldcsrf=csrf;csrf="";
  Check(call("POST","/mobile/allow",new {}).StatusCode==401&&saved==0,"missing csrf cannot write");csrf=oldcsrf;
  var before=cfg.Revision;
  Check(call("POST","/mobile/policy",new {revision=before,mode="weekly",weeklyMinutes=120}).StatusCode==200&&cfg.Revision>before,"policy write increments revision");
  Check(call("POST","/mobile/policy",new {revision=before,mode="daily"}).StatusCode==409,"stale revision rejected");
  Check(call("POST","/mobile/emergency-lock",new {revision=cfg.Revision,locked=true,confirm=true}).StatusCode==200&&cfg.EmergencyLocked,"explicit lock true sets lock");
  Check(call("POST","/mobile/emergency-lock",new {revision=cfg.Revision,locked=true,confirm=true}).StatusCode==200&&cfg.EmergencyLocked,"repeat lock true does not unlock");
  Check(call("POST","/mobile/process/confirm",new {targetId="desktop:1:20",ticket="fake"}).StatusCode==409&&killed==0,"fake ticket cannot kill");
  var prepare=call("POST","/mobile/process/prepare",new {targetId="desktop:1:20"});var ticket=(string)Data(prepare)["ticket"];
  Check(killed==0,"prepare does not kill");
  Check(call("POST","/mobile/process/confirm",new {targetId="desktop:1:20",ticket=ticket}).StatusCode==200&&killed==1,"confirm kills exactly selected lifecycle");
  Check(call("POST","/mobile/process/confirm",new {targetId="desktop:1:20",ticket=ticket}).StatusCode==409&&killed==1,"ticket replay cannot repeat kill");
  api.Stop();Check(call("GET","/mobile/state",null).StatusCode==401,"service stop revokes session");
 }
}
