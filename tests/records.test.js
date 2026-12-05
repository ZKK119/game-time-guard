// 记录用例：node tests/records.test.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const root = path.join(__dirname, "..", "extension", "lib");
const ctx = { console, URL };
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of ["schema.js", "records.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, f), "utf8"), ctx, { filename: f });
}
const { SCHEMA, RECORDS } = ctx.SG;

const results = [];
function it(name, fn) {
  try { fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

const T0 = new Date(2026, 11, 5, 10, 0, 0).getTime();   // 2026-12-05 周六 10:00
const MIN = 60000;

function stateWith(sessions) {
  const st = SCHEMA.createState(T0);
  st.sessions = sessions;
  return st;
}

it("归档：同一天两条会话按网页汇总", () => {
  const st = stateWith([
    { id: "a", domain: "www.4399.com", startAt: T0, endAt: T0 + 5 * MIN, usedMs: 5 * MIN, status: "switch" },
    { id: "b", domain: "www.4399.com", startAt: T0 + 10 * MIN, endAt: T0 + 12 * MIN, usedMs: 2 * MIN, status: "leave" },
    { id: "c", domain: "poki.com", startAt: T0 + 20 * MIN, endAt: T0 + 21 * MIN, usedMs: MIN, status: "leave" },
  ]);
  const rec = RECORDS.archive({}, st, T0 + 30 * MIN);
  const day = SCHEMA.dateKey(T0);
  assert.strictEqual(rec[day].totalMs, 8 * MIN, "总计不对");
  assert.strictEqual(rec[day].byHost["www.4399.com"], 7 * MIN, "4399 汇总不对");
  assert.strictEqual(rec[day].byHost["poki.com"], MIN, "poki 汇总不对");
  assert.strictEqual(rec[day].sessions.length, 3);
});

it("归档后清空 state.sessions（避免重复记账）", () => {
  const st = stateWith([{ id: "a", domain: "x.com", startAt: T0, endAt: T0 + MIN, usedMs: MIN }]);
  RECORDS.archive({}, st, T0);
  assert.strictEqual(st.sessions.length, 0);
});

it("归档是幂等的：同一批会话不会算两次", () => {
  const st = stateWith([{ id: "a", domain: "x.com", startAt: T0, endAt: T0 + MIN, usedMs: MIN }]);
  const once = RECORDS.archive({}, st, T0);
  const twice = RECORDS.archive(once, st, T0);
  assert.strictEqual(twice[SCHEMA.dateKey(T0)].totalMs, MIN, "重复归档导致翻倍");
});

it("今日视图：已归档 + 正在进行的会话", () => {
  const st = stateWith([{ id: "a", domain: "x.com", startAt: T0, endAt: T0 + MIN, usedMs: MIN }]);
  const rec = RECORDS.archive({}, st, T0);
  st.current = { id: "live", domain: "y.com", startAt: T0 + 2 * MIN, usedMs: 3 * MIN };
  const view = RECORDS.dayView(rec, st, T0 + 3 * MIN);
  assert.strictEqual(view.totalMs, 4 * MIN);
  assert.strictEqual(view.byHost["y.com"], 3 * MIN);
  assert.ok(view.sessions.some((s) => s.status === "open"), "缺少进行中的会话");
});

it("今日视图：状态不是今天则不计在今日", () => {
  const st = stateWith([]);
  st.date = "2026-12-04";
  st.current = { id: "old", domain: "y.com", startAt: T0 - 86400000, usedMs: 5 * MIN };
  const view = RECORDS.dayView({}, st, T0);
  assert.strictEqual(view.totalMs, 0, "昨天遗留的会话混进今天");
});

it("topHosts 按时长倒序并截断", () => {
  const view = { byHost: { a: 1000, b: 9000, c: 5000 } };
  const top = RECORDS.topHosts(view, 2);
  assert.strictEqual(top.map((x) => x.host).join(","), "b,c");
});

it("会话明细每天有上限（防无限增长）", () => {
  const list = [];
  for (let i = 0; i < RECORDS.MAX_SESSIONS + 20; i += 1) {
    list.push({ id: String(i), domain: "x.com", startAt: T0 + i, endAt: T0 + i + 1, usedMs: 1 });
  }
  const rec = RECORDS.archive({}, stateWith(list), T0 + 9999);
  assert.strictEqual(rec[SCHEMA.dateKey(T0)].sessions.length, RECORDS.MAX_SESSIONS);
});

it("清理：只保留最近 30 天", () => {
  const old = "2026-10-01";
  const fresh = SCHEMA.dateKey(T0);
  const out = RECORDS.prune({ [old]: { totalMs: 1 }, [fresh]: { totalMs: 2 } }, T0, 30);
  assert.ok(!out[old], "超期记录没被清理");
  assert.ok(out[fresh], "当天记录被误删");
});

it("CSV：含逗号/引号/换行的字段正确转义", () => {
  const day = SCHEMA.dateKey(T0);
  const rec = { [day]: { totalMs: MIN, byHost: {}, sessions: [
    { id: "a", host: "x.com", title: '带,逗号 和"引号"', startAt: T0, endAt: T0 + MIN, ms: MIN, status: "normal" },
  ] } };
  const csv = RECORDS.toCsv(rec);
  const lines = csv.split("\r\n");
  assert.strictEqual(lines[0], "日期,网页,分钟,开始,结束,状态,标题");
  assert.ok(lines[1].includes('"带,逗号 和""引号"""'), lines[1]);
  assert.ok(lines[1].startsWith(day + ",x.com,1,"), lines[1]);
});

it("时长格式化", () => {
  assert.strictEqual(RECORDS.fmtDuration(0), "0 秒");
  assert.strictEqual(RECORDS.fmtDuration(45 * 1000), "45 秒");
  assert.strictEqual(RECORDS.fmtDuration(12 * MIN), "12 分钟");
  assert.strictEqual(RECORDS.fmtDuration(83 * MIN), "1 小时 23 分钟");
});

it("最近日志：跨天合并并按开始时间倒序", () => {
  const d1 = SCHEMA.dateKey(T0);
  const rec = { [d1]: { totalMs: MIN, byHost: {}, sessions: [
    { id: "a", host: "x.com", startAt: T0, endAt: T0 + MIN, ms: MIN, status: "normal" },
    { id: "b", host: "y.com", startAt: T0 + 5 * MIN, endAt: T0 + 6 * MIN, ms: MIN, status: "normal" },
  ] } };
  const rows = RECORDS.recentSessions(rec, SCHEMA.createState(T0), T0 + 10 * MIN, 10);
  assert.strictEqual(rows.map((r) => r.host).join(","), "y.com,x.com");
});

let failed = 0;
for (const [ok, name, msg] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
  if (!ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
