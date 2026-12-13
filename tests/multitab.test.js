// Task 9：多游戏标签会话追踪。生产实现：extension/lib/session-tracker.js（浏览器）与同名纯算法。
// 断言口径用独立 oracle：按 UTC 半开区间并集算实际墙钟时间。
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

// ---------- 独立 oracle：区间并集（不调用被测实现） ----------
function unionMs(intervals) {
  const parts = intervals
    .filter(([s, e]) => e > s)
    .map(([s, e]) => [s, e])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let start = null;
  let end = null;
  for (const [s, e] of parts) {
    if (start === null) { start = s; end = e; continue; }
    if (s <= end) { end = Math.max(end, e); continue; }
    total += end - start;
    start = s; end = e;
  }
  return start === null ? total : total + end - start;
}

function loadTracker() {
  const ctx = { console, Math, Number, Object, Array, String, Boolean, JSON, Date };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  const file = path.join(ROOT, "lib", "session-tracker.js");
  assert.ok(fs.existsSync(file), "缺少 extension/lib/session-tracker.js");
  vm.runInContext(fs.readFileSync(file, "utf8"), ctx, { filename: "session-tracker.js" });
  assert.ok(ctx.SG && ctx.SG.SESSIONS, "session-tracker 未导出 SG.SESSIONS");
  return ctx.SG.SESSIONS;
}

// ======================================================================
it("两个游戏标签重叠 10 秒只产出 10 秒（并集口径）", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 0 });
  SESSIONS.touch(t, { tabId: 2, host: "b.example", now: 0 });
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 10000 });
  SESSIONS.touch(t, { tabId: 2, host: "b.example", now: 10000 });
  const closed = SESSIONS.closeAll(t, 10000);
  assert.strictEqual(unionMs(closed.map((s) => [s.startUtcMs, s.endUtcMs])), 10000,
    `并集应为 10000，实得 ${JSON.stringify(closed)}`);
});

it("一个标签关闭后另一个继续计时", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 0 });
  SESSIONS.touch(t, { tabId: 2, host: "b.example", now: 0 });
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 5000 });
  const closedA = SESSIONS.remove(t, 1, 5000);
  assert.ok(closedA, "关闭 tab 1 应产出会话");
  assert.strictEqual(closedA.endUtcMs, 5000);
  SESSIONS.touch(t, { tabId: 2, host: "b.example", now: 10000 });
  const rest = SESSIONS.closeAll(t, 10000);
  assert.strictEqual(rest.length, 1, "应只剩 tab 2 的会话");
  assert.strictEqual(unionMs([[closedA.startUtcMs, closedA.endUtcMs],
                              [rest[0].startUtcMs, rest[0].endUtcMs]]), 10000);
});

it("最后一个游戏标签关闭后会话结束，不再累计", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 0 });
  const closed = SESSIONS.remove(t, 1, 4000);
  assert.strictEqual(closed.endUtcMs, 4000);
  assert.strictEqual(SESSIONS.activeCount(t), 0);
  // 之后再回到同一游戏：必须开一个全新会话，不能把已关闭区间"续上"
  const reopened = SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 9000 });
  assert.ok(reopened.opened, "重新进入应开新会话");
  assert.notStrictEqual(reopened.session.sessionId, closed.sessionId);
  assert.strictEqual(reopened.session.startUtcMs, 9000);
  const later = SESSIONS.closeAll(t, 10000);
  const pairs = [closed, ...later].map((x) => [x.startUtcMs, x.endUtcMs]);
  assert.strictEqual(unionMs(pairs), 4000 + 1000, "两段不连续区间不能补记中间空档");
});

it("非游戏导航结束该标签的会话", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 0 });
  const closed = SESSIONS.leave(t, 1, 3000);
  assert.strictEqual(closed.endUtcMs, 3000);
  const after = SESSIONS.closeAll(t, 6000);
  assert.strictEqual(after.length, 0, "离开后不应还有活动会话");
});

it("后台/非活动标签仍保留会话（存在即计时）", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 0 });
  SESSIONS.touch(t, { tabId: 2, host: "b.example", now: 0 });
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 2000 });
  SESSIONS.touch(t, { tabId: 2, host: "b.example", now: 2000 });
  assert.strictEqual(SESSIONS.activeCount(t), 2, "两个标签都应存活");
  const closed = SESSIONS.closeAll(t, 2000);
  assert.strictEqual(closed.length, 2);
});

it("同一标签导航到第二个游戏时切成两个会话，不重复计时", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  const collected = [];
  const track = (args) => { const r = SESSIONS.touch(t, args); if (r.closed) collected.push(r.closed); return r; };
  track({ tabId: 1, host: "a.example", now: 0 });
  track({ tabId: 1, host: "a.example", now: 1000 });
  track({ tabId: 1, host: "b.example", now: 1000 });
  track({ tabId: 1, host: "b.example", now: 3000 });
  const closed = collected.concat(SESSIONS.closeAll(t, 3000));
  const byHost = {};
  for (const s of closed) byHost[s.target] = (byHost[s.target] || 0) + (s.endUtcMs - s.startUtcMs);
  assert.strictEqual(byHost["a.example"], 1000);
  assert.strictEqual(byHost["b.example"], 2000);
  assert.strictEqual(unionMs(closed.map((s) => [s.startUtcMs, s.endUtcMs])), 3000);
});

it("长时间断档（休眠/关机）不补记，按最后活动时刻截断并留痕", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 0 });
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 5000 });
  const closed = SESSIONS.sweep(t, 5000 + 3600000, { maxGapMs: 120000 });
  const total = unionMs(closed.map((s) => [s.startUtcMs, s.endUtcMs]));
  assert.strictEqual(total, 5000, `断档不应补记，实得 ${total}`);
  assert.ok(t.anomalies.length >= 1, "断档应留痕");
  assert.strictEqual(t.anomalies[0].kind, "gap");
});

it("sweep 按存活标签清理幽灵会话（Worker 重启后 tab 已不存在）", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 0 });
  SESSIONS.touch(t, { tabId: 2, host: "b.example", now: 0 });
  const closed = SESSIONS.sweep(t, 2000, { liveTabIds: [2], maxGapMs: 120000 });
  assert.strictEqual(closed.length, 1, "只有不存在的 tab 1 应被关闭");
  assert.strictEqual(closed[0].tabId, 1);
  assert.strictEqual(closed[0].endUtcMs, 2000);
  assert.strictEqual(SESSIONS.activeCount(t), 1);
});

it("UTC 区间字段完整且可变体安全（sessionId/target/source 稳定）", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  SESSIONS.touch(t, { tabId: 7, host: "a.example", now: 1000, source: "web" });
  const closed = SESSIONS.closeAll(t, 4000);
  assert.strictEqual(closed.length, 1);
  const s = closed[0];
  assert.ok(s.sessionId && s.sessionId.length > 0, "缺 sessionId");
  assert.strictEqual(typeof s.startUtcMs, "number");
  assert.strictEqual(typeof s.endUtcMs, "number");
  assert.strictEqual(s.startUtcMs, 1000);
  assert.strictEqual(s.endUtcMs, 4000);
  assert.strictEqual(s.target, "a.example");
  assert.strictEqual(s.source, "web");
  assert.strictEqual(s.tabId, 7);
});

it("对同一秒重复 touch 不产生零长度或重复区间", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 1000 });
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 1000 });
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 1000 });
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 2000 });
  const closed = SESSIONS.closeAll(t, 2000);
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].startUtcMs, 1000);
  assert.strictEqual(closed[0].endUtcMs, 2000);
  assert.strictEqual(unionMs(closed.map((s) => [s.startUtcMs, s.endUtcMs])), 1000);
});

it("序列化后可恢复：浏览器重启重建会话而不补记关闭期间时间", () => {
  const SESSIONS = loadTracker();
  const t = SESSIONS.create();
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 0 });
  SESSIONS.touch(t, { tabId: 1, host: "a.example", now: 5000 });
  const saved = JSON.parse(JSON.stringify(SESSIONS.serialize(t)));
  const restored = SESSIONS.deserialize(saved);
  assert.strictEqual(SESSIONS.activeCount(restored), 1);
  const closed = SESSIONS.sweep(restored, 5000 + 120001, { liveTabIds: [1], maxGapMs: 120000 });
  assert.strictEqual(unionMs(closed.map((s) => [s.startUtcMs, s.endUtcMs])), 5000);
});

// ======================================================================
let passed = 0;
let failed = 0;
for (const [ok, name, msg] of results) {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); }
  else { failed += 1; console.log(`FAIL  ${name}  -> ${msg}`); }
}
console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
