// Task 14：扩展侧旧数据迁移（1.8.4 → 统一策略）。
// 生产实现：extension/lib/migrate.js（SG.MIGRATE）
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

function load() {
  const ctx = { console, JSON, Math, Number, Object, Array, String, Boolean, Date, RegExp, Set, Map };
  ctx.globalThis = ctx; ctx.self = ctx;
  vm.createContext(ctx);
  const f = path.join(ROOT, "lib", "migrate.js");
  assert.ok(fs.existsSync(f), "缺少 extension/lib/migrate.js");
  vm.runInContext(fs.readFileSync(f, "utf8"), ctx, { filename: "migrate.js" });
  assert.ok(ctx.SG && ctx.SG.MIGRATE, "migrate 未导出 SG.MIGRATE");
  return ctx.SG.MIGRATE;
}

// ---- 1.8.4 真实存储形态 ----
const LEGACY = {
  "sg.rules": {
    dailyMinutes: 60, weeklyMinutes: 300, quotaMode: "daily", threshold: 40,
    gameDomains: ["4399.com"], titleKeywords: ["小游戏"], allowDomains: ["school.edu"],
    blockedDomains: [], hudEnabled: true, hudCorner: "tr", hudScale: 1,
  },
  "sg.state": {
    date: "2026-12-11", usedMs: 120000, bonusMs: 60000,
    paused: true, pausedAt: 1000, emergencyPaused: false,
    current: null, sessions: [], anomalies: [], lastTickAt: 2000,
  },
  "sg.bridge": { enabled: true, url: "http://127.0.0.1:17866", token: "PAIRME" },
  "sg.records": { "2026-12-11": { totalMs: 120000, byHost: { "4399.com": 120000 }, sessions: [] } },
};

it("迁移保留网页识别与显示规则，不丢用户数据", () => {
  const M = load();
  const out = M.migrateStorage(LEGACY);
  const r = out["sg.rules"];
  assert.strictEqual(r.dailyMinutes, 60);
  assert.strictEqual(r.weeklyMinutes, 300);
  assert.strictEqual(r.threshold, 40);
  assert.strictEqual(JSON.stringify(r.gameDomains), JSON.stringify(["4399.com"]));
  assert.strictEqual(JSON.stringify(r.titleKeywords), JSON.stringify(["小游戏"]));
  assert.strictEqual(r.hudCorner, "tr");
});

it("迁移保留已用时长与历史记录（不重置当天进度）", () => {
  const M = load();
  const out = M.migrateStorage(LEGACY);
  assert.strictEqual(out["sg.state"].usedMs, 120000);
  assert.strictEqual(out["sg.state"].bonusMs, 60000);
  assert.ok(out["sg.records"]["2026-12-11"], "历史记录必须保留");
  assert.strictEqual(out["sg.records"]["2026-12-11"].totalMs, 120000);
});

it("旧 paused 不被误当成紧急锁定", () => {
  const M = load();
  const out = M.migrateStorage(LEGACY);
  const st = out["sg.state"];
  assert.strictEqual(st.emergencyPaused, false, "paused 不能升级成 emergency");
  assert.strictEqual(st.paused, false, "统一后不再有含糊的 paused 状态");
  // 旧 paused 语义改为「临时放行」提示，不承担锁定职责
  assert.ok(/临时放行|已结束/.test(st.pausedMigrationNote || ""),
    `应记录旧 paused 的处置说明，实得「${st.pausedMigrationNote}」`);
});

it("配对信息保留但明确标记为只读来源（不能反写桌面）", () => {
  const M = load();
  const out = M.migrateStorage(LEGACY);
  assert.ok(out["sg.bridge"], "配对配置必须保留，否则用户要重新配对");
  assert.strictEqual(out["sg.bridge"].url, "http://127.0.0.1:17866");
  assert.strictEqual(out["sg.bridge"].authority, "read-only",
    "配对只授予读取策略/上报用量权限");
});

it("迁移写出 schema 版本号，便于后续再次升级判断", () => {
  const M = load();
  const out = M.migrateStorage(LEGACY);
  assert.ok(Number(out["sg.schemaVersion"]) >= 2, `应写 schemaVersion，实得 ${out["sg.schemaVersion"]}`);
});

it("重复迁移是幂等的（不会把已迁移数据再改坏）", () => {
  const M = load();
  const once = M.migrateStorage(LEGACY);
  const twice = M.migrateStorage(once);
  assert.strictEqual(JSON.stringify(twice["sg.rules"]), JSON.stringify(once["sg.rules"]));
  assert.strictEqual(twice["sg.state"].usedMs, once["sg.state"].usedMs);
  assert.strictEqual(twice["sg.schemaVersion"], once["sg.schemaVersion"]);
});

it("空存储/损坏数据不抛异常，返回可用默认值", () => {
  const M = load();
  for (const bad of [{}, null, { "sg.rules": "not-an-object" }, { "sg.state": [] }]) {
    const out = M.migrateStorage(bad);
    assert.ok(out && typeof out === "object", `迁移 ${JSON.stringify(bad)} 应返回对象`);
    assert.ok(out["sg.rules"] && typeof out["sg.rules"] === "object", "必须有可用规则");
  }
});

it("迁移不写入任何口令或认证字段", () => {
  const M = load();
  const out = M.migrateStorage({
    ...LEGACY,
    "sg.auth": { hash: "SECRET", salt: "SALT" },
    "sg.admin": { pw: "SECRET2" },
  });
  const text = JSON.stringify(out);
  assert.ok(!text.includes("SECRET"), "迁移结果不得含口令摘要");
  assert.ok(!text.includes("SALT"), "迁移结果不得含盐值");
});

it("额度口径由桌面端接管时，本地规则被标记为非权威", () => {
  const M = load();
  const out = M.migrateStorage(LEGACY);
  const auth = M.authorityInfo(out["sg.bridge"]);
  assert.strictEqual(auth.authority, "desktop", "已配对时桌面是权威");
  const unpaired = M.authorityInfo(null);
  assert.strictEqual(unpaired.authority, "local", "未配对时本地是权威");
});

let passed = 0, failed = 0;
for (const [ok, name, msg] of results) {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); }
  else { failed += 1; console.log(`FAIL  ${name}  -> ${msg}`); }
}
console.log(`\n${passed}/${passed + failed} passed`);
if (failed) process.exitCode = 1;
