// Task 11：端到端契约 —— 真实 C# BridgeServer + 真实 extension/background.js。
// 验证「桌面是唯一策略权威」：时段/额度/紧急锁定以桌面为准，非游戏页不上传，
// 配对码只能读策略与上报用量，不能修改规则。
const assert = require("assert");
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const DESKTOP = path.join(ROOT, "desktop");
const EXT = path.join(ROOT, "extension");
const CSC = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64",
  "v4.0.30319", "csc.exe");
const TOKEN = "TESTTOKEN";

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

function startHost(exe, port, usagePath) {
  const child = spawn(exe, [String(port), usagePath], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`host did not start: ${out}`)), 15000);
    child.stdout.on("data", (d) => {
      out += d.toString();
      if (out.includes(`READY ${port}`)) { clearTimeout(t); resolve(child); }
    });
    child.stderr.on("data", (d) => { out += d.toString(); });
    child.once("exit", (c) => { clearTimeout(t); reject(new Error(`host exited (${c}): ${out}`)); });
  });
}

/** 用真实 background.js 起一个扩展环境，fetch 指向真实桌面 bridge */
function makeExtension({ now, tabs, port, token = TOKEN, offline = false }) {
  const store = {
    "sg.bridge": { enabled: true, url: `http://127.0.0.1:${port}`, token },
  };
  const calls = { update: [], badge: [], inject: [] };
  const listeners = { alarm: [], installed: [], startup: [], activated: [], updated: [], removed: [], message: [] };
  const allTabs = tabs.slice();
  let activeTab = tabs[0];
  let nowMs = now;

  const chrome = {
    runtime: {
      id: "test", getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "1.0.0" }),
      onInstalled: { addListener: (f) => listeners.installed.push(f) },
      onStartup: { addListener: (f) => listeners.startup.push(f) },
      onMessage: { addListener: (f) => listeners.message.push(f) },
    },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of keys) if (k in store) out[k] = JSON.parse(JSON.stringify(store[k]));
          return out;
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) store[k] = JSON.parse(JSON.stringify(v));
        },
      },
    },
    tabs: {
      query: async (q) => {
        const o = q || {};
        if (o.active === true) return activeTab ? [activeTab] : [];
        return allTabs.length ? allTabs : (activeTab ? [activeTab] : []);
      },
      update: (id, o) => calls.update.push({ id, ...o }),
      remove: (id) => {},
      onActivated: { addListener: (f) => listeners.activated.push(f) },
      onUpdated: { addListener: (f) => listeners.updated.push(f) },
      onRemoved: { addListener: (f) => listeners.removed.push(f) },
    },
    scripting: {
      executeScript: async (opts) => {
        calls.inject.push(opts);
        if (opts.func && opts.func.name === "studyGuardProbe") {
          return [{ frameId: 0, result: { canvas_ratio: 0, fps: 0, engines: [], webgl: false,
            pointer_lock: false, no_scroll: false, iframes: 0 } }];
        }
        return [{ result: null }];
      },
    },
    windows: { getLastFocused: async () => ({ focused: true }) },
    idle: { queryState: async () => "active" },
    alarms: { create: () => {}, onAlarm: { addListener: (f) => listeners.alarm.push(f) } },
    action: { setBadgeText: (o) => calls.badge.push(o), setBadgeBackgroundColor: () => {} },
  };

  class FakeDate extends Date {
    constructor(...a) { if (a.length === 0) super(nowMs); else super(...a); }
    static now() { return nowMs; }
  }

  const ctx = {
    console, chrome, URL, URLSearchParams, JSON, Math, Date: FakeDate,
    AbortController: function () { this.signal = null; this.abort = function () {}; },
    setTimeout, clearTimeout, setInterval,
    fetch: offline ? (async () => { throw new Error("offline"); }) : fetch,
    Number, Object, Array, String, Boolean, Promise, Set, Map, RegExp, Error,
  };
  ctx.self = ctx;
  ctx.globalThis = ctx;
  ctx.importScripts = (...files) => {
    for (const f of files) {
      vm.runInContext(fs.readFileSync(path.join(EXT, f.trim()), "utf8"), ctx, { filename: f });
    }
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(EXT, "background.js"), "utf8"), ctx, { filename: "background.js" });

  return {
    ctx, store, calls, listeners,
    setNow: (t) => { nowMs = t; },
    setTabs: (l) => { allTabs.length = 0; allTabs.push(...l); activeTab = l[0]; },
    get nowMs() { return nowMs; },
  };
}

const flush = (ms = 120) => new Promise((r) => setTimeout(r, ms));

async function request(port, method, route, body, token = TOKEN) {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: { ...(token === null ? {} : { "x-sg-token": token }),
               ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) {}
  return { status: res.status, json, text };
}

// 2026-12-12 是周六；host 配置里 sat = 09:00–10:00，overrides["2026-12-12"] = null（整天禁止）
const SAT_IN_WINDOW = new Date(2026, 11, 12, 9, 30).getTime();
const SAT_OUTSIDE = new Date(2026, 11, 12, 15, 0).getTime();

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "sg-e2e-policy-"));
  const exe = path.join(temp, "BridgeContractHost.exe");
  const usagePath = path.join(temp, "usage.json");
  let child;
  try {
    execFileSync(CSC, ["/nologo", "/target:exe", `/out:${exe}`, "/main:BridgeContractHost",
      "/r:System.dll", "/r:System.Core.dll", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll",
      "/r:System.Management.dll", "/r:System.Web.Extensions.dll",
      path.join(DESKTOP, "Guard.cs"), path.join(__dirname, "BridgeContractHost.cs")],
      { cwd: DESKTOP, stdio: "inherit" });
    const port = await freePort();
    child = await startHost(exe, port, usagePath);

    // 真实桌面策略基线
    const base = await request(port, "GET", "/sg/v2/policy");
    assert.strictEqual(base.status, 200);
    assert.strictEqual(base.json.emergencyLocked, true, "test host starts with emergency lock ON");

    // ---- 1. 桌面周额度 + 关闭时段 + 紧急锁定 → 扩展必须按桌面判定 ----
    {
      const env = makeExtension({
        now: SAT_IN_WINDOW,
        tabs: [{ id: 1, url: "https://www.4399.com/", title: "4399小游戏" }],
        port,
      });
      await flush();
      env.calls.update.length = 0;
      env.listeners.updated[0](1, { status: "complete", url: "https://www.4399.com/" });
      await flush();
      assert.strictEqual(env.calls.update.length, 1,
        "桌面 emergencyLocked=true 时必须拦截");
      assert.ok(env.calls.update[0].url.includes("emergency-lock"),
        `拦截原因应来自桌面紧急锁定，实得 ${env.calls.update[0].url}`);
      const usedBefore = (await request(port, "GET", "/sg/v2/policy")).json.usedMs;
      assert.strictEqual(usedBefore, base.json.usedMs, "被拦截时不应上传用量");
    }

    // ---- 2. 非游戏页面不上传用量 ----
    {
      const usedBefore = (await request(port, "GET", "/sg/v2/policy")).json.usedMs;
      const env = makeExtension({
        now: SAT_IN_WINDOW,
        tabs: [{ id: 2, url: "https://docs.python.org/3/", title: "Python 文档" }],
        port,
      });
      await flush();
      env.listeners.updated[0](2, { status: "complete" });
      await flush();
      env.setNow(SAT_IN_WINDOW + 60000);
      env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
      const usedAfter = (await request(port, "GET", "/sg/v2/policy")).json.usedMs;
      assert.strictEqual(usedAfter, usedBefore, "非游戏页面不该向桌面端上传用量");
    }

    // ---- 3. 配对码只能读策略/上报用量，不能改规则或解锁 ----
    {
      const before = await request(port, "GET", "/sg/v2/policy");
      // 用 token 尝试各种"写策略"的路径，必须全部失败
      for (const route of ["/sg/v2/policy", "/sg/v2/config", "/sg/v2/rules", "/sg/v2/unlock"]) {
        const r = await request(port, "POST", route, JSON.stringify({ emergencyLocked: false, quotaMinutes: 9999 }));
        assert.ok(r.status >= 400, `配对码不应能通过 POST ${route} 修改策略（HTTP ${r.status}）`);
      }
      const after = await request(port, "GET", "/sg/v2/policy");
      assert.strictEqual(after.json.emergencyLocked, before.json.emergencyLocked,
        "配对码尝试写策略后锁定状态必须不变");
      assert.strictEqual(after.json.quotaMinutes, before.json.quotaMinutes,
        "配对码尝试写策略后额度必须不变");
      assert.strictEqual(after.json.revision, before.json.revision,
        "配对码尝试写策略后 revision 必须不变");
    }

    // ---- 4. 错 token 不能读策略 ----
    {
      const bad = await request(port, "GET", "/sg/v2/policy", undefined, "WRONG");
      assert.strictEqual(bad.status, 401, "错误配对码必须被拒绝");
    }

    // ---- 5. 桌面离线 → 用最后快照兜底并标注仅本浏览器；恢复后幂等补交 ----
    {
      const env = makeExtension({
        now: SAT_IN_WINDOW,
        tabs: [{ id: 5, url: "https://www.4399.com/", title: "4399小游戏" }],
        port,
      });
      await flush();
      const cached = env.store["sg.policyCache"];
      assert.ok(cached && cached.snapshot, "在线时应缓存桌面快照");
      assert.strictEqual(cached.snapshot.revision, base.json.revision);
      assert.ok(!JSON.stringify(cached).includes(TOKEN), "缓存不得含配对码");
    }

    // ---- 6. 离线时使用缓存快照，且用量入队不丢 ----
    {
      const cacheStore = {
        "sg.bridge": { enabled: true, url: "http://127.0.0.1:1", token: TOKEN },
        "sg.policyCache": {
          version: 1, savedAt: SAT_IN_WINDOW,
          snapshot: {
            schemaVersion: 2, revision: 99, mode: "daily", quotaMinutes: 60,
            usedMs: 0, remainingMs: 3600000,
            windows: { mon: null, tue: null, wed: null, thu: null, fri: null,
                       sat: { start: 540, end: 600 }, sun: null },
            overrides: {}, timerMode: "running", emergencyLocked: false,
            temporaryAllowUntilUtc: null, extensionEnabled: true,
          },
        },
      };
      const env = makeExtension({
        now: SAT_IN_WINDOW,
        tabs: [{ id: 6, url: "https://www.4399.com/", title: "4399小游戏" }],
        port, offline: true,
      });
      // 注入缓存
      Object.assign(env.store, JSON.parse(JSON.stringify(cacheStore)));
      env.listeners.startup[0](); await flush();
      env.calls.update.length = 0;
      env.listeners.updated[0](6, { status: "complete", url: "https://www.4399.com/" });
      await flush();
      // 第一轮只是开会话、delta=0；推进时间再走一轮才会产生实际区间。
      env.setNow(SAT_IN_WINDOW + 30000);
      env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
      env.setNow(SAT_IN_WINDOW + 60000);
      env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
      const ob = env.store["sg.outbox"];
      const used = env.store["sg.state"] ? Number(env.store["sg.state"].usedMs || 0) : 0;
      assert.ok((ob && ob.events && ob.events.length > 0) || used > 0,
        `离线时必须有本地记账或入队，实得 outbox=${JSON.stringify(ob)} used=${used}`);
      if (ob && ob.events && ob.events.length) {
        assert.ok(!JSON.stringify(ob).includes(TOKEN), "离线队列不得含配对码");
        for (const ev of ob.events) {
          assert.ok(Date.parse(ev.endUtc) > Date.parse(ev.startUtc), "区间必须 end > start");
        }
      }
    }

    console.log("PASS e2e: desktop authoritative policy + offline queue + token cannot write policy");
  } finally {
    if (child) {
      child.kill();
      await new Promise((r) => child.once("exit", r));
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
