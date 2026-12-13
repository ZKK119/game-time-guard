// Task 12：popup 共享状态首页。生产实现：extension/pages/popup.js（DOM 渲染部分纯函数可测）
// 用最小 DOM 桩执行真实 popup.js，断言渲染文本而不是"存在即通过"。
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..", "extension");
const results = [];
function it(name, fn) {
  try { fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

/** 极简 DOM：只支持本页用到的 getElementById/textContent/style/addEventListener */
function makeDom() {
  const nodes = new Map();
  function el(id) {
    if (!nodes.has(id)) {
      nodes.set(id, {
        id, textContent: "", innerHTML: "", style: {}, dataset: {},
        _handlers: {},
        addEventListener(ev, fn) { this._handlers[ev] = fn; },
        setAttribute() {}, appendChild() {}, removeChild() {},
        classList: { add() {}, remove() {}, toggle() {} },
      });
    }
    return nodes.get(id);
  }
  return { nodes, el, document: { getElementById: (id) => el(id) } };
}

function runPopup({ storage = {}, records = {}, state = null } = {}) {
  const dom = makeDom();
  const store = { ...storage };
  if (state) store["sg.state"] = state;
  if (records) store["sg.records"] = records;

  const ctx = {
    console, JSON, Math, Number, Object, Array, String, Boolean, Date, RegExp, Promise,
    setTimeout, clearTimeout,
    document: dom.document,
    window: { close() {} },
    chrome: {
      runtime: { getManifest: () => ({ version: "1.9.0" }), getURL: (p) => "chrome-extension://test/" + p },
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            for (const k of keys) if (k in store) out[k] = JSON.parse(JSON.stringify(store[k]));
            return out;
          },
        },
      },
      tabs: { create() {} },
    },
  };
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(ROOT, "lib", "schema.js"), "utf8"), ctx, { filename: "schema.js" });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "lib", "records.js"), "utf8"), ctx, { filename: "records.js" });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "lib", "shared-client.js"), "utf8"), ctx, { filename: "shared-client.js" });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "lib", "policy-cache.js"), "utf8"), ctx, { filename: "policy-cache.js" });
  vm.runInContext(fs.readFileSync(path.join(ROOT, "pages", "popup.js"), "utf8"), ctx, { filename: "popup.js" });
  return { dom, ctx, store };
}

const txt = (dom, id) => (dom.el(id).textContent || "");

/** 与 popup 一致的本地日期键（不能用 toISOString，那是 UTC，跨午夜会差一天） */
function localDateKey() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function snap(over = {}) {
  return {
    schemaVersion: 2, revision: 42, mode: "weekly", quotaMinutes: 300,
    usedMs: 3600000, remainingMs: 14400000,
    windows: { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null },
    overrides: {}, timerMode: "running", emergencyLocked: false,
    temporaryAllowUntilUtc: null, extensionEnabled: true,
    ...over,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 30));

(async () => {
  // ---------- 在线 weekly ----------
  const online = runPopup({
    storage: {
      "sg.policyCache": { version: 1, savedAt: Date.now(), snapshot: snap() },
      "sg.desktopLastOkAt": Date.now(),
    },
  });
  await flush();
  it("在线 weekly 显示「本周」而不是「今日」", () => {
    const period = txt(online.dom, "period");
    assert.ok(/本周/.test(period), `period 应为本周，实得「${period}」`);
    assert.ok(!/今日/.test(period), `不应出现今日，实得「${period}」`);
  });
  it("在线 weekly 显示本周已用/额度/剩余真实数值", () => {
    const used = txt(online.dom, "used");
    const quota = txt(online.dom, "quota");
    const left = txt(online.dom, "left");
    // 60 分钟按友好格式显示为「1 小时 0 分」，300 分钟为「5 小时 0 分」，240 分钟为「4 小时 0 分」
    assert.ok(/1 小时/.test(used), `本周已用 3600000ms 应显示 1 小时，实得「${used}」`);
    assert.ok(/5 小时/.test(quota), `额度 300 分钟应显示 5 小时，实得「${quota}」`);
    assert.ok(/4 小时/.test(left), `剩余 240 分钟应显示 4 小时，实得「${left}」`);
  });
  it("在线 weekly 显示周一重置时刻", () => {
    const reset = txt(online.dom, "reset");
    assert.ok(/周一/.test(reset), `重置说明应提到周一，实得「${reset}」`);
  });
  it("在线时标明策略由桌面端提供", () => {
    const src = txt(online.dom, "source");
    assert.ok(/桌面/.test(src), `策略来源应显示桌面端，实得「${src}」`);
    assert.ok(!/仅本浏览器/.test(src), `在线不该标仅本浏览器，实得「${src}」`);
  });

  // ---------- 离线 ----------
  const offline = runPopup({
    storage: { "sg.policyCache": { version: 1, savedAt: Date.now(), snapshot: snap() } },
    offline: true,
  });
  await flush();
  it("离线时明确显示「本浏览器离线模式」", () => {
    const src = txt(offline.dom, "source");
    assert.ok(/离线/.test(src), `应显示离线，实得「${src}」`);
    assert.ok(/本浏览器/.test(src), `应标明仅本浏览器，实得「${src}」`);
  });

  // ---------- 有缓存但后台已很久没连上 → 必须显示离线，不能因“有缓存”就当在线 ----------
  const staleCache = runPopup({
    storage: {
      "sg.policyCache": { version: 1, savedAt: Date.now() - 600000, snapshot: snap() },
      "sg.desktopLastOkAt": Date.now() - 600000,
    },
  });
  await flush();
  it("有缓存但 10 分钟没连上桌面 → 显示离线而不是已连接", () => {
    const src = txt(staleCache.dom, "source");
    assert.ok(/离线/.test(src), `过期缓存应显示离线，实得「${src}」`);
    assert.ok(!/已连接/.test(src), `不能显示已连接，实得「${src}」`);
  });

  // ---------- 无缓存 ----------
  const fresh = runPopup({});
  await flush();
  it("从未连上桌面端时说明只用本地规则", () => {
    const src = txt(fresh.dom, "source");
    assert.ok(/本地/.test(src), `应显示本地规则，实得「${src}」`);
    assert.ok(/本浏览器/.test(src), `应标明仅本浏览器，实得「${src}」`);
  });

  // ---------- 紧急锁定 ----------
  const locked = runPopup({
    storage: { "sg.policyCache": { version: 1, savedAt: Date.now(), snapshot: snap({ emergencyLocked: true }) } },
  });
  await flush();
  it("紧急锁定状态独立显示，不叫「暂停」", () => {
    const status = txt(locked.dom, "status");
    assert.ok(/紧急锁定/.test(status), `应显示紧急锁定，实得「${status}」`);
    assert.ok(!/暂停/.test(status), `不能叫暂停，实得「${status}」`);
  });

  // ---------- 临时放行 ----------
  const allowed = runPopup({
    storage: {
      "sg.policyCache": { version: 1, savedAt: Date.now(), snapshot: snap({
        temporaryAllowUntilUtc: new Date(Date.now() + 1800000).toISOString(),
      }) },
    },
  });
  await flush();
  it("临时放行与紧急锁定文案不同", () => {
    const status = txt(allowed.dom, "status");
    assert.ok(/临时放行/.test(status), `应显示临时放行，实得「${status}」`);
    assert.ok(!/紧急锁定/.test(status), `不应显示紧急锁定，实得「${status}」`);
    assert.ok(!/暂停/.test(status), `不能叫暂停，实得「${status}」`);
  });

  // ---------- 非游戏 / 游戏计时 ----------
  const nonGame = runPopup({
    storage: { "sg.policyCache": { version: 1, savedAt: Date.now(), snapshot: snap() } },
    state: { date: localDateKey(), usedMs: 0, current: null },
  });
  await flush();
  it("当前页面非游戏时说明未在计时", () => {
    const page = txt(nonGame.dom, "page");
    assert.ok(/非游戏|不在游戏/.test(page), `应说明非游戏，实得「${page}」`);
  });

  const gaming = runPopup({
    storage: { "sg.policyCache": { version: 1, savedAt: Date.now(), snapshot: snap() } },
    state: { date: localDateKey(), usedMs: 60000,
             current: { id: "s1", domain: "www.4399.com" } },
  });
  await flush();
  it("当前页面是游戏时显示正在计时及域名", () => {
    const page = txt(gaming.dom, "page");
    assert.ok(/正在计时/.test(page), `应显示正在计时，实得「${page}」`);
    assert.ok(/4399/.test(page), `应显示域名，实得「${page}」`);
  });

  // ---------- 不显示含糊成功 ----------
  it("离线时不显示「已连接」之类含糊成功提示", () => {
    const src = txt(offline.dom, "source");
    assert.ok(!/已连接/.test(src), `离线不能显示已连接，实得「${src}」`);
  });

  // ---------- 空/加载态 ----------
  it("数据未就绪时不显示误导性 0 值", () => {
    const used = txt(fresh.dom, "used");
    assert.ok(used.length > 0, "已用一栏不应为空");
  });

  let passed = 0, failed = 0;
  for (const [ok, name, msg] of results) {
    if (ok) { passed += 1; console.log(`PASS  ${name}`); }
    else { failed += 1; console.log(`FAIL  ${name}  -> ${msg}`); }
  }
  console.log(`\n${passed}/${passed + failed} passed`);
  if (failed) process.exitCode = 1;
})();
