// 打桩 chrome 环境真实执行 background.js：验证「4399 → 跳拦截页」的完整判定
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..", "extension");

function makeEnv({ now = new Date(2026, 11, 4, 22, 10).getTime(),
                   tab = { id: 1, url: "https://www.4399.com/", title: "4399小游戏" },
                   bridge = null, fetchImpl = null, mobileClientId = null } = {}) {
  const store = {};
  if (bridge) store["sg.bridge"] = bridge;
  if (mobileClientId) store["sg.mobileClientId"] = mobileClientId;
  const calls = { update: [], badge: [], remove: [], inject: [] };
  const listeners = { alarm: [], installed: [], startup: [], activated: [], updated: [], removed: [], message: [] };
  let activeTab = tab;
  let allTabs = [];   // 多标签场景：显式设置，缺省时退化为只有 activeTab

  const chrome = {
    runtime: {
      id: "test",
      getURL: (p) => "chrome-extension://test/" + p,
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
        // 活动标签查询 vs 全量标签查询（Task 9 多标签扫描）
        if (o.active === true) return activeTab ? [activeTab] : [];
        return allTabs.length ? allTabs : (activeTab ? [activeTab] : []);
      },
      update: (id, o) => calls.update.push({ id, ...o }),
      remove: (id) => calls.remove.push(id),
      onActivated: { addListener: (f) => listeners.activated.push(f) },
      onUpdated: { addListener: (f) => listeners.updated.push(f) },
      onRemoved: { addListener: (f) => listeners.removed.push(f) },
    },
    scripting: {
      executeScript: async (opts) => {
        calls.inject.push(opts);
        if (opts.func && opts.func.name === "studyGuardProbe") {
          // 默认当成「普通文字页」：没有 canvas、没有 iframe
          return [{ frameId: 0, result: { canvas_ratio: 0, fps: 0, engines: [], webgl: false,
                                          pointer_lock: false, no_scroll: false, iframes: 0 } }];
        }
        return [{ result: null }];
      },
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
    fetch: fetchImpl || undefined,
    AbortController: function () { this.signal = null; this.abort = function () {}; },
    setTimeout, clearTimeout,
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
    setTabs(list) { allTabs = list; },
    setNow(t) { nowMs = t; },
    get nowMs() { return nowMs; },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 20));
const probes = (env) => env.calls.inject.filter((c) => c.func && c.func.name === "studyGuardProbe");
const huds = (env) => env.calls.inject.filter((c) => c.func && c.func.name === "renderHud");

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

  await it("游戏页常驻显示「已玩 / 剩余」（默认右上角，不是弹窗）", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.state"].usedMs = 12 * 60 * 1000;
    env.store["sg.state"].lastTickAt = env.nowMs - 30 * 1000;
    env.calls.inject.length = 0;
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();

    const list = huds(env);
    assert.strictEqual(list.length, 1, "应注入一次 HUD");
    const payload = list[0].args[0];
    assert.strictEqual(payload.corner, "tr", "默认应该是右上角");
    assert.strictEqual(payload.scale, 1);
    assert.ok(payload.usedMs >= 12 * 60000, "已玩时长不对：" + payload.usedMs);
    assert.ok(payload.leftMs > 47 * 60000 && payload.leftMs <= 48 * 60000,
              "剩余时长不对：" + payload.leftMs);
    assert.strictEqual(payload.quotaMs, 60 * 60000);
    assert.strictEqual(env.calls.inject.filter((c) => c.func.name === "toastInPage").length, 0,
                       "不该再有定时弹窗");
  });

  await it("角标位置可切到左上角、大小可缩放", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.rules"].hudCorner = "tl";
    env.store["sg.rules"].hudScale = 1.4;
    env.calls.inject.length = 0;
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const payload = huds(env)[0].args[0];
    assert.strictEqual(payload.corner, "tl");
    assert.strictEqual(payload.scale, 1.4);
  });

  await it("开始提示的位置/大小/时长可配置", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.rules"].noticePos = "top";
    env.store["sg.rules"].noticeScale = 1.25;
    env.store["sg.rules"].noticeSeconds = 15;
    // 重新开始一个会话才会触发开场提示
    env.store["sg.state"].current = null;
    env.calls.inject.length = 0;
    env.setNow(env.nowMs + 1000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const notice = env.calls.inject.filter((c) => c.func && c.func.name === "showGuardNotice")[0];
    assert.ok(notice, "没有弹开场提示");
    assert.strictEqual(notice.args[0].pos, "top");
    assert.strictEqual(notice.args[0].scale, 1.25);
    assert.strictEqual(notice.args[0].holdMs, 15000);
  });

  await it("关掉页面显示后不注入", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.rules"].hudEnabled = false;
    env.calls.inject.length = 0;
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    assert.strictEqual(huds(env).length, 0);
  });

  await it("名单里的站点不注入采样脚本（省 CPU）", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.calls.inject.length = 0;
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    assert.strictEqual(probes(env).length, 0, "4399 在名单里，不该注入采样脚本");
    const st = env.store["sg.state"];
    assert.ok(st.current && st.current.domain === "www.4399.com", "没有会话");
  });

  await it("陌生站点只采样一次，之后复用缓存", async () => {
    const env = makeEnv({
      now: new Date(2026, 11, 5, 10, 0).getTime(),
      tab: { id: 3, url: "https://example.org/", title: "示例页" },
    });
    await flush();
    assert.strictEqual(probes(env).length, 1, "启动时采一次");
    env.setNow(env.nowMs + 30000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    env.setNow(env.nowMs + 30000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    assert.strictEqual(probes(env).length, 1, "30 秒后不该重复采样");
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
    const before = huds(env).length;
    env.listeners.updated[0](1, { status: "complete" }); await flush();
    env.listeners.updated[0](1, { status: "complete" }); await flush();
    const after = huds(env).length;
    assert.ok(after - before <= 1, "节流失效，注入了 " + (after - before) + " 次");
  });

  await it("跨域 iframe 里的游戏也能认出来（原来只采顶层页面，score=0）", async () => {
    const env = makeEnv({
      now: new Date(2026, 11, 5, 10, 0).getTime(),
      tab: { id: 9, url: "https://someemu.test/play/vice-city", title: "Play GTA Vice City Online" },
    });
    env.ctx.chrome.scripting.executeScript = async (opts) => {
      env.calls.inject.push(opts);
      if (opts.func && opts.func.name === "studyGuardProbe" && opts.target.allFrames) {
        return [
          { frameId: 0, result: { canvas_ratio: 0, fps: 0, engines: [], webgl: false,
                                  pointer_lock: false, no_scroll: false } },
          { frameId: 3, result: { canvas_ratio: 1, fps: 60, engines: ["Emscripten"], webgl: true,
                                  pointer_lock: false, no_scroll: true } },
        ];
      }
      return [{ result: null }];
    };
    await flush();
    const st = env.store["sg.state"];
    assert.ok(st.current && st.current.domain === "someemu.test",
              "iframe 里的游戏没被认出来");
    assert.strictEqual(probes(env)[0].target.allFrames, true, "采样应覆盖所有 frame");
  });

  await it("开始玩时显示大提示（含未成年/健康游戏保护文案）", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    const notices = env.calls.inject.filter((c) => c.func && c.func.name === "showGuardNotice");
    assert.strictEqual(notices.length, 1, "开始时应有提示");
    const payload = notices[0].args[0];
    assert.ok(payload.text.includes("未成年"), payload.text);
    assert.ok(payload.text.includes("健康游戏保护"), payload.text);
    assert.strictEqual(payload.holdMs, 8000, "默认显示 8 秒");
  });

  await it("已经在玩时不再重复弹提示", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.calls.inject.length = 0;
    env.setNow(env.nowMs + 30000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const notices = env.calls.inject.filter((c) => c.func && c.func.name === "showGuardNotice");
    assert.strictEqual(notices.length, 0, "中途不该重复弹提示");
  });

  await it("额度用完：打开游戏页立刻拦（loading 事件就判，不等 30 秒）", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.state"].usedMs = 60 * 60 * 1000;      // 额度用光
    env.calls.update.length = 0;
    env.listeners.updated[0](5, { status: "loading", url: "https://www.4399.com/" });
    await flush();
    assert.strictEqual(env.calls.update.length, 1, "打开页面时没有立即拦截");
    assert.ok(env.calls.update[0].url.includes("reason=quota-exhausted"), env.calls.update[0].url);
  });

  await it("同一次导航的重复事件不重复跳转", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.state"].usedMs = 60 * 60 * 1000;
    env.calls.update.length = 0;
    const info = { status: "complete", url: "https://www.4399.com/" };
    env.listeners.updated[0](5, info); await flush();
    env.listeners.updated[0](5, info); await flush();
    assert.strictEqual(env.calls.update.length, 1, "重复事件重复跳转了");
  });

  await it("文案占位符会替换成实际值", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.rules"].noticeTitle = "自定义标题";
    env.store["sg.rules"].noticeText = "本站 {host} 已被限制";
    env.store["sg.rules"].noticeSub = "{used} / {left}";
    env.store["sg.state"].current = null;
    env.calls.inject.length = 0;
    env.setNow(env.nowMs + 1000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const notice = env.calls.inject.filter((c) => c.func && c.func.name === "showGuardNotice")[0];
    assert.ok(notice, "没有弹提示");
    const payload = notice.args[0];
    assert.strictEqual(payload.title, "自定义标题");
    assert.strictEqual(payload.text, "本站 www.4399.com 已被限制");
    assert.ok(/^00:00 \/ (1:00:00|59:5\d)$/.test(payload.sub), payload.sub);
  });

  await it("角标小字也来自配置", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.rules"].hudHint = "家长看着你哦";
    env.store["sg.rules"].hudHintDanger = "快没了";
    env.calls.inject.length = 0;
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const hud = env.calls.inject.filter((c) => c.func && c.func.name === "renderHud")[0];
    assert.strictEqual(hud.args[0].hint, "家长看着你哦");
    assert.strictEqual(hud.args[0].hintDanger, "快没了");
  });

  await it("文案留空时原样传下去（由渲染层隐藏）", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.rules"].noticeTitle = "";
    env.store["sg.rules"].noticeText = "  ";
    env.store["sg.state"].current = null;
    env.calls.inject.length = 0;
    env.setNow(env.nowMs + 1000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const notice = env.calls.inject.filter((c) => c.func && c.func.name === "showGuardNotice")[0];
    assert.ok(notice, "提示应该还在（第三行还有内容）");
    assert.strictEqual(notice.args[0].title, "");
    assert.strictEqual(notice.args[0].text, "  ");
  });

  await it("页面点击会立刻判定（点一下才开始的游戏）", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime() });
    await flush();
    env.store["sg.state"].usedMs = 60 * 60 * 1000;
    env.calls.update.length = 0;
    assert.ok(env.listeners.message.length, "没有注册 onMessage");
    env.listeners.message[0]({ type: "sg-input" });
    await flush();
    assert.strictEqual(env.calls.update.length, 1, "点击后没有立刻判定");
  });

  await it("共享账本没额度 → 即使本地还有也拦", async () => {
    const env = makeEnv({
      now: new Date(2026, 11, 5, 10, 0).getTime(),
      bridge: { enabled: true, url: "http://127.0.0.1:17866", token: "T" },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ ok: true, remainingMs: 0, extensionEnabled: true, mode: "daily" }),
      }),
    });
    await flush();
    env.calls.update.length = 0;
    env.listeners.updated[0](1, { status: "complete", url: "https://www.4399.com/" });
    await flush();
    assert.strictEqual(env.calls.update.length, 1, "共享额度为 0 时应该拦");
    assert.ok(env.calls.update[0].url.includes("quota-exhausted"), env.calls.update[0].url);
  });

  await it("桌面端关掉插件 → 不拦也不计时", async () => {
    const env = makeEnv({
      now: new Date(2026, 11, 5, 10, 0).getTime(),
      bridge: { enabled: true, url: "http://127.0.0.1:17866", token: "T" },
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ ok: true, remainingMs: 999999, extensionEnabled: false, mode: "daily" }),
      }),
    });
    await flush();
    env.calls.update.length = 0;
    env.listeners.updated[0](1, { status: "complete", url: "https://www.4399.com/" });
    await flush();
    assert.strictEqual(env.calls.update.length, 0, "插件被关掉后不该拦");
    assert.strictEqual(env.store["sg.state"].current, null, "不该开始计时");
  });

  await it("桌面桥接每次 tick 上报网页活动并轮询手机命令", async () => {
    const mobileRequests = [];
    const env = makeEnv({
      now: new Date(2026, 11, 5, 10, 0).getTime(),
      bridge: { enabled: true, url: "http://127.0.0.1:17866", token: "T" },
      mobileClientId: "b-19a00000000-12345678",
      fetchImpl: async (url, init) => {
        mobileRequests.push({ url: String(url), init: init || {} });
        return { ok: true, json: async () => ({ ok: true, remainingMs: 3600000, extensionEnabled: true, commands: [] }) };
      },
    });
    await flush();
    assert.ok(mobileRequests.some((r) => r.url.endsWith("/sg/v2/activity")), "activity route not called");
    assert.ok(mobileRequests.some((r) => r.url.endsWith("/sg/v2/mobile-commands")), "command poll route not called");
    const activityRequest = mobileRequests.find((r) => r.url.endsWith("/sg/v2/activity"));
    const commandRequest = mobileRequests.find((r) => r.url.endsWith("/sg/v2/mobile-commands"));
    assert.ok(activityRequest.init.headers["X-SG-Client-ID"], "activity must send client identity header");
    assert.ok(commandRequest.init.headers["X-SG-Client-ID"], "command poll must send client identity header");
    assert.ok(activityRequest.init.headers["X-SG-Client-ID"].length >= 24, "client identity must satisfy desktop bridge length contract");
    assert.notStrictEqual(activityRequest.init.headers["X-SG-Client-ID"], "b-19a00000000-12345678", "legacy short IDs must be regenerated");
    assert.strictEqual(env.store["sg.mobileClientId"], activityRequest.init.headers["X-SG-Client-ID"], "regenerated identity must be persisted");
  });

  await it("桌面策略例外日期按本地日期命中午夜后的窗口", async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = "Asia/Shanghai";
    try {
      const now = new Date(2026, 11, 5, 0, 30).getTime();
      const local = new Date(now);
      const localKey = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, "0")}-${String(local.getDate()).padStart(2, "0")}`;
      const decision = { decision: "ALLOW", reason: "local", remainingMs: 60000 };
      const env = makeEnv();
      env.ctx.applyDesktopPolicy(decision, {
        source: "desktop", offline: false,
        snapshot: {
          revision: 1, remainingMs: 60000, emergencyLocked: false, temporaryAllowUntilUtc: null,
          windows: { sun: null, mon: null, tue: null, wed: null, thu: null, fri: null, sat: null },
          overrides: { [localKey]: { start: 0, end: 60 } },
        },
      }, now);
      assert.strictEqual(decision.decision, "ALLOW");
      assert.strictEqual(decision.reason, "local");
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });

  await it("桌面端没开（fetch 失败）→ 退回本地计时", async () => {
    const env = makeEnv({
      now: new Date(2026, 11, 5, 10, 0).getTime(),
      bridge: { enabled: true, url: "http://127.0.0.1:17866", token: "T" },
      fetchImpl: async () => { throw new Error("offline"); },
    });
    await flush();
    const st = env.store["sg.state"];
    assert.ok(st.current && st.current.domain === "www.4399.com", "应该仍然正常计时");
  });

  await it("两个游戏标签同时开着：都计时且重叠只算一份", async () => {
    const base = new Date(2026, 11, 5, 10, 0).getTime();
    const g1 = { id: 11, url: "https://www.4399.com/", title: "4399小游戏" };
    const g2 = { id: 12, url: "https://www.7k7k.com/", title: "7k7k小游戏" };
    const env = makeEnv({ now: base, tab: g1 });
    await flush();
    // 第二个游戏标签出现（仍在同一前台窗口里）
    env.setTabs([g1, g2]);
    env.setNow(base + 20000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const ws = env.store["sg.workSessions"];
    assert.ok(ws && ws.sessions, "应有多标签会话状态");
    const tabIds = Object.keys(ws.sessions).map(Number).sort((a, b) => a - b);
    assert.deepStrictEqual(tabIds, [11, 12], `两个游戏标签都应被跟踪，实得 ${tabIds}`);
  });

  await it("只有一个游戏标签时另一个关闭不影响计时", async () => {
    const base = new Date(2026, 11, 5, 10, 0).getTime();
    const g1 = { id: 21, url: "https://www.4399.com/", title: "4399小游戏" };
    const g2 = { id: 22, url: "https://www.7k7k.com/", title: "7k7k小游戏" };
    const env = makeEnv({ now: base, tab: g1 });
    await flush();
    env.setTabs([g1, g2]);
    env.setNow(base + 20000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    // 关掉第一个，只剩第二个
    env.setTabs([g2]);
    env.setActive(g2);
    env.listeners.removed[0](21);
    env.setNow(base + 40000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const ws = env.store["sg.workSessions"];
    const ids = Object.keys(ws.sessions).map(Number);
    assert.deepStrictEqual(ids, [22], `只应剩标签 22，实得 ${ids}`);
  });

  await it("桌面 V2 策略优先：桌面说时段关闭 → 即使本地默认放行也拦", async () => {
    const nowMs = new Date(2026, 11, 5, 10, 0).getTime();   // 周六 10:00（本地规则通常放行）
    const v2 = {
      schemaVersion: 2, revision: 21, mode: "daily", quotaMinutes: 60,
      usedMs: 0, remainingMs: 3600000,
      windows: { mon: null, tue: null, wed: null, thu: null, fri: null,
                 sat: { start: 1200, end: 1300 }, sun: null },
      overrides: {}, timerMode: "running", emergencyLocked: false,
      temporaryAllowUntilUtc: null, extensionEnabled: true,
    };
    const env = makeEnv({
      now: nowMs,
      bridge: { enabled: true, url: "http://127.0.0.1:17866", token: "T" },
      fetchImpl: async (url) => {
        if (String(url).includes("/sg/v2/policy")) {
          return { ok: true, json: async () => v2 };
        }
        return { ok: true, json: async () => ({ ok: true, remainingMs: 3600000, extensionEnabled: true }) };
      },
    });
    await flush();
    env.calls.update.length = 0;
    env.listeners.updated[0](1, { status: "complete", url: "https://www.4399.com/" });
    await flush();
    assert.strictEqual(env.calls.update.length, 1, "桌面策略说时段关闭，必须拦");
    assert.ok(env.calls.update[0].url.includes("outside-window"), env.calls.update[0].url);
  });

  await it("桌面策略紧急锁定 → 拦并标注 emergency-lock", async () => {
    const nowMs = new Date(2026, 11, 5, 10, 0).getTime();
    const v2 = {
      schemaVersion: 2, revision: 22, mode: "daily", quotaMinutes: 60,
      usedMs: 0, remainingMs: 3600000,
      windows: { mon: null, tue: null, wed: null, thu: null, fri: null,
                 sat: { start: 0, end: 1440 }, sun: null },
      overrides: {}, timerMode: "running", emergencyLocked: true,
      temporaryAllowUntilUtc: null, extensionEnabled: true,
    };
    const env = makeEnv({
      now: nowMs,
      bridge: { enabled: true, url: "http://127.0.0.1:17866", token: "T" },
      fetchImpl: async (url) => String(url).includes("/sg/v2/policy")
        ? { ok: true, json: async () => v2 }
        : { ok: true, json: async () => ({ ok: true, remainingMs: 3600000, extensionEnabled: true }) },
    });
    await flush();
    env.calls.update.length = 0;
    env.listeners.updated[0](1, { status: "complete", url: "https://www.4399.com/" });
    await flush();
    assert.strictEqual(env.calls.update.length, 1, "紧急锁定必须拦");
    assert.ok(env.calls.update[0].url.includes("emergency-lock"), env.calls.update[0].url);
  });

  await it("桌面在线时把快照缓存下来（重启后离线也能用）", async () => {
    const nowMs = new Date(2026, 11, 5, 10, 0).getTime();
    const v2 = {
      schemaVersion: 2, revision: 31, mode: "weekly", quotaMinutes: 300,
      usedMs: 1000, remainingMs: 1000000,
      windows: { mon: null, tue: null, wed: null, thu: null, fri: null,
                 sat: { start: 0, end: 1440 }, sun: null },
      overrides: {}, timerMode: "running", emergencyLocked: false,
      temporaryAllowUntilUtc: null, extensionEnabled: true,
    };
    const env = makeEnv({
      now: nowMs,
      bridge: { enabled: true, url: "http://127.0.0.1:17866", token: "T" },
      fetchImpl: async (url) => String(url).includes("/sg/v2/policy")
        ? { ok: true, json: async () => v2 }
        : { ok: true, json: async () => ({ ok: true, remainingMs: 1000000, extensionEnabled: true }) },
    });
    await flush();
    const cached = env.store["sg.policyCache"];
    assert.ok(cached && cached.snapshot, "应缓存桌面快照");
    assert.strictEqual(cached.snapshot.revision, 31);
    const text = JSON.stringify(cached);
    assert.ok(!text.includes('"T"'), "缓存不得写入配对码");
  });

  await it("桌面离线 → 用量进入持久队列而不是丢弃", async () => {
    const nowMs = new Date(2026, 11, 5, 10, 0).getTime();
    const env = makeEnv({
      now: nowMs,
      bridge: { enabled: true, url: "http://127.0.0.1:17866", token: "T" },
      fetchImpl: async () => { throw new Error("offline"); },
    });
    await flush();
    env.setNow(nowMs + 30000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const ob = env.store["sg.outbox"];
    assert.ok(ob && Array.isArray(ob.events) && ob.events.length >= 1,
      `离线期间应入队，实得 ${JSON.stringify(ob)}`);
    const ev = ob.events[0];
    assert.ok(ev.eventId && ev.startUtc && ev.endUtc, "事件字段不完整");
    assert.ok(Date.parse(ev.endUtc) > Date.parse(ev.startUtc), "区间必须 end > start");
    assert.ok(!JSON.stringify(ob).includes('"T"'), "队列不得写入配对码");
  });

  await it("V2 临时放行优先于旧共享 remaining=0，仍计时", async () => {
    const nowMs = new Date(2026, 11, 5, 10, 0).getTime();
    const until = new Date(nowMs + 60000).toISOString();
    const v2 = {
      schemaVersion: 2, revision: 23, mode: "daily", quotaMinutes: 60,
      usedMs: 3600000, remainingMs: 0,
      windows: {}, overrides: {}, timerMode: "running", emergencyLocked: false,
      temporaryAllowUntilUtc: until, extensionEnabled: true,
    };
    const env = makeEnv({
      now: nowMs,
      bridge: { enabled: true, url: "http://127.0.0.1:17866", token: "T" },
      fetchImpl: async (url) => String(url).includes("/sg/v2/policy")
        ? { ok: true, json: async () => v2 }
        : { ok: true, json: async () => ({ ok: true, remainingMs: 0, extensionEnabled: true }) },
    });
    await flush();
    env.calls.update.length = 0;
    env.listeners.updated[0](1, { status: "complete", url: "https://www.4399.com/" });
    await flush();
    assert.strictEqual(env.calls.update.length, 0, `临时放行期间不能被 legacy remaining=0 反向拦截：${JSON.stringify({ updates: env.calls.update, cache: env.store["sg.policyCache"] })}`);
    const st = env.store["sg.state"];
    assert.ok(st.current && st.current.domain, "临时放行期间应启动计时会话");
  });

  await it("桌面开放时段终点控制计时边界，不能被本地规则提前截断", async () => {
    const env = makeEnv();
    const now = new Date(2026, 11, 5, 9, 30).getTime();
    const decision = { decision: "BLOCK", reason: "quota-exhausted", remainingMs: 0 };
    env.ctx.applyDesktopPolicy(decision, {
      source: "desktop", offline: false,
      snapshot: {
        revision: 3, mode: "daily", quotaMinutes: 60, usedMs: 60000, remainingMs: 300000,
        windows: { mon: null, tue: null, wed: null, thu: null, fri: null,
          sat: { start: 540, end: 600 }, sun: null },
        overrides: {}, emergencyLocked: false, temporaryAllowUntilUtc: null,
      },
    }, now);
    const expectedEnd = new Date(2026, 11, 5, 10, 0).getTime();
    assert.strictEqual(decision.decision, "ALLOW");
    assert.strictEqual(decision.desktopWindowEndAt, expectedEnd,
      "应使用桌面端 10:00 终点，而不是本地配置的更早终点");
  });

  await it("桌面临时放行在额度已耗尽时仍计时，且截止点为 UTC 放行截止", async () => {
    const env = makeEnv();
    const now = Date.UTC(2026, 11, 5, 9, 0, 0);
    const until = new Date(now + 30000).toISOString();
    const decision = { decision: "BLOCK", reason: "quota-exhausted", remainingMs: 0 };
    env.ctx.applyDesktopPolicy(decision, {
      source: "desktop", offline: false,
      snapshot: {
        revision: 4, mode: "daily", quotaMinutes: 60, usedMs: 3600000, remainingMs: 0,
        windows: {}, overrides: {}, emergencyLocked: false, temporaryAllowUntilUtc: until,
      },
    }, now);
    assert.strictEqual(decision.decision, "ALLOW");
    assert.strictEqual(decision.reason, "temporary-allow");
    assert.strictEqual(decision.remainingMs, 30000, "放行期间仍计时但不受额度耗尽阻断");
    assert.strictEqual(decision.desktopWindowEndAt, now + 30000);
  });

  await it("切到后台后，只靠特征识别的游戏标签仍继续计时（存在即计时）", async () => {
    const base = new Date(2026, 11, 5, 10, 0).getTime();
    const gameTab = { id: 41, url: "https://mystery-play.example/", title: "某在线游戏" };
    const docsTab = { id: 42, url: "https://docs.python.org/3/", title: "Python 文档" };
    const env = makeEnv({ now: base, tab: gameTab });
    const origExec = env.ctx.chrome.scripting.executeScript;
    env.ctx.chrome.scripting.executeScript = async (opts) => {
      const tabId = opts && opts.target && opts.target.tabId;
      if (opts.func && opts.func.name === "studyGuardProbe") {
        if (tabId === 41) {
          return [{ frameId: 0, result: { canvas_ratio: 1, fps: 60, engines: ["PIXI"],
            webgl: true, pointer_lock: false, no_scroll: false, iframes: 0 } }];
        }
        return [{ frameId: 0, result: { canvas_ratio: 0, fps: 0, engines: [], webgl: false,
          pointer_lock: false, no_scroll: false, iframes: 0 } }];
      }
      return origExec(opts);
    };
    await flush();
    let ws = env.store["sg.workSessions"];
    assert.ok(ws && ws.sessions && ws.sessions[41], "特征型游戏标签应先建立会话");
    // 切到文档标签，游戏标签留在后台
    env.setTabs([gameTab, docsTab]);
    env.setActive(docsTab);
    env.setNow(base + 30000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    ws = env.store["sg.workSessions"];
    assert.ok(ws && ws.sessions && ws.sessions[41],
      "切到后台后游戏会话不能被关闭（这正是切页面后计时暂停的根因）");
    const st = env.store["sg.state"];
    assert.ok(st.current && st.current.domain, "后台游戏仍应在计时");
    env.setNow(base + 90000);
    env.listeners.alarm[0]({ name: "sg-tick" }); await flush();
    const used = Number(env.store["sg.state"].usedMs || 0);
    assert.ok(used > 0, `后台期间应累计用时，实得 ${used}`);
  });

  await it("扫描许多后台未知标签只查一次活动标签，空闲同步状态不重复写盘", async () => {
    const env = makeEnv({ now: new Date(2026, 11, 5, 10, 0).getTime(), tab: { id: 1, url: "https://docs.example/", title: "文档" } });
    await flush();
    const tabs = Array.from({ length: 40 }, (_, i) => ({ id: i + 1, url: `https://unknown${i}.example/`, title: "文档" }));
    let activeQueries = 0;
    env.ctx.chrome.tabs.query = async (q) => {
      if (q && q.active) { activeQueries++; return [tabs[0]]; }
      return tabs;
    };
    await env.ctx.gameTabsNow(await env.ctx.SG.STORE.getRules());
    assert.strictEqual(activeQueries, 1, "不能每个未知标签再查一次活动标签");
    const writes = [];
    env.ctx.chrome.storage.local.set = async (obj) => writes.push(Object.keys(obj));
    await env.ctx.saveSyncState();
    const firstWrites = writes.length;
    await env.ctx.saveSyncState();
    assert.strictEqual(writes.length, firstWrites, "未变化的队列和缓存不应重写");
  });

  let failed = 0;
  for (const [ok, name, msg] of results) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
    if (!ok) failed += 1;
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
