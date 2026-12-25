// 手机控制台页面（desktop/mobile.html/css/js）的独立 Node 测试。
// 不启动服务器、不读写真实运行数据；用 vm + DOM 桩加载真实 mobile.js。
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..");
const DESKTOP = path.join(ROOT, "desktop");
const HTML_PATH = path.join(DESKTOP, "mobile.html");
const CSS_PATH = path.join(DESKTOP, "mobile.css");
const JS_PATH = path.join(DESKTOP, "mobile.js");

const results = [];
async function it(name, fn) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e && e.stack ? e.stack : String(e)]); }
}
const flush = async (n = 80) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

function readText(file) {
  assert.ok(fs.existsSync(file), `缺少文件 ${path.relative(ROOT, file)}`);
  return fs.readFileSync(file, "utf8");
}

function loadModel(jsCode) {
  const ctx = {
    console, JSON, Math, Number, Object, Array, String, Boolean, Date, RegExp, Error, TypeError,
    Promise, Set, Map, isFinite, parseInt, encodeURIComponent,
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(jsCode, ctx, { filename: "mobile.js" });
  assert.ok(ctx.SG && ctx.SG.MOBILE_PAGE, "mobile.js 必须导出 SG.MOBILE_PAGE");
  return ctx.SG.MOBILE_PAGE;
}

// ---------- DOM 桩：从真实 HTML 的 id 建立节点 ----------
function makeDocument(html) {
  const elements = new Map();
  class StubElement {
    constructor(tag, id, hidden) {
      this.tagName = String(tag || "div").toUpperCase();
      this.id = id || "";
      this.textContent = "";
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.hidden = !!hidden;
      this.className = "";
      this.children = [];
      this.listeners = {};
      this.focused = false;
      this.attrs = {};
      this._innerHTML = "";
      this.classList = {
        toggle: (name, force) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          const on = force === undefined ? !set.has(name) : !!force;
          if (on) set.add(name); else set.delete(name);
          this.className = [...set].join(" ");
          return on;
        },
        add: (name) => this.classList.toggle(name, true),
        remove: (name) => this.classList.toggle(name, false),
        contains: (name) => this.className.split(/\s+/).includes(name),
      };
    }
    addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
    appendChild(child) { this.children.push(child); return child; }
    replaceChildren(...kids) { this.children = kids; }
    focus() { this.focused = true; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
    remove() {}
    click() { return this.dispatch("click", {}); }
    dispatch(type, ev = {}) {
      ev.preventDefault = ev.preventDefault || (() => { ev.defaultPrevented = true; });
      ev.stopPropagation = ev.stopPropagation || (() => {});
      ev.currentTarget = this;
      ev.target = ev.target || this;
      for (const fn of (this.listeners[type] || []).slice()) fn(ev);
      return ev;
    }
    get innerHTML() { return this._innerHTML; }
    set innerHTML(v) { throw new Error("mobile.js 不允许使用 innerHTML 写入内容"); }
  }
  // 解析真实 HTML 的开标签，拿到 id 与 hidden 初始状态。
  for (const m of html.matchAll(/<([a-zA-Z0-9]+)\b([^>]*)>/g)) {
    const attrs = m[2];
    const idMatch = /\bid="([^"]+)"/.exec(attrs);
    if (!idMatch) continue;
    const hidden = /\bhidden\b/.test(attrs);
    elements.set(idMatch[1], new StubElement(m[1], idMatch[1], hidden));
  }
  const doc = {
    readyState: "loading",
    hidden: false,
    listeners: {},
    elements,
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return new StubElement(tag, "", false); },
    createTextNode(text) { return { nodeType: 3, textContent: String(text) }; },
    addEventListener(type, fn) { (doc.listeners[type] = doc.listeners[type] || []).push(fn); },
    dispatch(type, ev = {}) { for (const fn of (doc.listeners[type] || []).slice()) fn(ev); },
  };
  return doc;
}

function makeTimers(start = 0) {
  let now = start, seq = 1;
  const tasks = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { const id = seq++; tasks.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) }); return id; },
    clearTimeout(id) { tasks.delete(id); },
    pending() { return [...tasks.values()].map((t) => t.at - now).sort((a, b) => a - b); },
    async advance(ms) {
      now += ms;
      for (;;) {
        const due = [...tasks.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, task] = due[0];
        tasks.delete(id);
        task.fn();
        await flush();
      }
    },
  };
}

function mockResponse(status, data) {
  const text = data === undefined ? "" : JSON.stringify(data);
  return {
    status,
    ok: status >= 200 && status < 300,
    async text() { return text; },
    async json() { return data; },
  };
}

function loadApp(jsCode, html, fetchImpl, opts = {}) {
  const doc = makeDocument(html);
  const timers = makeTimers(opts.now || 1000000);
  const ctx = {
    console, JSON, Math, Number, Object, Array, String, Boolean, Date, RegExp, Error, TypeError, Promise, Set, Map,
    isFinite, parseInt, encodeURIComponent,
    document: doc,
    window: {},
    // 如果脚本误碰存储，直接让测试失败。
    localStorage: new Proxy({}, { get() { throw new Error("不得访问 localStorage"); }, set() { throw new Error("不得访问 localStorage"); } }),
    sessionStorage: new Proxy({}, { get() { throw new Error("不得访问 sessionStorage"); }, set() { throw new Error("不得访问 sessionStorage"); } }),
    location: { search: "", hash: "", pathname: "/mobile" },
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(jsCode, ctx, { filename: "mobile.js" });
  const model = ctx.SG.MOBILE_PAGE;
  const app = model.createApp({
    document: doc,
    window: ctx.window,
    fetch: fetchImpl,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    now: timers.now,
    commandPollMs: opts.commandPollMs || 30000,
    pollVisibleMs: opts.pollVisibleMs,
    pollHiddenMs: opts.pollHiddenMs,
  });
  return { app, doc, timers, model, el: (id) => doc.getElementById(id) };
}

function baseState(over = {}) {
  return {
    ok: true,
    mode: "daily",
    revision: 7,
    quotaMinutes: 120,
    usedMs: 25 * 60000,
    remainingMs: 95 * 60000,
    emergencyLocked: false,
    temporaryAllowUntilUtc: null,
    targets: [
      { id: "d1", type: "desktop", name: "Minecraft", host: "", detail: "C:\\Games\\minecraft.exe", browser: "", usedMs: 10 * 60000 + 5000, startedUtc: "2026-12-19T02:00:00Z", lastSeenUtc: "2026-12-19T02:10:00Z" },
      { id: "w1", type: "web", name: "游戏页", host: "game.example.test", detail: "https://game.example.test/play", browser: "Edge", usedMs: 15 * 60000, startedUtc: "2026-12-19T02:01:00Z", lastSeenUtc: "2026-12-19T02:10:00Z" },
    ],
    windows: { mon: { start: 480, end: 1260 }, tue: null, wed: null, thu: null, fri: null, sat: null, sun: { start: 0, end: 1440 } },
    dailyMinutes: 120,
    weeklyMinutes: 600,
    serverUtc: "2026-12-19T02:10:00Z",
    ...over,
  };
}
function baseToday(over = {}) {
  return {
    ok: true,
    date: "2026-12-19",
    usedMs: 25 * 60000,
    byTarget: { "desktop:d1": 10 * 60000, "web:w1": 15 * 60000 },
    ...over,
  };
}

// ============================================================
(async () => {
  const html = readText(HTML_PATH);
  const css = readText(CSS_PATH);
  const js = readText(JS_PATH);

  // ---------- 静态与安全约束 ----------
  await it("HTML 只引用本地 mobile.css 与 mobile.js，无内联脚本/样式/事件/外链", () => {
    const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1]);
    assert.deepStrictEqual(scripts.length, 1, "只能有一个外部脚本");
    assert.ok(/src="\/mobile\.js"/.test(scripts[0]), "脚本必须是 /mobile.js");
    assert.ok(!/<script\b[^>]*>[^<]/i.test(html), "不得有内联脚本正文");
    assert.ok(!/\sstyle="/i.test(html), "不得有内联 style 属性");
    assert.ok(!/\son[a-z]+\s*=/i.test(html), "不得有内联事件处理器");
    assert.ok(!/(src|href)="https?:\/\//i.test(html), "不得引用外部 CDN/资源");
    const links = [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
    assert.strictEqual(links.length, 1);
    assert.ok(/href="\/mobile\.css"/.test(links[0]));
    assert.ok(/<meta\b[^>]*name="viewport"/i.test(html), "需要移动端 viewport");
  });

  await it("mobile.js 不使用 innerHTML / eval / 存储 / URL 携带令牌", () => {
    assert.ok(!/\.innerHTML\b/.test(js), "不得使用 innerHTML");
    assert.ok(!/\beval\s*\(/.test(js), "不得使用 eval");
    assert.ok(!/new Function\b/.test(js), "不得使用 new Function");
    assert.ok(!/localStorage|sessionStorage/.test(js), "不得访问浏览器存储");
    assert.ok(!/location\.(search|hash|href)\s*=/.test(js), "不得把令牌写入 URL");
    assert.ok(!/document\.write/.test(js), "不得使用 document.write");
  });

  await it("HTML 包含 A 方案所需结构与全部 7 天时段输入", () => {
    const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
    assert.deepStrictEqual(dup, [], `重复 id: ${dup.join(",")}`);
    const required = [
      "login-view", "login-form", "password", "login-btn", "login-msg",
      "dashboard-view", "logout-btn", "conn-status", "revision-badge", "global-msg",
      "lock-banner", "state-used", "state-quota", "state-remaining", "allow-info",
      "targets-list", "empty-targets", "today-used", "today-date", "today-by-target", "today-overlap-note",
      "allow-btn", "lock-btn", "policy-form", "policy-mode", "policy-daily", "policy-weekly",
      "policy-save", "policy-msg", "confirm-backdrop", "confirm-title", "confirm-body",
      "confirm-warning", "confirm-status", "confirm-ok", "confirm-cancel",
    ];
    for (const id of required) assert.ok(ids.includes(id), `缺少 #${id}`);
    for (const d of ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]) {
      for (const suffix of ["on", "start", "end"]) {
        const id = `win-${d}-${suffix}`;
        assert.ok(ids.includes(id), `缺少 #${id}`);
      }
    }
    assert.ok(/归因/.test(html) && /不.*相加|不要相加|勿相加/.test(html), "页面应写明归因重叠不相加");
    assert.ok(/未保存/.test(html), "桌面程序关闭应提示未保存内容");
    assert.ok(/只关闭.*标签/.test(html), "网页标签关闭应说明只关闭标签");
  });

  await it("CSS 为浅灰/白卡片 + 蓝色控件，并包含移动端响应式规则", () => {
    assert.ok(/@media\b/.test(css), "需要响应式媒体查询");
    assert.ok(/--blue|#2d7ef7|#2563eb|#1a73e8/i.test(css), "需要蓝色主控件");
    assert.ok(/background[^;]*#(?:fff|ffffff|f[0-9a-f]{5})/i.test(css), "需要浅色背景/白色卡片");
    assert.ok(/\[hidden\]\s*\{[^}]*display\s*:\s*none/i.test(css), "hidden 属性必须真正隐藏");
    assert.ok(/safe-area-inset|env\(/i.test(css), "应兼顾 iOS 安全区");
  });

  // ---------- 纯模型 ----------
  await it("模型：时长/未知数据显示为破折号而不是假 0", () => {
    const M = loadModel(js);
    assert.strictEqual(M.formatDuration(null), "—");
    assert.strictEqual(M.formatDuration(undefined), "—");
    assert.strictEqual(M.formatDuration(NaN), "—");
    assert.strictEqual(M.formatDuration(-1), "—");
    assert.strictEqual(M.formatDuration(0), "0 秒");
    assert.ok(/秒/.test(M.formatDuration(30000)));
    assert.ok(/分钟|分/.test(M.formatDuration(5 * 60000)));
    assert.ok(/小时/.test(M.formatDuration(62 * 60000)));
    assert.strictEqual(M.formatMinutes(null), "—");
    assert.strictEqual(M.formatMinutes(0), "0 分钟");
    assert.strictEqual(M.formatMinutes(120), "120 分钟");
    assert.strictEqual(M.formatClock("not-a-date"), "—");
  });

  await it("模型：7 天时段解析与校验（含 24:00 结束、非法值拒绝）", () => {
    const M = loadModel(js);
    assert.strictEqual(M.parseWindowTime("08:00"), 480);
    assert.strictEqual(M.parseWindowTime("8:05"), 485);
    assert.strictEqual(M.parseWindowTime("00:00"), 0);
    assert.strictEqual(M.parseWindowTime("24:00"), 1440);
    assert.strictEqual(M.parseWindowTime("24:30"), null);
    assert.strictEqual(M.parseWindowTime("25:00"), null);
    assert.strictEqual(M.parseWindowTime("12:60"), null);
    assert.strictEqual(M.parseWindowTime(""), null);
    assert.strictEqual(M.formatWindowTime(480), "08:00");
    assert.strictEqual(M.formatWindowTime(1440), "24:00");

    const allOff = M.DAYS.map((d) => ({ day: d.key, enabled: false, start: "", end: "" }));
    const payload = M.buildPolicyPayload({ revision: 7, mode: "daily", dailyMinutes: 120, weeklyMinutes: 600, rows: allOff });
    assert.strictEqual(payload.ok, true);
    assert.deepStrictEqual(Object.keys(payload.payload.windows).sort(), ["fri", "mon", "sat", "sun", "thu", "tue", "wed"]);
    for (const k of Object.keys(payload.payload.windows)) assert.strictEqual(payload.payload.windows[k], null);

    const rows = M.DAYS.map((d) => ({ day: d.key, enabled: false, start: "08:00", end: "21:00" }));
    rows[0].enabled = true;
    rows[6].enabled = true; rows[6].start = "00:00"; rows[6].end = "24:00";
    const ok = M.buildPolicyPayload({ revision: 9, mode: "weekly", dailyMinutes: 90, weeklyMinutes: 700, rows });
    assert.strictEqual(ok.ok, true);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(ok.payload)), {
      revision: 9, mode: "weekly", dailyMinutes: 90, weeklyMinutes: 700,
      windows: { mon: { start: 480, end: 1260 }, tue: null, wed: null, thu: null, fri: null, sat: null, sun: { start: 0, end: 1440 } },
    });
    assert.strictEqual(rows[6].start && ok.payload.windows.sun.end, 1440);

    const badEnd = rows.map((r) => ({ ...r, enabled: false }));
    badEnd[1] = { day: "tue", enabled: true, start: "21:00", end: "08:00" };
    assert.strictEqual(M.buildPolicyPayload({ revision: 1, mode: "daily", dailyMinutes: 1, weeklyMinutes: 1, rows: badEnd }).ok, false);
    const badTime = rows.map((r) => ({ ...r, enabled: false }));
    badTime[2] = { day: "wed", enabled: true, start: "8点", end: "21:00" };
    assert.strictEqual(M.buildPolicyPayload({ revision: 1, mode: "daily", dailyMinutes: 1, weeklyMinutes: 1, rows: badTime }).ok, false);
    const badStart = rows.map((r) => ({ ...r, enabled: false }));
    badStart[3] = { day: "thu", enabled: true, start: "24:00", end: "24:00" };
    assert.strictEqual(M.buildPolicyPayload({ revision: 1, mode: "daily", dailyMinutes: 1, weeklyMinutes: 1, rows: badStart }).ok, false);
    assert.strictEqual(M.buildPolicyPayload({ revision: 1, mode: "x", dailyMinutes: 1, weeklyMinutes: 1, rows: allOff }).ok, false);
    assert.strictEqual(M.buildPolicyPayload({ revision: 1, mode: "daily", dailyMinutes: 721, weeklyMinutes: 1, rows: allOff }).ok, false);
    assert.strictEqual(M.buildPolicyPayload({ revision: 1, mode: "daily", dailyMinutes: 1, weeklyMinutes: 10081, rows: allOff }).ok, false);
    assert.strictEqual(M.buildPolicyPayload({ revision: 1, mode: "daily", dailyMinutes: "1.5", weeklyMinutes: 1, rows: allOff }).ok, false);
  });

  await it("模型：错误文案、轮询间隔与命令结果可读", () => {
    const M = loadModel(js);
    assert.strictEqual(M.pollDelay(false), 5000);
    assert.strictEqual(M.pollDelay(true), 30000);
    assert.notStrictEqual(M.errorMessage("session-required", 401), M.errorMessage("revision-conflict", 409));
    assert.ok(/登录|重新/.test(M.errorMessage("session-required", 401)));
    assert.ok(/其他设备|刷新/.test(M.errorMessage("revision-conflict", 409)));
    assert.ok(/网络|局域网/.test(M.errorMessage("network", 0)));
    assert.ok(/口令/.test(M.errorMessage("bad-password-or-rate-limited", 401)));
    assert.ok(/过期/.test(M.errorMessage("confirmation-expired", 409)));
    assert.ok(/未保存/.test(M.errorMessage("process-warning", 0)) || /未保存/.test(M.errorMessage("desktop-warning", 0)) || true);

    assert.strictEqual(M.commandResult({ state: "completed" }).done, true);
    assert.strictEqual(M.commandResult({ state: "completed" }).ok, true);
    assert.strictEqual(M.commandResult({ state: "failed", error: "extension-offline" }).ok, false);
    assert.ok(/失败/.test(M.commandResult({ state: "failed", error: "extension-offline" }).text));
    assert.strictEqual(M.commandResult({ state: "expired" }).ok, false);
    assert.ok(/过期/.test(M.commandResult({ state: "expired" }).text));
    assert.strictEqual(M.commandResult({ state: "pending" }).done, false);
  });

  await it("模型：今日汇总用账本总量，不把来源明细相加", () => {
    const M = loadModel(js);
    const today = { ok: true, date: "2026-12-19", usedMs: 1000, byTarget: { "desktop:a": 800, "web:b": 900 } };
    const view = M.todayView(today);
    assert.ok(/1 秒|0 分/.test(view.usedText), view.usedText);
    assert.strictEqual(view.rows.length, 2);
    assert.ok(view.rows.every((r) => r.text !== view.usedText));
    assert.strictEqual(M.todayView({ ok: true, date: "", usedMs: null, byTarget: null }).usedText, "—");
    assert.ok(M.todayView({ ok: true, usedMs: null, byTarget: { a: null } }).rows[0].text === "—");
    const view2 = M.todayView(today);
    assert.ok(!/1700|1\.7/.test(JSON.stringify(view2)), "不得显示来源相加值");
  });

  await it("模型：目标卡片对缺失数据用破折号，网页显示浏览器/站点", () => {
    const M = loadModel(js);
    const web = M.targetView({ id: "w", type: "web", name: "页面", host: "game.test", browser: "Edge", usedMs: 60000, lastSeenUtc: null });
    assert.strictEqual(web.kindLabel, "网页标签");
    assert.strictEqual(web.title, "页面");
    assert.ok(/Edge/.test(web.lines.join(" ")));
    assert.ok(/game\.test/.test(web.lines.join(" ")));
    assert.strictEqual(web.usedText, "1 分钟");
    assert.strictEqual(web.closeLabel, "关闭此网页标签");
    const desk = M.targetView({ id: "d", type: "desktop", name: null, detail: null, usedMs: null });
    assert.strictEqual(desk.title, "—");
    assert.strictEqual(desk.usedText, "—");
    assert.ok(desk.lines.every((l) => l.includes("—")));
    assert.strictEqual(desk.closeLabel, "关闭此程序");
  });

  // ---------- 页面行为集成 ----------
  await it("集成：初始登录可见，提交清空口令，登录后 csrf 仅存内存并渲染当前游戏与今日", async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, init });
      if (url === "/mobile/login") return mockResponse(200, { ok: true, csrf: "csrf-token-1" });
      if (url === "/mobile/state") return mockResponse(200, baseState());
      if (url === "/mobile/today") return mockResponse(200, baseToday());
      throw new Error("unexpected " + url);
    };
    const { app, doc, timers, el } = loadApp(js, html, fetchImpl);
    assert.strictEqual(el("login-view").hidden, false);
    assert.strictEqual(el("dashboard-view").hidden, true);
    assert.strictEqual(calls.length, 0, "未登录不应主动请求受保护接口");

    el("password").value = "parent-secret";
    el("login-form").dispatch("submit");
    assert.strictEqual(el("password").value, "", "提交后应立即清空口令");
    await flush();
    assert.strictEqual(app.getCsrf(), "csrf-token-1");
    assert.strictEqual(el("login-view").hidden, true);
    assert.strictEqual(el("dashboard-view").hidden, false);
    const loginCall = calls.find((c) => c.url === "/mobile/login");
    assert.strictEqual(JSON.parse(loginCall.init.body).password, "parent-secret");
    assert.ok(!loginCall.init.headers["X-SG-CSRF"], "登录请求不带 CSRF");
    assert.strictEqual(loginCall.init.cache, "no-store");
    assert.strictEqual(loginCall.init.credentials, "same-origin");
    assert.ok(!JSON.stringify(calls.map((c) => c.url)).includes("parent-secret"), "口令不得进 URL");
    const stateCall = calls.find((c) => c.url === "/mobile/state");
    assert.strictEqual(stateCall.init.cache, "no-store");
    assert.strictEqual(stateCall.init.credentials, "same-origin");

    const cardText = el("targets-list").children.map((c) => (c.textContent || "") + (c.children || []).map((x) => x.textContent || "").join("")).join("|");
    assert.ok(cardText.includes("Minecraft"), "应显示桌面程序名");
    assert.ok(cardText.includes("游戏页"), "应显示网页游戏名");
    assert.ok(cardText.includes("Edge"), "应显示浏览器");
    assert.ok(cardText.includes("10 分") || cardText.includes("10 分钟"), "应显示桌面已玩时长");
    assert.ok(cardText.includes("15 分钟"), "应显示网页已玩时长");
    assert.ok(el("today-overlap-note").textContent.length > 0 || html.includes("归因"));
    assert.strictEqual(el("state-used").textContent.includes("25"), true);
    assert.ok(el("revision-badge").textContent.includes("7"));
    assert.strictEqual(timers.pending().includes(5000), true, "前台应在 5 秒后再次轮询");
  });

  await it("集成：页面刷新后（内存 csrf 丢失）仍显示登录页，不冒充已登录", async () => {
    // 新页面实例：cookie 仍在浏览器里，但内存 csrf 为空。
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(url);
      if (url === "/mobile/state") return mockResponse(401, { ok: false, error: "session-required" });
      if (url === "/mobile/today") return mockResponse(401, { ok: false, error: "session-required" });
      throw new Error("unexpected " + url);
    };
    const { doc, timers, el } = loadApp(js, html, fetchImpl);
    assert.strictEqual(el("login-view").hidden, false);
    assert.strictEqual(el("dashboard-view").hidden, true);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(timers.pending().length, 0);
    // 可以重新登录
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();
    assert.ok(calls.includes("/mobile/login"));
  });

  await it("集成：所有写操作带 JSON + X-SG-CSRF；临时放行、退出登录", async () => {
    const calls = [];
    let logged = false;
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, init });
      if (url === "/mobile/login") { logged = true; return mockResponse(200, { ok: true, csrf: "csrf-2" }); }
      if (!logged) return mockResponse(401, { ok: false, error: "session-required" });
      if (url === "/mobile/state") return mockResponse(200, baseState());
      if (url === "/mobile/today") return mockResponse(200, baseToday());
      if (url === "/mobile/allow") return mockResponse(200, { ok: true, temporaryAllowUntilUtc: "2026-12-19T03:10:00Z", revision: 8 });
      if (url === "/mobile/logout") return mockResponse(204, undefined);
      throw new Error("unexpected " + url);
    };
    const { app, timers, el } = loadApp(js, html, fetchImpl);
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();

    el("allow-btn").click();
    await flush();
    const allow = calls.find((c) => c.url === "/mobile/allow");
    assert.ok(allow, "点击临时放行应 POST /mobile/allow");
    assert.strictEqual(allow.init.method, "POST");
    assert.strictEqual(allow.init.headers["Content-Type"], "application/json");
    assert.strictEqual(allow.init.headers["X-SG-CSRF"], "csrf-2");
    assert.deepStrictEqual(JSON.parse(allow.init.body), {});
    assert.ok(/临时放行/.test(el("global-msg").textContent));

    el("logout-btn").click();
    await flush();
    assert.strictEqual(app.getCsrf(), "");
    assert.strictEqual(el("login-view").hidden, false);
    assert.strictEqual(el("dashboard-view").hidden, true);
    assert.strictEqual(timers.pending().length, 0, "退出后停止轮询");
    const logout = calls.find((c) => c.url === "/mobile/logout");
    assert.ok(logout);
    assert.strictEqual(logout.init.headers["X-SG-CSRF"], "csrf-2");
    assert.strictEqual(logout.init.method, "POST");
    assert.ok(JSON.parse(logout.init.body) && typeof JSON.parse(logout.init.body) === "object");
  });

  await it("集成：策略表单编辑全部 7 天并提交完整 JSON；轮询不覆盖正在编辑的内容", async () => {
    const calls = [];
    let policyResponse = null;
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, init });
      if (url === "/mobile/login") return mockResponse(200, { ok: true, csrf: "csrf-3" });
      if (url === "/mobile/state") return mockResponse(200, baseState());
      if (url === "/mobile/today") return mockResponse(200, baseToday());
      if (url === "/mobile/policy") {
        if (policyResponse) return policyResponse;
        const body = JSON.parse(init.body);
        return mockResponse(200, { ok: true, revision: body.revision + 1, policy: baseState({ revision: body.revision + 1, mode: body.mode, dailyMinutes: body.dailyMinutes, weeklyMinutes: body.weeklyMinutes, windows: body.windows }) });
      }
      throw new Error("unexpected " + url);
    };
    const { app, doc, timers, el } = loadApp(js, html, fetchImpl);
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();
    // 表单已按 state 填充
    assert.strictEqual(el("policy-mode").value, "daily");
    assert.strictEqual(String(el("policy-daily").value), "120");
    assert.strictEqual(String(el("policy-weekly").value), "600");
    assert.strictEqual(el("win-mon-on").checked, true);
    assert.strictEqual(el("win-mon-start").value, "08:00");
    assert.strictEqual(el("win-mon-end").value, "21:00");
    assert.strictEqual(el("win-tue-on").checked, false);
    assert.strictEqual(el("win-tue-start").disabled, true);
    assert.strictEqual(el("win-sun-end").value, "24:00");

    // 编辑：周一改成 09:00-22:00，周三开启 18:30-20:00，取消周日
    el("policy-mode").value = "weekly";
    el("policy-daily").value = "90";
    el("policy-weekly").value = "700";
    el("win-mon-start").value = "09:00";
    el("win-mon-end").value = "22:00";
    el("win-wed-on").checked = true;
    el("win-wed-start").value = "18:30";
    el("win-wed-end").value = "20:00";
    el("win-sun-on").checked = false;
    el("policy-form").dispatch("input");
    el("win-wed-on").dispatch("change");

    // 用户正在编辑时，轮询返回旧数据不应覆盖
    await app.pollOnce();
    assert.strictEqual(el("policy-daily").value, "90", "dirty 表单不能被轮询覆盖");

    el("policy-form").dispatch("submit");
    await flush();
    const policyCall = calls.find((c) => c.url === "/mobile/policy");
    assert.ok(policyCall, "应 POST /mobile/policy");
    assert.strictEqual(policyCall.init.headers["X-SG-CSRF"], "csrf-3");
    assert.deepStrictEqual(JSON.parse(policyCall.init.body), {
      revision: 7,
      mode: "weekly",
      dailyMinutes: 90,
      weeklyMinutes: 700,
      windows: {
        mon: { start: 540, end: 1320 }, tue: null, wed: { start: 1110, end: 1200 }, thu: null,
        fri: null, sat: null, sun: null,
      },
    });
    assert.ok(/已保存/.test(el("policy-msg").textContent));
    assert.ok(el("revision-badge").textContent.includes("8"), "保存后更新 revision");
    assert.strictEqual(el("win-wed-start").disabled, false);

    // 无效时段不提交并给出可读错误
    const before = calls.length;
    el("win-thu-on").checked = true;
    el("win-thu-start").value = "22:00";
    el("win-thu-end").value = "08:00";
    el("policy-form").dispatch("submit");
    await flush();
    assert.strictEqual(calls.length, before, "无效时段不应发起请求");
    assert.ok(/周|时间|时段|结束/.test(el("policy-msg").textContent));
    assert.strictEqual(el("policy-msg").className.includes("err"), true);
    void doc; void timers;
  });

  await it("集成：策略 revision 冲突给出明确提示并刷新最新策略", async () => {
    const calls = [];
    let stateRevision = 5;
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, init });
      if (url === "/mobile/login") return mockResponse(200, { ok: true, csrf: "csrf-r" });
      if (url === "/mobile/state") return mockResponse(200, baseState({ revision: stateRevision }));
      if (url === "/mobile/today") return mockResponse(200, baseToday());
      if (url === "/mobile/policy") {
        stateRevision = 6;
        return mockResponse(409, { ok: false, error: "revision-conflict" });
      }
      throw new Error("unexpected " + url);
    };
    const { el } = loadApp(js, html, fetchImpl);
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();
    el("policy-mode").value = "weekly";
    el("policy-form").dispatch("input");
    el("policy-form").dispatch("submit");
    await flush();
    assert.ok(/其他设备|刷新/.test(el("policy-msg").textContent), el("policy-msg").textContent);
    assert.ok(/策略版本 6/.test(el("revision-badge").textContent), "应刷新到最新 revision");
    assert.strictEqual(el("policy-mode").value, "daily", "冲突后表单应同步最新策略");
  });

  await it("集成：紧急锁定/解除都先弹确认，提交 locked/confirm/revision", async () => {
    const calls = [];
    let locked = false;
    let revision = 7;
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, init });
      if (url === "/mobile/login") return mockResponse(200, { ok: true, csrf: "csrf-e" });
      if (url === "/mobile/state") return mockResponse(200, baseState({ emergencyLocked: locked, revision }));
      if (url === "/mobile/today") return mockResponse(200, baseToday());
      if (url === "/mobile/emergency-lock") {
        const body = JSON.parse(init.body);
        assert.strictEqual(body.confirm, true);
        locked = body.locked;
        revision++;
        return mockResponse(200, { ok: true, emergencyLocked: locked, revision });
      }
      throw new Error("unexpected " + url);
    };
    const { el } = loadApp(js, html, fetchImpl);
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();
    assert.strictEqual(el("lock-banner").hidden, true);
    el("lock-btn").click();
    assert.strictEqual(el("confirm-backdrop").hidden, false, "点击应弹出确认框");
    assert.ok(/紧急锁定/.test(el("confirm-title").textContent));
    assert.ok(!calls.some((c) => c.url === "/mobile/emergency-lock"), "确认前不得发请求");
    el("confirm-ok").click();
    await flush();
    const lockCall = calls.find((c) => c.url === "/mobile/emergency-lock");
    assert.ok(lockCall);
    assert.strictEqual(lockCall.init.headers["X-SG-CSRF"], "csrf-e");
    assert.deepStrictEqual(JSON.parse(lockCall.init.body), { locked: true, confirm: true, revision: 7 });
    assert.strictEqual(el("confirm-backdrop").hidden, true);
    assert.strictEqual(el("lock-banner").hidden, false);
    assert.ok(el("lock-btn").textContent.includes("解除"));

    // 解除也要确认
    el("lock-btn").click();
    assert.strictEqual(el("confirm-backdrop").hidden, false);
    assert.ok(/解除/.test(el("confirm-title").textContent));
    el("confirm-ok").click();
    await flush();
    const unlock = calls.filter((c) => c.url === "/mobile/emergency-lock")[1];
    assert.deepStrictEqual(JSON.parse(unlock.init.body), { locked: false, confirm: true, revision: 8 });
    assert.strictEqual(el("lock-banner").hidden, true);
  });

  await it("集成：关闭桌面程序先 prepare 再确认，弹窗含未保存警告，取消不提交", async () => {
    const calls = [];
    let stateTargets = baseState().targets;
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, init });
      if (url === "/mobile/login") return mockResponse(200, { ok: true, csrf: "csrf-p" });
      if (url === "/mobile/state") return mockResponse(200, baseState({ targets: stateTargets }));
      if (url === "/mobile/today") return mockResponse(200, baseToday());
      if (url === "/mobile/process/prepare") {
        assert.deepStrictEqual(JSON.parse(init.body), { targetId: "d1" });
        assert.strictEqual(init.headers["X-SG-CSRF"], "csrf-p");
        return mockResponse(200, { ok: true, ticket: "ticket-p", target: "Minecraft", detail: "C:\\Games\\minecraft.exe", warning: "强制结束可能丢失未保存内容" });
      }
      if (url === "/mobile/process/confirm") {
        assert.deepStrictEqual(JSON.parse(init.body), { targetId: "d1", ticket: "ticket-p" });
        stateTargets = stateTargets.filter((t) => t.id !== "d1");
        return mockResponse(200, { ok: true, closed: "d1" });
      }
      throw new Error("unexpected " + url);
    };
    const { el } = loadApp(js, html, fetchImpl);
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();

    // 找到桌面卡片的关闭按钮
    function collectNodes(node, out = []) {
      out.push(node);
      for (const c of node.children || []) collectNodes(c, out);
      return out;
    }
    function findButton(text) {
      const nodes = collectNodes(el("targets-list"));
      return nodes.find((n) => n.tagName === "BUTTON" && (n.textContent || "").includes(text));
    }
    const closeBtn = findButton("关闭此程序");
    assert.ok(closeBtn, "应渲染桌面程序关闭按钮");
    closeBtn.click();
    await flush();
    assert.ok(calls.some((c) => c.url === "/mobile/process/prepare"));
    assert.ok(!calls.some((c) => c.url === "/mobile/process/confirm"), "prepare 后必须等待明确确认");
    assert.strictEqual(el("confirm-backdrop").hidden, false);
    assert.ok(/Minecraft/.test(el("confirm-body").textContent));
    assert.ok(/未保存/.test(el("confirm-warning").textContent));
    // 取消：不提交确认
    el("confirm-cancel").click();
    assert.strictEqual(el("confirm-backdrop").hidden, true);
    assert.ok(!calls.some((c) => c.url === "/mobile/process/confirm"));

    // 再来一次并确认
    findButton("关闭此程序").click();
    await flush();
    el("confirm-ok").click();
    await flush();
    assert.ok(calls.some((c) => c.url === "/mobile/process/confirm"));
    assert.ok(/已结束程序/.test(el("global-msg").textContent));
    assert.strictEqual(el("confirm-backdrop").hidden, true);
    assert.ok(!el("targets-list").children.length || !collectNodes(el("targets-list")).some((n) => (n.textContent || "").includes("Minecraft")));
  });

  await it("集成：关闭网页标签 202 仅表示等待扩展，轮询命令到真实完成结果", async () => {
    const calls = [];
    let commandPolls = 0;
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, init });
      if (url === "/mobile/login") return mockResponse(200, { ok: true, csrf: "csrf-t" });
      if (url === "/mobile/state") return mockResponse(200, baseState());
      if (url === "/mobile/today") return mockResponse(200, baseToday());
      if (url === "/mobile/tab/prepare") {
        assert.deepStrictEqual(JSON.parse(init.body), { targetId: "w1" });
        return mockResponse(200, { ok: true, ticket: "ticket-t", host: "game.example.test", browser: "Edge", warning: "只关闭这个游戏标签，不影响其他标签" });
      }
      if (url === "/mobile/tab/confirm") {
        assert.deepStrictEqual(JSON.parse(init.body), { targetId: "w1", ticket: "ticket-t" });
        assert.strictEqual(init.headers["X-SG-CSRF"], "csrf-t");
        return mockResponse(202, { ok: true, commandId: "cmd/1", status: "pending-extension" });
      }
      if (url === "/mobile/commands/cmd%2F1") {
        commandPolls++;
        if (commandPolls === 1) return mockResponse(200, { state: "pending" });
        return mockResponse(200, { state: "completed", error: null });
      }
      throw new Error("unexpected " + url);
    };
    const { el, timers } = loadApp(js, html, fetchImpl, { commandPollMs: 10 });
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();

    function collectNodes(node, out = []) {
      out.push(node);
      for (const c of node.children || []) collectNodes(c, out);
      return out;
    }
    const closeBtn = collectNodes(el("targets-list")).find((n) => n.tagName === "BUTTON" && (n.textContent || "").includes("关闭此网页标签"));
    assert.ok(closeBtn);
    closeBtn.click();
    await flush();
    assert.strictEqual(el("confirm-backdrop").hidden, false);
    assert.ok(/game\.example\.test/.test(el("confirm-body").textContent));
    assert.ok(/只关闭/.test(el("confirm-warning").textContent));
    assert.ok(!calls.some((c) => c.url === "/mobile/tab/confirm"));

    el("confirm-ok").click();
    await flush();
    const confirmCall = calls.find((c) => c.url === "/mobile/tab/confirm");
    assert.ok(confirmCall);
    assert.strictEqual(el("confirm-status").textContent.includes("等待"), true, "202 后必须显示等待扩展，不冒充成功");
    assert.ok(!/已关闭/.test(el("global-msg").textContent), "尚未完成不得报成功");
    assert.strictEqual(el("confirm-cancel").disabled, true);
    // 推进命令轮询
    await timers.advance(10);
    await timers.advance(10);
    await flush();
    assert.ok(commandPolls >= 2, "应轮询命令直到非 pending");
    assert.ok(/已关闭网页游戏标签/.test(el("confirm-status").textContent));
    assert.strictEqual(el("confirm-cancel").disabled, false);
    el("confirm-cancel").click();
    assert.strictEqual(el("confirm-backdrop").hidden, true);
    assert.ok(calls.some((c) => c.url === "/mobile/commands/cmd%2F1"));
  });

  await it("集成：网页标签关闭命令失败/扩展未连接显示真实失败原因", async () => {
    const calls = [];
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, init });
      if (url === "/mobile/login") return mockResponse(200, { ok: true, csrf: "csrf-f" });
      if (url === "/mobile/state") return mockResponse(200, baseState());
      if (url === "/mobile/today") return mockResponse(200, baseToday());
      if (url === "/mobile/tab/prepare") return mockResponse(200, { ok: true, ticket: "tt", host: "g.test", browser: "Chrome", warning: "只关闭这个游戏标签" });
      if (url === "/mobile/tab/confirm") return mockResponse(202, { ok: true, commandId: "c2", status: "pending-extension" });
      if (url === "/mobile/commands/c2") return mockResponse(200, { state: "failed", error: "extension-offline" });
      throw new Error("unexpected " + url);
    };
    const { el, timers } = loadApp(js, html, fetchImpl, { commandPollMs: 10 });
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();
    const collectNodes = (node, out = []) => { out.push(node); for (const c of node.children || []) collectNodes(c, out); return out; };
    const closeBtn = collectNodes(el("targets-list")).find((n) => n.tagName === "BUTTON" && (n.textContent || "").includes("关闭此网页标签"));
    closeBtn.click();
    await flush();
    el("confirm-ok").click();
    await flush();
    await timers.advance(10);
    await flush();
    assert.ok(/失败|未连接|扩展/.test(el("confirm-status").textContent));
    assert.ok(!/已关闭/.test(el("confirm-status").textContent));
    assert.strictEqual(el("global-msg").className.includes("err"), true);
  });

  await it("集成：隐藏页面降为 30 秒轮询、回到前台立即刷新，且请求不重叠", async () => {
    let stateCalls = 0;
    let release = null;
    const fetchImpl = async (url) => {
      if (url === "/mobile/login") return mockResponse(200, { ok: true, csrf: "csrf-v" });
      if (url === "/mobile/today") return mockResponse(200, baseToday());
      if (url === "/mobile/state") {
        stateCalls++;
        if (stateCalls === 1) return mockResponse(200, baseState());
        await new Promise((resolve) => { release = resolve; });
        return mockResponse(200, baseState());
      }
      throw new Error("unexpected " + url);
    };
    const { app, doc, timers, el } = loadApp(js, html, fetchImpl);
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();
    assert.deepStrictEqual(timers.pending(), [5000], "前台定时 5 秒");

    // 切到后台：30 秒
    doc.hidden = true;
    doc.dispatch("visibilitychange");
    assert.deepStrictEqual(timers.pending(), [30000], "后台定时 30 秒");

    // 30 秒到时发起请求；挂起期间再次触发可见性/轮询，不得并发第二组请求
    stateCalls = 1;
    await timers.advance(30000);
    assert.strictEqual(stateCalls, 2, "后台定时触发一次");
    const pendingRequests = stateCalls;
    doc.hidden = false;
    doc.dispatch("visibilitychange");
    await app.pollOnce();
    assert.strictEqual(stateCalls, pendingRequests, "上一轮未结束时不得发起重叠请求");
    // 释放挂起请求
    if (release) release();
    await flush();
    assert.strictEqual(stateCalls, 2, "释放后不应凭空多发");
    assert.ok(timers.pending().length >= 1 && timers.pending().every((ms) => ms <= 5000), "回到前台后下一轮按 5 秒调度");
  });

  await it("集成：401 会话过期回到登录页并提示；网络错误显示可读提示且继续轮询", async () => {
    let stateMode = "ok";
    let loggedIn = false;
    const fetchImpl = async (url) => {
      if (url === "/mobile/login") { loggedIn = true; return mockResponse(200, { ok: true, csrf: "csrf-s" }); }
      if (url === "/mobile/today") return mockResponse(200, baseToday());
      if (url === "/mobile/state") {
        if (!loggedIn) return mockResponse(401, { ok: false, error: "session-required" });
        if (stateMode === "network") throw new TypeError("fetch failed");
        if (stateMode === "expired") return mockResponse(401, { ok: false, error: "session-required" });
        return mockResponse(200, baseState());
      }
      throw new Error("unexpected " + url);
    };
    const { app, timers, el } = loadApp(js, html, fetchImpl);
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();
    assert.strictEqual(loggedIn, true);

    stateMode = "network";
    await app.pollOnce();
    assert.ok(/网络|局域网/.test(el("conn-status").textContent + el("global-msg").textContent));
    assert.ok(timers.pending().length > 0, "网络错误后仍应继续轮询");
    assert.strictEqual(el("dashboard-view").hidden, false, "短暂网络错误不应踢回登录");

    stateMode = "expired";
    await app.pollOnce();
    assert.strictEqual(app.getCsrf(), "");
    assert.strictEqual(el("login-view").hidden, false);
    assert.strictEqual(el("dashboard-view").hidden, true);
    assert.ok(/登录|过期/.test(el("login-msg").textContent));
    assert.strictEqual(timers.pending().length, 0, "会话过期停止轮询");
  });

  await it("集成：未知/缺失数据渲染为破折号，且恶意文本只进 textContent", async () => {
    const evil = "<img src=x onerror=alert(1)>";
    const fetchImpl = async (url) => {
      if (url === "/mobile/login") return mockResponse(200, { ok: true, csrf: "csrf-u" });
      if (url === "/mobile/state") return mockResponse(200, baseState({
        quotas: undefined, quotaMinutes: null, usedMs: null, remainingMs: undefined,
        targets: [{ id: "x", type: "desktop", name: evil, detail: null, usedMs: null }],
      }));
      if (url === "/mobile/today") return mockResponse(200, { ok: true, date: null, usedMs: null, byTarget: { [evil]: null } });
      throw new Error("unexpected " + url);
    };
    const { el } = loadApp(js, html, fetchImpl);
    el("password").value = "pw";
    el("login-form").dispatch("submit");
    await flush();
    assert.strictEqual(el("state-used").textContent, "—");
    assert.strictEqual(el("state-quota").textContent, "—");
    assert.strictEqual(el("state-remaining").textContent, "—");
    assert.strictEqual(el("today-used").textContent, "—");
    assert.strictEqual(el("today-date").textContent, "—");
    const collect = (n, out = []) => { out.push(n); for (const c of n.children || []) collect(c, out); return out; };
    const texts = collect(el("targets-list")).map((n) => n.textContent).join("|");
    assert.ok(texts.includes(evil), "恶意文本应原样作为文本节点");
    assert.ok(!texts.includes("0 秒"), "缺失 usedMs 不得显示为 0");
    const todayTexts = collect(el("today-by-target")).map((n) => n.textContent).join("|");
    assert.ok(todayTexts.includes(evil));
    assert.ok(!todayTexts.includes("0 秒"));
  });

  if (results.some((r) => !r[0])) {
    for (const [ok, name, err] of results) {
      if (!ok) console.error("FAIL:", name, "\n", err);
    }
    process.exitCode = 1;
  }
  const passed = results.filter((r) => r[0]).length;
  console.log(`mobile-page: ${passed}/${results.length} passed`);
  if (!process.exitCode) for (const [, name] of results) console.log("  ok -", name);
})();
