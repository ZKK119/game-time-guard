// 核心模块测试（node 直接跑：node tests/gametime_core.test.js）
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const root = path.join(__dirname, "..", "extension", "lib");
const ctx = { console };
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of ["schema.js", "policy-engine.js", "game-timer.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, f), "utf8"), ctx, { filename: f });
}
const { SCHEMA, POLICY, TIMER } = ctx.SG;

const results = [];
function it(name, fn) {
  try { fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

// 2026-11-30 是周一
const MON_10 = new Date(2026, 10, 30, 10, 0).getTime();
const FRI_1759 = new Date(2026, 11, 4, 17, 59).getTime();
const FRI_1800 = new Date(2026, 11, 4, 18, 0).getTime();
const FRI_2100 = new Date(2026, 11, 4, 21, 0).getTime();
const SAT_0900 = new Date(2026, 11, 5, 9, 0).getTime();
const SUN_2000 = new Date(2026, 11, 6, 20, 0).getTime();
const SUN_1959 = new Date(2026, 11, 6, 19, 59).getTime();

function rules() { return SCHEMA.defaultRules(); }
function state(now) { return SCHEMA.createState(now); }
function evalAt(now, over = {}) {
  const r = { ...rules(), ...(over.rules || {}) };
  const s = { ...state(now), ...(over.state || {}) };
  return POLICY.evaluate({ now, rules: r, state: s, domain: over.domain || "" });
}

// ---------- 时间窗口 ----------
it("周一到周四全天禁止", () => {
  for (const d of [30, 1, 2, 3]) {          // 11/30 周一, 12/1 周二, 12/2 周三, 12/3 周四
    const t = new Date(2026, d >= 30 ? 10 : 11, d >= 30 ? 30 : d, 15, 0).getTime();
    assert.strictEqual(evalAt(t).decision, "BLOCK");
    assert.strictEqual(evalAt(t).reason, "outside-window");
  }
});

it("周五 17:59 禁止 / 18:00 允许 / 21:00 禁止", () => {
  assert.strictEqual(evalAt(FRI_1759).decision, "BLOCK");
  assert.strictEqual(evalAt(FRI_1800).decision, "ALLOW");
  assert.strictEqual(evalAt(FRI_2100).decision, "BLOCK");
});

it("周六 09:00 允许，周日 19:59 允许 / 20:00 禁止", () => {
  assert.strictEqual(evalAt(SAT_0900).decision, "ALLOW");
  assert.strictEqual(evalAt(SUN_1959).decision, "ALLOW");
  assert.strictEqual(evalAt(SUN_2000).decision, "BLOCK");
});

it("nextOpenAt 指向下一次开放", () => {
  const n = evalAt(MON_10).nextOpenAt;
  const d = new Date(n);
  assert.strictEqual(d.getDay(), 5);            // 周五
  assert.strictEqual(d.getHours(), 18);
  assert.strictEqual(d.getMinutes(), 0);
});

// ---------- 额度 ----------
it("额度用完拦截", () => {
  const r = evalAt(SAT_0900, { state: { usedMs: 60 * 60000 } });
  assert.strictEqual(r.decision, "BLOCK");
  assert.strictEqual(r.reason, "quota-exhausted");
});

it("剩余额度准确", () => {
  const r = evalAt(SAT_0900, { state: { usedMs: 25 * 60000 } });
  assert.strictEqual(r.remainingMs, 35 * 60000);
});

it("bonusMs 临时增加额度", () => {
  const r = evalAt(SAT_0900, { state: { usedMs: 60 * 60000, bonusMs: 15 * 60000 } });
  assert.strictEqual(r.decision, "ALLOW");
  assert.strictEqual(r.remainingMs, 15 * 60000);
});

// ---------- 优先级 ----------
it("紧急暂停优先于一切", () => {
  const r = evalAt(SAT_0900, { state: { emergencyPaused: true } });
  assert.strictEqual(r.decision, "PAUSE");
  assert.strictEqual(r.reason, "emergency");
  const r2 = evalAt(SAT_0900, {
    state: { emergencyPaused: true },
    rules: { grants: [{ from: 0, until: Number.MAX_SAFE_INTEGER, domain: "", outsideWindow: true }] },
  });
  assert.strictEqual(r2.decision, "PAUSE");     // 授权也不能覆盖
});

it("禁止规则优先于时段", () => {
  const r = evalAt(SAT_0900, { domain: "game.test", rules: { blockedDomains: ["game.test"] } });
  assert.strictEqual(r.decision, "BLOCK");
  assert.strictEqual(r.reason, "blocked-rule");
});

it("用户暂停 -> PAUSE", () => {
  const r = evalAt(SAT_0900, { state: { paused: true } });
  assert.strictEqual(r.decision, "PAUSE");
  assert.strictEqual(r.reason, "user-paused");
});

it("时段内授权 -> ALLOW grant", () => {
  const r = evalAt(SAT_0900, {
    rules: { grants: [{ from: SAT_0900 - 1000, until: SAT_0900 + 60000, domain: "", }] },
  });
  assert.strictEqual(r.decision, "ALLOW");
  assert.strictEqual(r.reason, "grant");
});

it("过期授权不生效", () => {
  const r = evalAt(SAT_0900, {
    rules: { grants: [{ from: SAT_0900 - 60000, until: SAT_0900 - 1, domain: "" }] },
  });
  assert.strictEqual(r.reason, "within-window");
});

it("时段外授权 outsideWindow 可以放行", () => {
  const r = evalAt(MON_10, {
    rules: { grants: [{ from: MON_10 - 1000, until: MON_10 + 60000, domain: "", outsideWindow: true }] },
  });
  assert.strictEqual(r.decision, "ALLOW");
  assert.strictEqual(r.reason, "grant");
});

it("时段外授权默认不能放行", () => {
  const r = evalAt(MON_10, {
    rules: { grants: [{ from: MON_10 - 1000, until: MON_10 + 60000, domain: "" }] },
  });
  assert.strictEqual(r.decision, "BLOCK");
  assert.strictEqual(r.reason, "outside-window");
});

it("额度用完后，时段内授权也不能放行", () => {
  const r = evalAt(SAT_0900, {
    state: { usedMs: 60 * 60000 },
    rules: { grants: [{ from: SAT_0900 - 1000, until: SAT_0900 + 60000, domain: "" }] },
  });
  assert.strictEqual(r.decision, "BLOCK");
  assert.strictEqual(r.reason, "quota-exhausted");
});

// ---------- 计时 ----------
it("单会话累加", () => {
  let s = state(SAT_0900);
  const t0 = SAT_0900;
  TIMER.accrue(s, t0, { domain: "a.test", anyGame: true, focused: true });
  let r = TIMER.accrue(s, t0 + 20000, { domain: "a.test", anyGame: true, focused: true });
  assert.strictEqual(s.usedMs, 20000);
  s = r.state;
});

it("暂停期间不计时", () => {
  const t0 = SAT_0900;
  const s = state(t0);
  TIMER.accrue(s, t0, { domain: "a.test", anyGame: true, focused: true });
  TIMER.accrue(s, t0 + 60000, { domain: "a.test", anyGame: true, focused: true });
  assert.strictEqual(s.usedMs, 60000);
  TIMER.pause(s, t0 + 60000);
  TIMER.accrue(s, t0 + 120000, { domain: "a.test", anyGame: true, focused: true });
  assert.strictEqual(s.usedMs, 60000, "暂停期间不应累加");
  TIMER.resume(s, t0 + 180000);
  TIMER.accrue(s, t0 + 240000, { domain: "a.test", anyGame: true, focused: true });
  assert.strictEqual(s.usedMs, 120000);
});

it("窗口不在前台不计时", () => {
  const t0 = SAT_0900;
  const s = state(t0);
  TIMER.accrue(s, t0, { domain: "a.test", anyGame: true, focused: true });
  TIMER.accrue(s, t0 + 60000, { domain: "a.test", anyGame: true, focused: false });
  assert.strictEqual(s.usedMs, 0);
});

it("多标签重叠不重复计（按时间戳，不是按标签）", () => {
  const t0 = SAT_0900;
  const s = state(t0);
  // 同一时刻两个标签：仍只按墙钟累加
  TIMER.accrue(s, t0, { domain: "a.test", anyGame: true, focused: true });
  TIMER.accrue(s, t0 + 10000, { domain: "a.test", anyGame: true, focused: true });
  TIMER.accrue(s, t0 + 20000, { domain: "b.test", anyGame: true, focused: true });
  assert.strictEqual(s.usedMs, 20000);
});

it("切换游戏会切分会话", () => {
  const t0 = SAT_0900;
  const s = state(t0);
  TIMER.accrue(s, t0, { domain: "a.test", anyGame: true, focused: true });
  TIMER.accrue(s, t0 + 10000, { domain: "b.test", anyGame: true, focused: true });
  assert.strictEqual(s.sessions.length, 1);
  assert.strictEqual(s.sessions[0].domain, "a.test");
  assert.strictEqual(s.current.domain, "b.test");
});

it("超长间隔（休眠）不补记并留痕", () => {
  const t0 = SAT_0900;
  const s = state(t0);
  TIMER.accrue(s, t0, { domain: "a.test", anyGame: true, focused: true });
  const r = TIMER.accrue(s, t0 + 30 * 60000, { domain: "a.test", anyGame: true, focused: true });
  assert.strictEqual(s.usedMs, 0);
  assert.strictEqual(r.anomaly, "gap");
  assert.strictEqual(s.anomalies.length, 1);
});

it("浏览器重启：不补记关闭期间，标记 stale", () => {
  const t0 = SAT_0900;
  const s = state(t0);
  TIMER.accrue(s, t0, { domain: "a.test", anyGame: true, focused: true });
  TIMER.accrue(s, t0 + 60000, { domain: "a.test", anyGame: true, focused: true });
  const { anomaly } = TIMER.recover(s, t0 + 3600000);
  assert.strictEqual(anomaly, "stale");
  assert.strictEqual(s.usedMs, 60000, "关闭期间不应计入");
  assert.strictEqual(s.current, null);
});

it("recover 之后正常结算仍能累加（回归：曾把 lastTickAt 无条件重置，导致永远记 0 分钟）", () => {
  const t0 = SAT_0900;
  const s = state(t0);
  TIMER.accrue(s, t0, { domain: "a.test", anyGame: true, focused: true });
  const recovered = TIMER.recover(s, t0 + 60000).state;
  const res = TIMER.accrue(recovered, t0 + 60000, { domain: "a.test", anyGame: true, focused: true });
  assert.strictEqual(res.delta, 60000, "正常一跳应该记 60 秒");
  assert.strictEqual(recovered.usedMs, 60000);
});

it("跨天重置并归档会话", () => {
  const t0 = SAT_0900;
  const s = state(t0);
  TIMER.accrue(s, t0, { domain: "a.test", anyGame: true, focused: true });
  TIMER.accrue(s, t0 + 60000, { domain: "a.test", anyGame: true, focused: true });
  const { state: next, anomaly } = TIMER.recover(s, t0 + 86400000);
  assert.strictEqual(anomaly, "day-rollover");
  assert.strictEqual(next.usedMs, 0);
  assert.strictEqual(next.date, SCHEMA.dateKey(t0 + 86400000));
  assert.strictEqual(next.sessions.length, 1);
});

it("剩余额度计算", () => {
  const s = state(SAT_0900);
  s.usedMs = 10 * 60000;
  assert.strictEqual(TIMER.remainingMs(s, rules()), 50 * 60000);
});

// ---------- 输出 ----------
let failed = 0;
for (const [ok, name, msg] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
  if (!ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
