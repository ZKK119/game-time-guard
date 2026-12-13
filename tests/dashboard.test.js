// Task 13：家长设置分组 + 共享只读说明。
// 结构断言读真实 dashboard.html；文案/作用域断言用真实 dashboard.js 的纯函数（若导出）。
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

const html = fs.readFileSync(path.join(ROOT, "pages", "dashboard.html"), "utf8");

/** 按需求约定的五个分组 */
const REQUIRED_GROUPS = ["概要", "网页识别", "网页显示", "记录与诊断", "安全"];

function tabLabels() {
  const nav = /<nav class="tabs">([\s\S]*?)<\/nav>/.exec(html);
  assert.ok(nav, "找不到 tabs 导航");
  return [...nav[1].matchAll(/data-tab="[^"]+"[^>]*>([^<]+)</g)].map((m) => m[1].trim());
}

function viewIds() {
  return [...html.matchAll(/id="view-([a-z0-9]+)"/g)].map((m) => m[1]);
}

// ---------- 结构 ----------
it("导航分成「概要/网页识别/网页显示/记录与诊断/安全」五个分组", () => {
  const labels = tabLabels();
  for (const g of REQUIRED_GROUPS) {
    assert.ok(labels.includes(g), `缺少分组「${g}」，实有 ${JSON.stringify(labels)}`);
  }
});

it("每个分组都有对应视图面板（不是空标签）", () => {
  const labels = tabLabels();
  const ids = viewIds();
  // 概要 -> overview, 网页识别 -> identify, 网页显示 -> display, 记录与诊断 -> records, 安全 -> security
  const expected = { "概要": "overview", "网页识别": "identify", "网页显示": "display",
                     "记录与诊断": "records", "安全": "security" };
  for (const g of REQUIRED_GROUPS) {
    assert.ok(labels.includes(g), `缺少分组「${g}」`);
    assert.ok(ids.includes(expected[g]), `分组「${g}」缺少视图 view-${expected[g]}，实有 ${JSON.stringify(ids)}`);
  }
});

it("概要视图含桌面 revision / 同步时间 / 离线队列 / 策略来源占位", () => {
  const m = /id="view-overview"([\s\S]*?)<\/section>/.exec(html);
  assert.ok(m, "找不到 view-overview");
  const body = m[1];
  for (const id of ["ov-source", "ov-revision", "ov-sync-age", "ov-queue"]) {
    assert.ok(body.includes(`id="${id}"`), `概要视图缺少 #${id}`);
  }
});

it("概览清楚区分桌面权威策略和本地离线备用规则", () => {
  const m = /id="view-overview"([\s\S]*?)<\/section>/.exec(html);
  assert.ok(m, "找不到概览");
  assert.ok(/本地离线备用规则/.test(m[1]), "必须明确这里编辑的是本地备用规则");
  const js = fs.readFileSync(path.join(ROOT, "pages", "dashboard.js"), "utf8");
  assert.ok(js.includes("下方本地规则在线时不生效"), "在线状态要说明本地规则仅用于离线兜底");
});

it("安全分组保留口令与恢复码入口", () => {
  const m = /id="view-security"([\s\S]*?)<\/section>/.exec(html);
  assert.ok(m, "找不到 view-security");
  assert.ok(/口令|密码/.test(m[1]), "安全视图应保留口令入口");
  assert.ok(/恢复码/.test(m[1]), "安全视图应保留恢复码");
});

it("记录与诊断保留导出/诊断入口", () => {
  const m = /id="view-records"([\s\S]*?)<\/section>/.exec(html);
  assert.ok(m, "找不到 view-records");
  assert.ok(/导出|CSV/i.test(m[1]), "记录视图应保留导出");
});

it("网页识别分组保留名单编辑入口", () => {
  const m = /id="view-identify"([\s\S]*?)<\/section>/.exec(html);
  assert.ok(m, "找不到 view-identify");
  assert.ok(/名单|域名/.test(m[1]), "识别视图应保留名单编辑");
});

const SNAP = {
  schemaVersion: 2, revision: 42, mode: "weekly", quotaMinutes: 300,
  usedMs: 3600000, remainingMs: 14400000,
  windows: { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null },
  overrides: {}, timerMode: "running", emergencyLocked: false,
  temporaryAllowUntilUtc: null, extensionEnabled: true,
};

it("dashboard HTML 中所有 id 唯一，概要状态节点都有真实绑定", () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const duplicates = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert.deepStrictEqual(duplicates, [], `重复 ID：${duplicates.join(", ")}`);
  const js = fs.readFileSync(path.join(ROOT, "pages", "dashboard.js"), "utf8");
  for (const id of ["ov-usage", "ov-left", "ov-status"]) {
    assert.ok(js.includes(`"${id}"`), `dashboard.js 没有给 #${id} 赋值`);
  }
  assert.ok(js.includes('set("ov-usage"'), "用量字段必须绑定到概览");
  assert.ok(js.includes('set("ov-left"'), "剩余字段必须绑定到概览");
  assert.ok(js.includes('set("ov-status"'), "当前状态必须绑定到概览");
});

it("在线时策略字段、临时额度和紧急锁定操作控件均不可写", () => {
  const M = loadDashboardModel();
  const access = M.controlAccess({ state: "connected", snapshot: SNAP });
  assert.strictEqual(access.desktopPolicyDisabled, true);
  assert.strictEqual(access.localQuotaActionsDisabled, true);
  assert.strictEqual(access.localEmergencyDisabled, true);
  const offline = M.controlAccess({ state: "offline", snapshot: SNAP });
  assert.strictEqual(offline.desktopPolicyDisabled, false);
  assert.strictEqual(offline.localQuotaActionsDisabled, false);
  assert.strictEqual(offline.localEmergencyDisabled, false);
  const js = fs.readFileSync(path.join(ROOT, "pages", "dashboard.js"), "utf8");
  assert.ok(js.includes("el.disabled = access.desktopPolicyDisabled"), "策略控件 disabled 状态没有绑定到在线权限");
  assert.ok(js.includes("el.disabled = access.localQuotaActionsDisabled"), "额度操作 disabled 状态没有绑定到在线权限");
  assert.ok(js.includes("el.disabled = access.localEmergencyDisabled"), "紧急锁定 disabled 状态没有绑定到在线权限");
  assert.ok(js.includes("if (access.desktopPolicyDisabled)"), "规则保存 handler 必须防止在线写本地策略");
  assert.ok(js.includes("if (access.localEmergencyDisabled)"), "锁定 handler 必须防止在线本地锁定");
});

it("记录页深色主题文字和图表使用可读的高对比颜色", () => {
  const css = fs.readFileSync(path.join(ROOT, "pages", "dashboard.css"), "utf8");
  assert.ok(/\.bar-row \.track[^}]*background:\s*#[0-9a-f]{3,6}/i.test(css), "缺少图表轨道深色覆盖");
  assert.ok(/\.bar-row \.ms[^}]*color:\s*var\\(--muted\\)|\.bar-row \.ms[^}]*color:\s*#[0-9a-f]{3,6}/i.test(css), "记录数字颜色未适配深色背景");
  assert.ok(/\.log-row \.t[^}]*color:\s*var\\(--muted\\)|\.log-row \.t[^}]*color:\s*#[0-9a-f]{3,6}/i.test(css), "日志时间颜色未适配深色背景");
});

// ---------- 行为（用真实 dashboard.js 的纯函数） ----------
function loadDashboardModel() {
  const ctx = {
    console, JSON, Math, Number, Object, Array, String, Boolean, Date, RegExp, Promise, Set, Map,
    setTimeout, clearTimeout,
  };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  const file = path.join(ROOT, "pages", "dashboard-model.js");
  assert.ok(fs.existsSync(file), "缺少 extension/pages/dashboard-model.js（分组与只读规则的纯模型）");
  vm.runInContext(fs.readFileSync(file, "utf8"), ctx, { filename: "dashboard-model.js" });
  assert.ok(ctx.SG && ctx.SG.DASHBOARD_MODEL, "dashboard-model 未导出 SG.DASHBOARD_MODEL");
  return ctx.SG.DASHBOARD_MODEL;
}



it("三种连接状态的策略来源说明互不相同且不冒充已同步", () => {
  const M = loadDashboardModel();
  const connected = M.sourceInfo({ state: "connected", snapshot: SNAP, now: 1000 });
  const offline = M.sourceInfo({ state: "offline", snapshot: SNAP, now: 1000 });
  const unpaired = M.sourceInfo({ state: "unpaired", snapshot: null, now: 1000 });
  const texts = [connected.text, offline.text, unpaired.text];
  assert.strictEqual(new Set(texts).size, 3, `三种状态文案必须不同，实得 ${JSON.stringify(texts)}`);
  assert.ok(/桌面/.test(connected.text), `在线应指向桌面端，实得「${connected.text}」`);
  assert.ok(/离线/.test(offline.text), `离线应明确，实得「${offline.text}」`);
  assert.ok(/未配对|未连接|本地/.test(unpaired.text), `未配对应说明，实得「${unpaired.text}」`);
});

it("在线时桌面策略项只读；网页名单/文案仍可编辑", () => {
  const M = loadDashboardModel();
  const perms = M.fieldPermissions({ state: "connected", snapshot: SNAP });
  // 桌面权威字段：只读
  for (const f of ["dailyMinutes", "weeklyMinutes", "quotaMode", "windows", "timerMode",
                   "emergencyLocked", "temporaryAllowUntil"]) {
    assert.strictEqual(perms[f], "readonly", `在线时 ${f} 应只读，实得 ${perms[f]}`);
  }
  // 网页专属字段：仍可编辑
  for (const f of ["gameDomains", "allowDomains", "blockedDomains", "titleKeywords",
                   "threshold", "hudCorner", "hudScale", "noticeText"]) {
    assert.ok(perms[f] !== "readonly", `在线时 ${f} 应仍可编辑，实得 ${perms[f]}`);
  }
});

it("离线时桌面策略项标注仅本浏览器作用域", () => {
  const M = loadDashboardModel();
  const perms = M.fieldPermissions({ state: "offline", snapshot: SNAP });
  for (const f of ["dailyMinutes", "windows", "emergencyLocked"]) {
    assert.strictEqual(perms[f], "local-scope", `离线时 ${f} 应为 local-scope，实得 ${perms[f]}`);
  }
});

it("未配对时全部是本地作用域", () => {
  const M = loadDashboardModel();
  const perms = M.fieldPermissions({ state: "unpaired", snapshot: null });
  for (const f of ["dailyMinutes", "windows", "gameDomains", "emergencyLocked"]) {
    assert.strictEqual(perms[f], "local-scope", `未配对时 ${f} 应为 local-scope，实得 ${perms[f]}`);
  }
});

it("在线时本地紧急锁定不能显示成功状态（必须提示去桌面端）", () => {
  const M = loadDashboardModel();
  const r = M.localEmergencyAttempt({ state: "connected", snapshot: SNAP });
  assert.strictEqual(r.allowed, false, "在线时不应允许本地改紧急锁定");
  assert.ok(/桌面/.test(r.message), `应提示去桌面端操作，实得「${r.message}」`);
});

it("离线时本地紧急锁定允许但标注仅本浏览器", () => {
  const M = loadDashboardModel();
  const r = M.localEmergencyAttempt({ state: "offline", snapshot: SNAP });
  assert.strictEqual(r.allowed, true, "离线时应允许本地紧急锁定");
  assert.ok(/仅本浏览器/.test(r.message), `应标注仅本浏览器，实得「${r.message}」`);
});

it("概要能显示同步时间与离线队列条数", () => {
  const M = loadDashboardModel();
  const info = M.overviewInfo({
    state: "offline", snapshot: SNAP, now: 1000 + 125000,
    savedAt: 1000, queueCount: 7,
  });
  assert.strictEqual(info.revision, 42, "应显示桌面 revision");
  assert.ok(/2 分钟|125 秒|同步/.test(info.syncAge), `应显示同步时长，实得「${info.syncAge}」`);
  assert.ok(/7/.test(info.queueText), `应显示队列条数 7，实得「${info.queueText}」`);
});

it("术语统一：周额度时标题用「本周」，不出现「每日」", () => {
  const M = loadDashboardModel();
  const t = M.quotaTerms({ mode: "weekly" });
  assert.strictEqual(t.unit, "本周");
  assert.strictEqual(t.quotaLabel, "每周额度");
  const d = M.quotaTerms({ mode: "daily" });
  assert.strictEqual(d.unit, "今日");
  assert.strictEqual(d.quotaLabel, "每日额度");
});

it("错误状态给出可执行诊断建议而不是只显示错误码", () => {
  const M = loadDashboardModel();
  for (const err of ["bad-token", "unsupported-version", "unavailable"]) {
    const d = M.diagnose(err);
    assert.ok(d && d.advice && d.advice.length > 6, `${err} 应给出诊断建议，实得 ${JSON.stringify(d)}`);
  }
});

// ---------- dashboard.js 迁移与回归 ----------
it("dashboard.js 已按新分组切换视图，且保留旧交互入口", () => {
  const js = fs.readFileSync(path.join(ROOT, "pages", "dashboard.js"), "utf8");
  assert.ok(/data-tab/.test(js) || /switchView|showView/.test(js), "应有视图切换逻辑");
  for (const keep of ["恢复码", "导出", "CSV", "口令"]) {
    assert.ok(js.includes(keep), `dashboard.js 丢了既有能力：${keep}`);
  }
});

let passed = 0, failed = 0;
for (const [ok, name, msg] of results) {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); }
  else { failed += 1; console.log(`FAIL  ${name}  -> ${msg}`); }
}
console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
