using System;
using System.Text;
using System.Threading;
using SoftwareGuard;

internal static class MobileHttpHost
{
    private static void Main(string[] args)
    {
        var port = args.Length > 0 ? int.Parse(args[0]) : 0;
        var service = new MobileLanService(req => {
            if (req.Method == "GET" && req.Path == "/mobile/state")
                return new MobileHttpResponse { StatusCode = 200, Body = Encoding.UTF8.GetBytes("{\"ok\":true,\"active\":true}") };
            if (req.Method == "POST" && req.Path == "/mobile/login")
                return new MobileHttpResponse { StatusCode = 401, Body = Encoding.UTF8.GetBytes("{\"ok\":false,\"error\":\"bad-password\"}") };
            return new MobileHttpResponse { StatusCode = 404, Body = Encoding.UTF8.GetBytes("not found") };
        }, true);
        service.Start(port);
        Console.WriteLine("READY " + service.Port);
        Console.Out.Flush();
        while (true) Thread.Sleep(1000);
    }
}
