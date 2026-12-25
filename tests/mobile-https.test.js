const assert = require("assert");
const { execFileSync, spawn } = require("child_process");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const ROOT = path.join(__dirname, "..");
const DESKTOP = path.join(ROOT, "desktop");
const CSC = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "sg-mobile-http-"));
function call(port, method, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, path: route, method,
      headers: { ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }), ...headers } },
      (res) => { let text = ""; res.setEncoding("utf8"); res.on("data", d => text += d); res.on("end", () => resolve({ status: res.statusCode, text })); });
    req.on("error", reject); if (body !== undefined) req.write(body); req.end();
  });
}
(async () => {
  let child;
  try {
    const exe = path.join(temp, "MobileHttpHost.exe");
    execFileSync(CSC, ["/nologo", "/target:exe", "/main:MobileHttpHost", `/out:${exe}`,
      "/r:System.dll", "/r:System.Core.dll", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll",
      "/r:System.Management.dll", "/r:System.Web.Extensions.dll", "/r:System.Security.dll",
      path.join(DESKTOP, "Guard.cs"), path.join(__dirname, "MobileHttpHost.cs")], { cwd: DESKTOP, stdio: "pipe" });
    child = spawn(exe, ["0"], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let line = ""; let errors = "";
    child.stderr.on("data", d => errors += d.toString());
    await new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error("host timeout: " + errors)), 10000);
      child.stdout.on("data", d => { line += d.toString(); if (line.includes("READY")) { clearTimeout(t); resolve(); } });
      child.once("error", e => { clearTimeout(t); reject(e); });
      child.once("exit", c => { clearTimeout(t); reject(new Error("host exit " + c + ": " + errors)); });
    });
    const m = /READY (\d+)/.exec(line); assert.ok(m, line);
    const port = Number(m[1]);
    assert.strictEqual((await call(port, "GET", "/mobile/state")).status, 200);
    assert.strictEqual((await call(port, "POST", "/mobile/login", "{}")).status, 401);
    assert.strictEqual((await call(port, "GET", "/unknown")).status, 404);
    assert.strictEqual((await call(port, "GET", "/mobile/state", undefined, { Host: "evil.example" })).status, 400);
    assert.strictEqual((await call(port, "GET", "/mobile/state", undefined, { Origin: "http://evil.example" })).status, 403);
    console.log("PASS HTTP mobile service: plaintext HTTP + private LAN Host/Origin rejection");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) { const exited = new Promise(r => child.once("exit", r)); child.kill(); await exited; }
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
