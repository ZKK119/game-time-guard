// 用打桩的 chrome 环境真实执行 background.js，验证后台通道/拦截动作/计时
// 运行：node tests/extension_background.test.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..", "extension");

function makeEnv() {
  const listeners = { message: [], alarm: [], installed: [], startup: [] };
  const store = new Map();
  const sent = [];
  const tabsUpdate = [];
  const tabsRemove = [];
  const notifications = [];
  const clock = { now: 1_700_000_000_000 };

  let activeTab = { id: 1, url: "https://www.4399.com/", title: "4399" };

  const port = {
    onMessage: { addListener: (f) => (listeners.portMessage = f) },
    onDisconnect: { addListener: (f) => (listeners.portDisconnect = f) },
    postMessage: (obj) => sent.push(obj),
  };

  const chrome = {
    runtime: {
      id: "oleeahioopcbodemmdikcipldhchiggc",
      getManifest: () => ({ version: "3.7.1" }),
      getURL: (p) => "chrome-extension://test/" + p,
      connectNative: () => port,
      onMessage: { addListener: (f) => listeners.message.push(f) },
      onInstalled: { addListener: (f) => listeners.installed.push(f) },
      onStartup: { addListener: (f) => listeners.startup.push(f) },
    },
    action: {
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {},
    },
    storage: {
      local: {
        set: async (obj) => { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
        get: async (keys) => {
          const out = {};
          for (const k of keys) if (store.has(k)) out[k] = store.get(k);
          return out;
        },
      },
    },
    tabs: {
      query: async () => [activeTab],
      update: (id, o) => tabsUpdate.push({ id, ...o }),
      get: (id, cb) => { try { cb(activeTab && activeTab.id === id ? activeTab : null); } catch (_) {} },
      remove: (id) => tabsRemove.push(id),
      onActivated: { addListener: () => {} },
      onUpdated: { addListener: () => {} },
    },
    scripting: {
      executeScript: async () => [{ result: { canvas_ratio: 0.9, fps: 60 } }],
    },
    idle: {
      setDetectionInterval: () => {},
      queryState: async () => "active",
      onStateChanged: { addListener: () => {} },
    },
    windows: { getLastFocused: async () => ({ focused: true }) },
    alarms: {
      create: (...a) => notifications.push(a),
      onAlarm: { addListener: (f) => listeners.alarm.push(f) },
    },
  };

  const ctx = {
    console,
    chrome,
    Date: { now: () => clock.now },
    setInterval: () => 0,
    setTimeout: (fn) => { fn(); return 0; },
    clearTimeout: () => {},
    URL, URLSearchParams, Math, JSON, Boolean, Object, Array, String, Number,
  };
  ctx.self = ctx;
  ctx.globalThis = ctx;
  ctx.importScripts = (...files) => {
    for (const f of files) {
      vm.runInContext(fs.readFileSync(path.join(ROOT, f), "utf8"), ctx, { filename: f });
    }
  };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "background.js"), "utf8"), ctx,
                  { filename: "background.js" });

  return {
    ctx, listeners, store, sent, tabsUpdate, tabsRemove, notifications, clock,
    setActive(tab) { activeTab = tab; },
    hostMessage(msg) { listeners.portMessage && listeners.portMessage(msg); },
    async flush() { await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r)); },
    sendRuntimeMessage(msg) {
      return new Promise((resolve) => {
        let answered = false;
        const sendResponse = (v) => { answered = true; resolve(v); };
        for (const f of listeners.message) f(msg, {}, sendResponse);
        setTimeout(() => { if (!answered) resolve({ __noReply: true }); }, 5);
      });
    },
  };
}

const results = [];
async function it(name, fn) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

(async () => {
  await it("启动即 connectNative 并发送 hello", async () => {
    const env = makeEnv();
    await env.flush();
    assert.ok(env.sent.some((m) => m.type === "hello"), "没有发 hello");
  });

  await it("hello 回复会写入 play 状态", async () => {
    const env = makeEnv();
    await env.flush();
    env.hostMessage({ type: "hello", mode: "enforce", state: "idle",
                      blockMode: "page", dailyGameMinutes: 60,
                      playSeconds: 15, quotaMet: false });
    await env.flush();
    assert.strictEqual(env.store.get("playSeconds"), 15);
    assert.strictEqual(env.store.get("playGoalMinutes"), 60);
    assert.strictEqual(env.store.get("quotaMet"), false);
  });

  await it("admin-login 会转发 verifySecret 并把结果回传", async () => {
    const env = makeEnv();
    await env.flush();
    const p = env.sendRuntimeMessage({ type: "admin-login", secret: "hunter22" });
    await env.flush();
    const fwd = env.sent.find((m) => m.type === "verifySecret");
    assert.ok(fwd && fwd.secret === "hunter22" && fwd.reqId, "未转发 verifySecret");
    env.hostMessage({ type: "verify", reqId: fwd.reqId, ok: true });
    const reply = await p;
    assert.strictEqual(reply.ok, true);
  });

  await it("admin-login 口令错误回 ok:false", async () => {
    const env = makeEnv();
    await env.flush();
    const p = env.sendRuntimeMessage({ type: "admin-login", secret: "x" });
    await env.flush();
    const fwd = env.sent.find((m) => m.type === "verifySecret");
    env.hostMessage({ type: "verify", reqId: fwd.reqId, ok: false, reason: "bad-secret" });
    const reply = await p;
    assert.strictEqual(reply.ok, false);
    assert.strictEqual(reply.reason, "bad-secret");
  });

  await it("admin-request 透传 op 与 payload", async () => {
    const env = makeEnv();
    await env.flush();
    const p = env.sendRuntimeMessage({
      type: "admin-request", op: "setConfig",
      payload: { patch: { dailyGameMinutes: 0 } },
    });
    await env.flush();
    const fwd = env.sent.find((m) => m.type === "setConfig");
    assert.ok(fwd && fwd.patch.dailyGameMinutes === 0, "未转发 setConfig");
    env.hostMessage({ type: "config", reqId: fwd.reqId, dailyGameMinutes: 0 });
    const reply = await p;
    assert.strictEqual(reply.ok, true);
    assert.strictEqual(reply.data.dailyGameMinutes, 0);
  });

  await it("config-error 会被判定为失败", async () => {
    const env = makeEnv();
    await env.flush();
    const p = env.sendRuntimeMessage({
      type: "admin-request", op: "setConfig", payload: { patch: {} },
    });
    await env.flush();
    const fwd = env.sent.find((m) => m.type === "setConfig");
    env.hostMessage({ type: "config-error", reqId: fwd.reqId, errors: ["bad"] });
    const reply = await p;
    assert.strictEqual(reply.ok, false);
    assert.deepStrictEqual(reply.data.errors, ["bad"]);
  });

  await it("block: blank -> about:blank", async () => {
    const env = makeEnv();
    await env.flush();
    env.hostMessage({ type: "block", tabId: 1, action: "blank" });
    assert.strictEqual(env.tabsUpdate[0].url, "about:blank");
  });

  await it("block: close -> 关闭标签", async () => {
    const env = makeEnv();
    await env.flush();
    env.hostMessage({ type: "block", tabId: 7, action: "close" });
    assert.deepStrictEqual(env.tabsRemove, [7]);
  });

  await it("block: page -> 跳到策略页并带 host/count", async () => {
    const env = makeEnv();
    await env.flush();
    // 先让扩展记住这个 tab 的 URL
    env.hostMessage({ type: "verdict", tabId: 1, decision: "allow" });
    env.hostMessage({ type: "block", tabId: 1, action: "page", reason: "domain", count: 3 });
    const nav = env.tabsUpdate[0];
    assert.ok(nav.url.startsWith("chrome-extension://test/blocked.html"), nav.url);
    assert.ok(nav.url.includes("host=www.4399.com"), nav.url);
    assert.ok(nav.url.includes("count=3"), nav.url);
    assert.strictEqual(env.store.get("lastBlock").count, 3);
  });

  await it("verdict allow 之后，alarm 每 30 秒累计 playTick", async () => {
    const env = makeEnv();
    await env.flush();
    env.hostMessage({ type: "hello", dailyGameMinutes: 60, playSeconds: 0,
                      quotaMet: false, blockMode: "page" });
    env.hostMessage({ type: "verdict", tabId: 1, decision: "allow" });
    const alarm = env.listeners.alarm[0];
    assert.ok(alarm, "没有注册 alarms 监听");

    alarm({ name: "sg-tick" });          // 第一次：只记录时间戳
    await env.flush();
    env.clock.now += 30000;              // 30 秒后
    alarm({ name: "sg-tick" });
    await env.flush();
    const ticks = env.sent.filter((m) => m.type === "playTick");
    assert.strictEqual(ticks.length, 1, "应该只上报一次");
    assert.strictEqual(ticks[0].seconds, 30);
  });

  await it("窗口不在前台时不累计", async () => {
    const env = makeEnv();
    await env.flush();
    env.hostMessage({ type: "hello", dailyGameMinutes: 60, quotaMet: false });
    env.hostMessage({ type: "verdict", tabId: 1, decision: "allow" });
    env.ctx.chrome.windows.getLastFocused = async () => ({ focused: false });
    const alarm = env.listeners.alarm[0];
    alarm({ name: "sg-tick" });
    await env.flush();
    env.clock.now += 30000;
    alarm({ name: "sg-tick" });
    await env.flush();
    assert.strictEqual(env.sent.filter((m) => m.type === "playTick").length, 0);
  });

  await it("额度已用完时不再计时", async () => {
    const env = makeEnv();
    await env.flush();
    env.hostMessage({ type: "hello", dailyGameMinutes: 60, quotaMet: true });
    env.hostMessage({ type: "verdict", tabId: 1, decision: "allow" });
    const alarm = env.listeners.alarm[0];
    alarm({ name: "sg-tick" });
    await env.flush();
    env.clock.now += 30000;
    alarm({ name: "sg-tick" });
    await env.flush();
    assert.strictEqual(env.sent.filter((m) => m.type === "playTick").length, 0);
  });

  await it("页面跳走后不再计时", async () => {
    const env = makeEnv();
    await env.flush();
    env.hostMessage({ type: "hello", dailyGameMinutes: 60, quotaMet: false });
    env.hostMessage({ type: "verdict", tabId: 1, decision: "allow" });
    env.setActive({ id: 1, url: "https://www.4399.com/other", title: "x" });
    const alarm = env.listeners.alarm[0];
    alarm({ name: "sg-tick" });
    await env.flush();
    env.clock.now += 30000;
    alarm({ name: "sg-tick" });
    await env.flush();
    assert.strictEqual(env.sent.filter((m) => m.type === "playTick").length, 0);
  });

  let failed = 0;
  for (const [ok, name, msg] of results) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
    if (!ok) failed += 1;
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
