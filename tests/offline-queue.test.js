// Task 10：策略缓存 + 离线用量队列。
// 生产实现：extension/lib/policy-cache.js、extension/lib/offline-queue.js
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

function loadLib(file, exportName) {
  const ctx = { console, Math, Number, Object, Array, String, Boolean, JSON, Date, Set, Map, RegExp };
  ctx.globalThis = ctx;
  ctx.self = ctx;
  vm.createContext(ctx);
  const full = path.join(ROOT, "lib", file);
  assert.ok(fs.existsSync(full), `缺少 extension/lib/${file}`);
  vm.runInContext(fs.readFileSync(full, "utf8"), ctx, { filename: file });
  assert.ok(ctx.SG && ctx.SG[exportName], `${file} 未导出 ${exportName}`);
  return (ctx.SG.POLICY_CACHE && ctx.SG.OUTBOX)
    ? { ...ctx.SG.POLICY_CACHE, ...ctx.SG.OUTBOX, _ctx: ctx }
    : ctx.SG[exportName];
}

function loadCache() {
  const ctx = { console, Math, Number, Object, Array, String, Boolean, JSON, Date, Set, Map, RegExp };
  ctx.globalThis = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  const f = path.join(ROOT, "lib", "policy-cache.js");
  assert.ok(fs.existsSync(f), "缺少 extension/lib/policy-cache.js");
  vm.runInContext(fs.readFileSync(f, "utf8"), ctx, { filename: "policy-cache.js" });
  assert.ok(ctx.SG && ctx.SG.POLICY_CACHE, "policy-cache 未导出 SG.POLICY_CACHE");
  return ctx.SG.POLICY_CACHE;
}

function loadOutbox() {
  const ctx = { console, Math, Number, Object, Array, String, Boolean, JSON, Date, Set, Map, RegExp };
  ctx.globalThis = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  const f = path.join(ROOT, "lib", "offline-queue.js");
  assert.ok(fs.existsSync(f), "缺少 extension/lib/offline-queue.js");
  vm.runInContext(fs.readFileSync(f, "utf8"), ctx, { filename: "offline-queue.js" });
  assert.ok(ctx.SG && ctx.SG.OUTBOX, "offline-queue 未导出 SG.OUTBOX");
  return ctx.SG.OUTBOX;
}

function snap(revision, over = {}) {
  return {
    schemaVersion: 2, revision, mode: "weekly", quotaMinutes: 300,
    usedMs: 60000, remainingMs: 240000,
    windows: { mon: null, tue: null, wed: null, thu: null, fri: null, sat: null, sun: null },
    overrides: {}, timerMode: "running", emergencyLocked: false,
    temporaryAllowUntilUtc: null, extensionEnabled: true,
    ...over,
  };
}

function interval(eventId, startUtcMs, endUtcMs, over = {}) {
  return {
    eventId, sessionId: "sess-1",
    startUtc: new Date(startUtcMs).toISOString().replace(".000Z", "Z"),
    endUtc: new Date(endUtcMs).toISOString().replace(".000Z", "Z"),
    source: "web", target: "a.example", ...over,
  };
}

// ===================== 策略缓存 =====================
it("在线快照的周额度/时段/锁定优先于本地规则与旧缓存", () => {
  const C = loadCache();
  // 本地规则说：每日 60 分钟、未锁定。旧缓存是 revision 5 的每周 300 分钟。
  const localRules = { emergencyLocked: false, weeklyMinutes: 60, dailyMinutes: 60 };
  let cache = C.create();
  cache = C.save(cache, snap(5), 1000).cache;
  // 桌面端此刻的权威策略：revision 6、每周 240 分钟、已锁定
  const live = snap(6, { quotaMinutes: 240, emergencyLocked: true, mode: "weekly" });
  const eff = C.effective(cache, live);
  assert.strictEqual(eff.source, "desktop");
  assert.strictEqual(eff.offline, false);
  assert.strictEqual(eff.snapshot.mode, "weekly", "必须用桌面口径，不能用本地每日");
  assert.strictEqual(eff.snapshot.quotaMinutes, 240, "必须用桌面最新额度，不能用旧缓存 300 或本地 60");
  assert.strictEqual(eff.snapshot.emergencyLocked, true, "必须用桌面锁定状态，不能用本地 false");
  assert.notStrictEqual(eff.snapshot.quotaMinutes, localRules.weeklyMinutes);
});

it("离线时使用最后有效快照，并明确标注仅本浏览器", () => {
  const C = loadCache();
  let cache = C.create();
  cache = C.save(cache, snap(7), 1000).cache;
  const eff = C.effective(cache, null, 5000);
  assert.strictEqual(eff.source, "desktop-cached");
  assert.strictEqual(eff.offline, true);
  assert.strictEqual(eff.snapshot.revision, 7);
  assert.ok(/仅本浏览器|离线/.test(eff.note), `离线说明缺失：${eff.note}`);
});

it("没有任何缓存时退回本地规则并说明", () => {
  const C = loadCache();
  const eff = C.effective(C.create(), null, 1000);
  assert.strictEqual(eff.source, "local");
  assert.strictEqual(eff.snapshot, null);
  assert.ok(eff.note && eff.note.length > 0);
});

it("revision 变小时拒绝覆盖（不能静默回退到旧策略）", () => {
  const C = loadCache();
  let cache = C.create();
  cache = C.save(cache, snap(9), 1000).cache;
  const res = C.save(cache, snap(4), 2000);
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, "stale-revision");
  assert.strictEqual(res.cache.snapshot.revision, 9, "缓存必须保持较新版本");
});

it("revision 相同但内容不同 → 报告冲突，不静默覆盖", () => {
  const C = loadCache();
  let cache = C.create();
  cache = C.save(cache, snap(9, { quotaMinutes: 300 }), 1000).cache;
  const res = C.save(cache, snap(9, { quotaMinutes: 45 }), 2000);
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, "revision-conflict");
  assert.strictEqual(res.cache.snapshot.quotaMinutes, 300);
});

it("revision 相同时改定时状态（usedMs/remainingMs/lock）不当作冲突", () => {
  const C = loadCache();
  let cache = C.create();
  cache = C.save(cache, snap(9), 1000).cache;
  const res = C.save(cache, snap(9, { usedMs: 120000, remainingMs: 180000, emergencyLocked: true }), 2000);
  assert.strictEqual(res.ok, true, `定时字段更新应接受，实得 ${res.error}`);
  assert.strictEqual(res.cache.snapshot.emergencyLocked, true);
  assert.strictEqual(res.cache.snapshot.usedMs, 120000);
});

it("revision 变大时正常接受并记录时间戳", () => {
  const C = loadCache();
  let cache = C.create();
  cache = C.save(cache, snap(9), 1000).cache;
  const res = C.save(cache, snap(10), 3000);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.cache.snapshot.revision, 10);
  assert.strictEqual(res.cache.savedAt, 3000);
});

it("缓存可序列化并在浏览器重启后恢复", () => {
  const C = loadCache();
  let cache = C.create();
  cache = C.save(cache, snap(11), 1000).cache;
  const restored = C.deserialize(JSON.parse(JSON.stringify(C.serialize(cache))));
  assert.strictEqual(restored.snapshot.revision, 11);
  assert.strictEqual(C.effective(restored, null, 2000).snapshot.revision, 11);
});

it("缓存里不保存配对码/口令类字段", () => {
  const C = loadCache();
  const dirty = snap(3, { token: "SECRETTOKEN", bridgeToken: "SECRET2", password: "pw" });
  const cache = C.save(C.create(), dirty, 1000).cache;
  const text = JSON.stringify(C.serialize(cache));
  assert.ok(!text.includes("SECRETTOKEN"), "缓存泄漏了 token");
  assert.ok(!text.includes("SECRET2"), "缓存泄漏了 bridgeToken");
  assert.ok(!text.includes("\"pw\""), "缓存泄漏了 password");
});

// ===================== 离线队列 =====================
it("入队后可读出待发送事件", () => {
  const Q = loadOutbox();
  let q = Q.create();
  const r = Q.enqueue(q, interval("e1", 0, 10000), 1000);
  assert.strictEqual(r.ok, true);
  q = r.queue;
  const p = Q.pending(q);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].eventId, "e1");
});

it("重复 eventId 入队不会产生两条（幂等）", () => {
  const Q = loadOutbox();
  let q = Q.create();
  q = Q.enqueue(q, interval("e1", 0, 10000), 1000).queue;
  q = Q.enqueue(q, interval("e1", 0, 10000), 2000).queue;
  assert.strictEqual(Q.pending(q).length, 1);
  assert.strictEqual(Q.stats(q).duplicates, 1);
});

it("确认后按游标移除且不重复发送", () => {
  const Q = loadOutbox();
  let q = Q.create();
  q = Q.enqueue(q, interval("e1", 0, 10000), 1000).queue;
  q = Q.enqueue(q, interval("e2", 10000, 20000), 2000).queue;
  assert.strictEqual(Q.pending(q).length, 2);
  q = Q.ack(q, "e1").queue;
  const p = Q.pending(q);
  assert.strictEqual(p.length, 1);
  assert.strictEqual(p[0].eventId, "e2");
  // 再次确认同一条不应出错或复活
  q = Q.ack(q, "e1").queue;
  assert.strictEqual(Q.pending(q).length, 1);
});

it("乱序确认也不丢事件", () => {
  const Q = loadOutbox();
  let q = Q.create();
  for (const id of ["e1", "e2", "e3"]) q = Q.enqueue(q, interval(id, 0, 1000), 1000).queue;
  q = Q.ack(q, "e3").queue;
  q = Q.ack(q, "e1").queue;
  const ids = Q.pending(q).map((e) => e.eventId);
  assert.strictEqual(JSON.stringify(ids), JSON.stringify(["e2"]), `乱序 ack 后应只剩 e2，实得 ${ids}`);
});

it("重试有指数退避且有上限", () => {
  const Q = loadOutbox();
  let q = Q.create();
  q = Q.enqueue(q, interval("e1", 0, 10000), 1000).queue;
  const base = 1000;
  const cap = 60000;
  q = Q.fail(q, "e1", 1000, { baseMs: base, capMs: cap }).queue;
  const after1 = Q.dueAt(q, "e1");
  q = Q.fail(q, "e1", 2000, { baseMs: base, capMs: cap }).queue;
  const after2 = Q.dueAt(q, "e1");
  for (let i = 0; i < 20; i++) q = Q.fail(q, "e1", 3000 + i, { baseMs: base, capMs: cap }).queue;
  const afterMany = Q.dueAt(q, "e1");
  assert.ok(after2 >= after1, "退避不应缩短");
  assert.ok(afterMany - (3000 + 19) <= cap, `退避超过上限：${afterMany}`);
});

it("未到退避时间的条目不应被取出", () => {
  const Q = loadOutbox();
  let q = Q.create();
  q = Q.enqueue(q, interval("e1", 0, 10000), 1000).queue;
  q = Q.fail(q, "e1", 1000, { baseMs: 10000, capMs: 60000 }).queue;
  assert.strictEqual(Q.pending(q, 5000).length, 0, "退避未到期不该取出");
  assert.strictEqual(Q.pending(q, 12000).length, 1, "退避到期后应取出");
});

it("队列有上限，超出时丢弃最旧的并记录", () => {
  const Q = loadOutbox();
  let q = Q.create();
  const max = 50;
  for (let i = 0; i < max + 10; i++) {
    q = Q.enqueue(q, interval(`e${i}`, i * 1000, i * 1000 + 500), i, { maxEvents: max }).queue;
  }
  assert.strictEqual(Q.pending(q).length, max);
  assert.ok(Q.stats(q).dropped >= 10, `应记录丢弃数，实得 ${Q.stats(q).dropped}`);
  const ids = Q.pending(q).map((e) => e.eventId);
  assert.ok(!ids.includes("e0"), "应丢弃最旧的");
  assert.ok(ids.includes(`e${max + 9}`), "应保留最新的");
});

it("持久事件不含 token/口令", () => {
  const Q = loadOutbox();
  let q = Q.create();
  const dirty = Object.assign(interval("e1", 0, 10000), { token: "SECRET", xSgToken: "SECRET2", password: "pw" });
  q = Q.enqueue(q, dirty, 1000).queue;
  const text = JSON.stringify(Q.serialize(q));
  assert.ok(!text.includes("SECRET"), "队列泄漏了 token");
  assert.ok(!text.includes("\"pw\""), "队列泄漏了 password");
  assert.strictEqual(Q.pending(q)[0].eventId, "e1", "清理后仍需保留业务字段");
});

it("队列可序列化并在浏览器重启后恢复（含退避状态）", () => {
  const Q = loadOutbox();
  let q = Q.create();
  q = Q.enqueue(q, interval("e1", 0, 10000), 1000).queue;
  q = Q.fail(q, "e1", 1000, { baseMs: 5000, capMs: 60000 }).queue;
  const restored = Q.deserialize(JSON.parse(JSON.stringify(Q.serialize(q))));
  assert.strictEqual(Q.pending(restored).length, 1);
  assert.strictEqual(Q.dueAt(restored, "e1"), Q.dueAt(q, "e1"));
});

it("刷新/重建后不重复上报已确认的事件", () => {
  const Q = loadOutbox();
  let q = Q.create();
  q = Q.enqueue(q, interval("e1", 0, 10000), 1000).queue;
  q = Q.ack(q, "e1").queue;
  const restored = Q.deserialize(JSON.parse(JSON.stringify(Q.serialize(q))));
  assert.strictEqual(Q.pending(restored).length, 0);
  // 重放同一条也不会复活
  const again = Q.enqueue(restored, interval("e1", 0, 10000), 5000);
  assert.strictEqual(Q.pending(again.queue).length, 0, "已 ack 的 eventId 不应复活");
});

it("入队事件必须是合法 UTC 半开区间（end > start）", () => {
  const Q = loadOutbox();
  let q = Q.create();
  const bad = Q.enqueue(q, interval("e1", 10000, 10000), 1000);
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.error, "invalid-interval");
  const bad2 = Q.enqueue(q, interval("e2", 20000, 10000), 1000);
  assert.strictEqual(bad2.ok, false);
});

// =====================
let passed = 0;
let failed = 0;
for (const [ok, name, msg] of results) {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); }
  else { failed += 1; console.log(`FAIL  ${name}  -> ${msg}`); }
}
console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
