// Compile the production C# source into an isolated harness and test LAN policy/service lifecycle.
const assert = require("assert");
const { execFileSync, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const DESKTOP = path.join(ROOT, "desktop");
const HOST = path.join(__dirname, "MobileServiceContractHost.cs");
const CSC = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "sg-mobile-contract-"));
try {
  const exe = path.join(temp, "MobileServiceContractHost.exe");
  execFileSync(CSC, ["/nologo", "/target:exe", "/main:MobileServiceContractHost", `/out:${exe}`,
    "/r:System.dll", "/r:System.Core.dll", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll",
    "/r:System.Management.dll", "/r:System.Web.Extensions.dll", "/r:System.Security.dll",
    path.join(DESKTOP, "Guard.cs"), HOST], { cwd: DESKTOP, stdio: "pipe" });
  const run = spawnSync(exe, [], { cwd: temp, windowsHide: true, encoding: "utf8" });
  process.stdout.write(run.stdout || "");
  process.stderr.write(run.stderr || "");
  assert.strictEqual(run.status, 0, "mobile LAN contract harness failed");
  assert.match(run.stdout, /\d+ passed, 0 failed/);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
