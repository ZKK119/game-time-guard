// 打桩 chrome 环境真实执行 background.js：验证「4399 → 跳拦截页」的完整判定
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..", "extension");

function makeEnv({ now = new Date(2026, 11, 4, 22, 10).getTime(),
                   tab = { id: 1, url: "https://www.4399.com/", title: "4399小游戏" } } = {}) {
  const store = {};
  const calls = { update: [], badge: [], remove: [], inject: [] };
  const listeners = { alarm: [], installed: [], startup: [], activated: [], updated: [], removed: [] };
  let activeTab = tab;

  const chrome = {
    runtime: {
      id: "test",
      getURL: (p) => "chrome-extension://test/" + p,
      getManifest: () => ({ version: "1.0.0" }),
      onInstalled: { addListener: (f) => listeners.installed.push(f) },
      onStartup: { addListener: (f) => listeners.startup.push(f) },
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
      query: async () => [activeTab],
      update: (id, o) => calls.update.push({ id, ...o }),
      remove: (id) => calls.remove.push(id),
      onActivated: { addListener: (f) => listeners.activated.push(f) },
      onUpdated: { addListener: (f) => listeners.updated.push(f) },
      onRemoved: { addListener: (f) => listeners.removed.push(f) },
    },
    scripting: {
      executeScript: async (opts) => { calls.inject.push(opts); return [{ result: null }]; },
    },
    windows: { getLastFocused: async () => ({ focused: true }) },
    idle: { queryState: async () => "active" },
    alarms: {
      create: () => {},
      onAlarm: { addListener: (f) => listeners.alarm.push(f) },
    },
    action: {
      setBadgeText: (o) => calls.badge.push(o),
      setBadgeBackgroundColor: () => {},
    },
  };

  let nowMs = now;
  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(nowMs); else super(...args); }
    static now() { return nowMs; }
  }
  const ctx = {
    console, chrome, URL, URLSearchParams, JSON, Math, Date: FakeDate,
    Number, Object, Array, String, Boolean, Promise,
    setTimeout, clearTimeout, setInterval,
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
    ctx, store, calls, listeners,
    setActive(t) { activeTab = t; },
    setNow(t) { nowMs = t; },
    get nowMs() { return nowMs; },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

const results = [];
async function it(name, fn) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

(async () => {
  await it("加载后台时写入默认规则与状态", async () => {
    const env = makeEnv();
    await flush();
    assert.ok(env.store["sg.rules"], "没有 sg.rules");
    assert.ok(env.store["sg.state"], "没有 sg.state");
    assert.strictEqual(env.store["sg.rules"].dailyMinutes, 60);
  });

  await it("周五 22:10 打开 4399 → 跳拦截页（不在开放时段）", async () => {
    const env = makeEnv();
    await flush();
    env.calls.update.length = 0;
    assert.ok(env.listeners.updated.length, "没有注册 tabs.onUpdated");
    env.listeners.updated[0](1, { status: "complete" });
    await flush();
    assert.strictEqual(env.calls.update.length, 1, "没有触发跳转");
    const url = env.calls.update[0].url;
    assert.ok(url.includes("/pages/block.html"), url);
    assert.ok(url.includes("host=www.4399.com"), url);
    assert.ok(url.includes("reason=outside-window"), url);
  });

  await it("周六 10:00 打开 4399 → 放行并开始计时", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.calls.update.length = 0;
    env.listeners.updated[0](1, { status: "complete" });
    await flush();
    assert.strictEqual(env.calls.update.length, 0, "不该跳转");
    const st = env.store["sg.state"];
    assert.ok(st.current && st.current.domain === "www.4399.com", "没有开始会话");
  });

  await it("普通网站不拦截", async () => {
    const env = makeEnv();
    await flush();
    env.calls.update.length = 0;
    env.setActive({ id: 2, url: "https://docs.python.org/3/", title: "Python 文档" });
    env.listeners.updated[0](2, { status: "complete" });
    await flush();
    assert.strictEqual(env.calls.update.length, 0);
  });

  await it("额度为 0（全天禁止）→ 即使在开放时段也拦", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.calls.update.length = 0;
    env.store["sg.rules"].dailyMinutes = 0;
    env.listeners.updated[0](1, { status: "complete" });
    await flush();
    assert.strictEqual(env.calls.update.length, 1, "额度 0 应该拦");
    assert.ok(env.calls.update[0].url.includes("reason=quota-exhausted"));
  });

  await it("已在拦截页时不重复跳转（防循环）", async () => {
    const env = makeEnv({ tab: { id: 1, url: "chrome-extension://test/pages/block.html?host=x", title: "" } });
    await flush();
    env.calls.update.length = 0;
    env.listeners.updated[0](1, { status: "complete" });
    await flush();
    assert.strictEqual(env.calls.update.length, 0, "拦截页里不该再跳");
  });

  await it("会话归档：离开游戏页后写入「哪天/哪个网页/多久」", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();                                   // 启动 tick 开始会话
    env.setNow(env.nowMs + 60 * 1000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();          // 累加 1 分钟
    env.setNow(env.nowMs + 60 * 1000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();          // 再累加 1 分钟
    env.setActive({ id: 2, url: "https://docs.python.org/3/", title: "Python 文档" });
    env.listeners.updated[0](2, { status: "complete" }); await flush();

    const rec = env.store["sg.records"];
    assert.ok(rec, "没有写入记录");
    const day = Object.keys(rec)[0];
    assert.strictEqual(day, "2026-12-05");
    assert.ok(rec[day].byHost["www.4399.com"] >= 119000,
              "4399 时长不对：" + JSON.stringify(rec[day].byHost));
    assert.ok(rec[day].sessions.length >= 1);
  });

  await it("玩满 10 分钟 → 页面上弹一次提醒，同一档不重复", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.state"].usedMs = 9 * 60 * 1000;
    env.store["sg.state"].lastTickAt = env.nowMs - 60 * 1000;
    env.calls.inject.length = 0;

    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const toasts = () => env.calls.inject.filter((c) => c.func && c.func.name === "toastInPage");
    assert.strictEqual(toasts().length, 1, "应提醒一次");
    assert.ok(toasts()[0].args[0].includes("已玩 10 分钟"), toasts()[0].args[0]);

    env.setNow(env.nowMs + 30 * 1000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    assert.strictEqual(toasts().length, 1, "同一档重复提醒了");
  });

  await it("关掉提醒后不再弹", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.rules"].alertEnabled = false;
    env.store["sg.state"].usedMs = 9 * 60 * 1000;
    env.store["sg.state"].lastTickAt = env.nowMs - 60 * 1000;
    env.calls.inject.length = 0;
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    assert.strictEqual(env.calls.inject.filter((c) => c.func && c.func.name === "toastInPage").length, 0);
  });

  await it("提醒间隔可改：设成 20 分钟后 10 分钟不提醒", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.rules"].alertMinutes = 20;
    env.store["sg.state"].usedMs = 9 * 60 * 1000;
    env.store["sg.state"].lastTickAt = env.nowMs - 60 * 1000;
    env.calls.inject.length = 0;
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    assert.strictEqual(env.calls.inject.filter((c) => c.func && c.func.name === "toastInPage").length, 0,
                       "20 分钟档不该在 10 分钟时提醒");
  });

  await it("名单里的站点不注入采样脚本（省 CPU）", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();                                   // 启动 tick
    env.calls.inject.length = 0;
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    assert.strictEqual(env.calls.inject.length, 0, "4399 在名单里，不该注入脚本");
    const st = env.store["sg.state"];
    assert.ok(st.current && st.current.domain === "www.4399.com", "没有会话");
  });

  await it("陌生站点只采样一次，之后复用缓存", async () => {
    const env = makeEnv({
      now: new Date(2026, 11, 5, 10, 0).getTime(),
      tab: { id: 3, url: "https://example.org/", title: "示例页" },
    });
    await flush();
    const first = env.calls.inject.length;
    assert.strictEqual(first, 1, "启动时采一次");
    env.setNow(env.nowMs + 30000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    env.setNow(env.nowMs + 30000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    assert.strictEqual(env.calls.inject.length, 1, "30 秒后不该重复采样");
  });

  await it("浏览非游戏页时不写存储（几乎零 IO）", async () => {
    const env = makeEnv({
      now: new Date(2026, 11, 5, 10, 0).getTime(),
      tab: { id: 4, url: "https://docs.python.org/3/", title: "Python 文档" },
    });
    await flush();
    let writes = 0;
    const rawSet = env.ctx.chrome.storage.local.set;
    env.ctx.chrome.storage.local.set = async (obj) => { writes += 1; return rawSet(obj); };
    env.setNow(env.nowMs + 30000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    env.setNow(env.nowMs + 30000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    assert.strictEqual(writes, 0, "没有会话变化不该写盘，实际写了 " + writes + " 次");
  });

  await it("事件触发的 tick 有 2 秒节流", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    const before = env.calls.inject.length;
    env.listeners.updated[0](1, { status: "complete" }); await flush();
    env.listeners.updated[0](1, { status: "complete" }); await flush();   // 同一时刻，应被节流
    const after = env.calls.inject.length;
    assert.ok(after - before <= 1, "节流失效，注入了 " + (after - before) + " 次");
  });

  let failed = 0;
  for (const [ok, name, msg] of results) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
    if (!ok) failed += 1;
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
