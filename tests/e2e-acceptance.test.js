// Task 15：跨端验收 —— 真实 desktop/Guard.cs 编译产物 + 真实 extension 全套件。
// 不读写家长真实 guard.auth / config.json / usage.json：一切在隔离 ASCII 临时目录里。
const assert = require("assert");
const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const DESKTOP = path.join(ROOT, "desktop");
const CSC = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET",
  "Framework64", "v4.0.30319", "csc.exe");

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close((e) => e ? reject(e) : resolve(port));
    });
  });
}

async function request(port, method, route, body, token) {
  const headers = {};
  if (token) headers["x-sg-token"] = token;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`http://127.0.0.1:${port}${route}`, { method, headers, body });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) {}
  return { status: res.status, json, text };
}

const results = [];
async function it(name, fn) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "sg-e2e-task15-"));
  const exe = path.join(temp, "SoftwareGuard.exe");
  const usagePath = path.join(temp, "usage.json");
  const TOKEN = "TESTTOKEN";   // 与 BridgeContractHost fixture 一致
  let child;

  try {
    // ---- 1. 真实编译桌面端（隔离输出，绝不碰 %ProgramFiles%） ----
    execFileSync(CSC, ["/nologo", "/target:exe", `/out:${path.join(temp, "BridgeHost.exe")}`,
      "/main:BridgeContractHost",
      "/r:System.dll", "/r:System.Core.dll", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll",
      "/r:System.Management.dll", "/r:System.Web.Extensions.dll",
      path.join(DESKTOP, "Guard.cs"), path.join(__dirname, "BridgeContractHost.cs")],
      { cwd: DESKTOP, stdio: "pipe" });

    execFileSync(CSC, ["/nologo", "/target:winexe", `/out:${exe}`, `/win32icon:${path.join(DESKTOP, "guard.ico")}`,
      "/r:System.dll", "/r:System.Core.dll", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll",
      "/r:System.Management.dll", "/r:System.Web.Extensions.dll", path.join(DESKTOP, "Guard.cs")],
      { cwd: DESKTOP, stdio: "pipe" });
    await it("桌面端可从干净源码独立编译出 exe", () => {
      assert.ok(fs.existsSync(exe), "exe 未生成");
      assert.ok(fs.statSync(exe).size > 100000, "exe 体积异常");
    });

    // ---- 2. 桌面自检必须全绿（含迁移、计时、锁定、桥接打点） ----
    await it("桌面 --selftest 全绿（含迁移/计时/锁定/桥接）", () => {
      const p = require("child_process").spawnSync(exe, ["--selftest"],
        { cwd: temp, windowsHide: true, encoding: "utf8" });
      const log = path.join(temp, "selftest.log");
      assert.ok(fs.existsSync(log), "未生成 selftest.log");
      const text = fs.readFileSync(log, "utf8");
      const m = /(\d+) passed, (\d+) failed/.exec(text);
      assert.ok(m, "无法解析自检结果");
      assert.strictEqual(Number(m[2]), 0, `自检有 ${m[2]} 项失败：\n` +
        text.split("\n").filter((l) => l.startsWith("FAIL")).join("\n"));
      assert.ok(Number(m[1]) >= 100, `自检项数异常偏少：${m[1]}`);
    });

    // ---- 3. 真实 bridge：策略可读、区间幂等、错 token 拒绝 ----
    const port = await freePort();
    const hostExe = path.join(temp, "BridgeHost.exe");
    child = spawn(hostExe, [String(port), usagePath], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    await new Promise((resolve, reject) => {
      let out = "";
      const t = setTimeout(() => reject(new Error(`host 未就绪: ${out}`)), 15000);
      child.stdout.on("data", (d) => {
        out += d.toString();
        if (out.includes(`READY ${port}`)) { clearTimeout(t); resolve(); }
      });
      child.once("exit", (c) => { clearTimeout(t); reject(new Error(`host 退出(${c}): ${out}`)); });
    });

    await it("真实 bridge 可读 V2 策略且满足扩展校验器", async () => {
      const p = await request(port, "GET", "/sg/v2/policy", undefined, TOKEN);
      assert.strictEqual(p.status, 200);
      assert.strictEqual(p.json.schemaVersion, 2);
      const sharedClient = require(path.join(ROOT, "extension", "lib", "shared-client.js"));
      assert.strictEqual(sharedClient.validateSnapshot(p.json).ok, true);
    });

    await it("错配对码被拒绝，不能读策略", async () => {
      const p = await request(port, "GET", "/sg/v2/policy", undefined, "WRONG");
      assert.strictEqual(p.status, 401);
    });

    await it("同一区间重复上报幂等，不重复计时", async () => {
      const before = (await request(port, "GET", "/sg/v2/policy", undefined, TOKEN)).json.usedMs;
      const ev = {
        eventId: "accept-1", sessionId: "accept-sess-1",
        startUtc: "2030-01-01T00:10:00Z", endUtc: "2030-01-01T00:10:30Z",
        source: "web", target: "accept.example",
      };
      const a = await request(port, "POST", "/sg/v2/intervals", JSON.stringify(ev), TOKEN);
      assert.strictEqual(a.status, 200);
      const mid = (await request(port, "GET", "/sg/v2/policy", undefined, TOKEN)).json.usedMs;
      assert.strictEqual(mid, before + 30000, "首次上报应计入 30 秒");
      const b = await request(port, "POST", "/sg/v2/intervals", JSON.stringify(ev), TOKEN);
      assert.strictEqual(b.status, 200);
      const after = (await request(port, "GET", "/sg/v2/policy", undefined, TOKEN)).json.usedMs;
      assert.strictEqual(after, mid, "重复上报不得重复计时");
    });

    await it("重叠但不同事件只按并集计一份", async () => {
      const before = (await request(port, "GET", "/sg/v2/policy", undefined, TOKEN)).json.usedMs;
      const ev = {
        eventId: "accept-overlap", sessionId: "accept-sess-2",
        startUtc: "2030-01-01T00:10:15Z", endUtc: "2030-01-01T00:10:45Z",
        source: "web", target: "overlap.example",
      };
      const r = await request(port, "POST", "/sg/v2/intervals", JSON.stringify(ev), TOKEN);
      assert.strictEqual(r.status, 200);
      const after = (await request(port, "GET", "/sg/v2/policy", undefined, TOKEN)).json.usedMs;
      // 与既有 [00:10:00,00:10:30) 重叠 15 秒，只新增 15 秒
      assert.strictEqual(after, before + 15000, `重叠应只计一份，实际新增 ${after - before}ms`);
    });

    await it("不同 payload 复用同一 eventId → 409 冲突", async () => {
      const ev = {
        eventId: "accept-1", sessionId: "accept-sess-1",
        startUtc: "2030-01-01T00:10:00Z", endUtc: "2030-01-01T00:10:30Z",
        source: "web", target: "different.example",
      };
      const r = await request(port, "POST", "/sg/v2/intervals", JSON.stringify(ev), TOKEN);
      assert.strictEqual(r.status, 409);
    });

    await it("配对码不能写策略/解锁（所有写路径均失败）", async () => {
      const before = await request(port, "GET", "/sg/v2/policy", undefined, TOKEN);
      for (const route of ["/sg/v2/policy", "/sg/v2/config", "/sg/v2/unlock"]) {
        const r = await request(port, "POST", route,
          JSON.stringify({ emergencyLocked: false, quotaMinutes: 9999 }), TOKEN);
        assert.ok(r.status >= 400, `${route} 不应接受写入（HTTP ${r.status}）`);
      }
      const after = await request(port, "GET", "/sg/v2/policy", undefined, TOKEN);
      assert.strictEqual(after.json.emergencyLocked, before.json.emergencyLocked);
      assert.strictEqual(after.json.quotaMinutes, before.json.quotaMinutes);
    });

    await it("非零时区偏移的区间被拒绝（UTC 契约）", async () => {
      const r = await request(port, "POST", "/sg/v2/intervals", JSON.stringify({
        eventId: "tz-bad", sessionId: "tz-sess",
        startUtc: "2030-01-01T10:00:00+08:00", endUtc: "2030-01-01T10:00:10+08:00",
        source: "web", target: "tz.example",
      }), TOKEN);
      assert.strictEqual(r.status, 400);
    });

    await it("候选包不含任何运行时凭据文件", () => {
      // 用 git 跟踪清单判定"会不会被发布"，而不是扫磁盘：
      // 运行时产物（*.log、guard.auth、config.json、usage.json）已在 .gitignore 里，
      // 磁盘上存在属正常，绝不会进包。
      const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
        .split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const bad = tracked.filter((f) => {
        const base = path.basename(f);
        return base === "guard.auth" || base === "config.json" || base === "usage.json"
          || (base.endsWith(".log") && !base.startsWith("package"));
      });
      assert.deepStrictEqual(bad, [], `以下运行时凭据文件被 git 跟踪：${bad.join(", ")}`);
    });
  } finally {
    if (child) {
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }

  let passed = 0, failed = 0;
  for (const [ok, name, msg] of results) {
    if (ok) { passed += 1; console.log(`PASS  ${name}`); }
    else { failed += 1; console.log(`FAIL  ${name}  -> ${msg}`); }
  }
  console.log(`\n${passed}/${passed + failed} passed`);
  if (failed) process.exitCode = 1;
})();
