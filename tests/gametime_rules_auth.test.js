// 规则层 / 策略新增分支 / 计时封顶 / 家长认证 的用例（node tests/gametime_rules_auth.test.js）
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const root = path.join(__dirname, "..", "extension", "lib");
const ctx = { console, crypto: require("crypto").webcrypto,
              TextEncoder, TextDecoder, btoa, atob };
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of ["schema.js", "rules.js", "policy-engine.js", "game-timer.js", "auth.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, f), "utf8"), ctx, { filename: f });
}
const { SCHEMA, RULES, POLICY, TIMER, AUTH } = ctx.SG;

const results = [];
async function it(name, fn) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

const SAT = new Date(2026, 11, 5, 9, 0).getTime();      // 周六 09:00
const SAT_END = new Date(2026, 11, 5, 21, 0).getTime();  // 周六 21:00

function baseRules(extra = {}) {
  return RULES.validateRules({ ...SCHEMA.defaultRules(), ...extra }).rules;
}
function evalAt(now, rules, state, domain = "") {
  return POLICY.evaluate({ now, rules, state, domain });
}

(async () => {
  // ---------- 规则校验 ----------
  await it("非法时间段被丢弃并给出错误", () => {
    const r = RULES.validateRules({ windows: { fri: { start: "21:00", end: "18:00" } } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.rules.windows.fri, null);
    assert.ok(r.errors.length >= 1);
  });

  await it("dailyMinutes 越界被夹到 0–720", () => {
    assert.strictEqual(RULES.validateRules({ dailyMinutes: 9999 }).rules.dailyMinutes, 720);
    assert.strictEqual(RULES.validateRules({ dailyMinutes: -5 }).rules.dailyMinutes, 0);
    assert.strictEqual(RULES.validateRules({ dailyMinutes: "abc" }).rules.dailyMinutes, 60);
  });

  await it("域名归一化：去协议/路径/端口，去重", () => {
    const r = RULES.validateRules({
      blockedDomains: ["https://WWW.Foo.com:8080/game", "foo.com", " bad domain "],
    }).rules;
    assert.strictEqual(JSON.stringify(r.blockedDomains),
                       JSON.stringify(["www.foo.com", "foo.com"]));
  });

  await it("非法日期覆盖被拒绝", () => {
    const r = RULES.validateRules({ overrides: { "2026-02-30": null } });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(Object.keys(r.rules.overrides).length, 0);
  });

  await it("四种预设都能生成合法规则", () => {
    for (const name of ["standard", "relaxed", "strict", "homeworkFirst"]) {
      const r = RULES.applyPreset(name);
      assert.ok(r && r.dailyMinutes > 0, name);
      assert.strictEqual(RULES.validateRules(r).ok, true, name);
    }
  });

  // ---------- 节假日覆盖 ----------
  await it("节日覆盖为 null：当天全天关闭", () => {
    const rules = baseRules({ overrides: { "2026-12-05": null } });
    assert.strictEqual(RULES.windowsFor(rules, SAT), null);
    assert.strictEqual(evalAt(SAT, rules, SCHEMA.createState(SAT)).decision, "BLOCK");
  });

  await it("节日覆盖为特殊时段：按覆盖执行", () => {
    const rules = baseRules({ overrides: { "2026-12-05": { start: "14:00", end: "16:00" } } });
    const t14 = new Date(2026, 11, 5, 14, 30).getTime();
    const t10 = new Date(2026, 11, 5, 10, 0).getTime();
    assert.strictEqual(evalAt(t14, rules, SCHEMA.createState(t14)).decision, "ALLOW");
    assert.strictEqual(evalAt(t10, rules, SCHEMA.createState(t10)).decision, "BLOCK");
  });

  // ---------- 域名匹配 ----------
  await it("禁止规则支持子域名", () => {
    const rules = baseRules({ blockedDomains: ["foo.com"] });
    const r = evalAt(SAT, rules, SCHEMA.createState(SAT), "www.foo.com");
    assert.strictEqual(r.decision, "BLOCK");
    assert.strictEqual(r.reason, "blocked-rule");
  });

  await it("REVIEW：疑似游戏先限制待审核", () => {
    const rules = baseRules({ reviewDomains: ["unknown.test"] });
    const r = evalAt(SAT, rules, SCHEMA.createState(SAT), "unknown.test");
    assert.strictEqual(r.decision, "REVIEW");
    assert.strictEqual(r.reason, "needs-review");
  });

  await it("REVIEW 优先于临时授权", () => {
    const rules = baseRules({
      reviewDomains: ["unknown.test"],
      grants: [{ from: 0, until: Number.MAX_SAFE_INTEGER, domain: "" }],
    });
    assert.strictEqual(evalAt(SAT, rules, SCHEMA.createState(SAT), "unknown.test").decision,
                       "REVIEW");
  });

  // ---------- 计时封顶 ----------
  await it("时段结束后不再计时（20:58 开始，每分钟结算，只记到 21:00）", () => {
    const t2058 = SAT_END - 2 * 60000;
    const s = SCHEMA.createState(t2058);
    const limits = { windowEndAt: SAT_END, remainingMs: 60 * 60000 };
    const ctxOn = { domain: "a.test", anyGame: true, focused: true };
    TIMER.accrue(s, t2058, ctxOn, limits);
    for (let m = 1; m <= 6; m += 1) {
      TIMER.accrue(s, t2058 + m * 60000, ctxOn, limits);
    }
    assert.strictEqual(s.usedMs, 2 * 60000, "只应记到 21:00 为止");
  });

  await it("额度封顶：剩 30 秒只记 30 秒", () => {
    const s = SCHEMA.createState(SAT);
    TIMER.accrue(s, SAT, { domain: "a.test", anyGame: true, focused: true },
                 { windowEndAt: SAT_END, remainingMs: 30 * 1000 });
    TIMER.accrue(s, SAT + 60000, { domain: "a.test", anyGame: true, focused: true },
                 { windowEndAt: SAT_END, remainingMs: 30 * 1000 });
    assert.strictEqual(s.usedMs, 30000);
  });

  // ---------- 家长认证 ----------
  await it("密码哈希可验证，且不含明文", async () => {
    const rec = await AUTH.createRecord("hunter22");
    assert.strictEqual(rec.algo, "pbkdf2-sha256");
    assert.ok(rec.salt && rec.hash);
    assert.ok(!JSON.stringify(rec).includes("hunter22"));
    assert.strictEqual(await AUTH.verify("hunter22", rec), true);
    assert.strictEqual(await AUTH.verify("wrong", rec), false);
  });

  await it("同一密码两次生成不同盐", async () => {
    const a = await AUTH.createRecord("hunter22");
    const b = await AUTH.createRecord("hunter22");
    assert.notStrictEqual(a.salt, b.salt);
    assert.notStrictEqual(a.hash, b.hash);
  });

  await it("恢复码格式与归一化", () => {
    for (let i = 0; i < 10; i += 1) {
      const code = AUTH.generateRecoveryCode();
      assert.match(code, /^[A-Z0-9]{4}(-[A-Z0-9]{4}){3}$/);
      assert.strictEqual(AUTH.normalizeRecovery(code.toLowerCase()), code.replace(/-/g, ""));
      for (const bad of "01OIL") assert.ok(!code.includes(bad));
    }
  });

  await it("连续 5 次错误锁 5 分钟", () => {
    let admin = AUTH.resetFailures();
    for (let i = 0; i < 4; i += 1) {
      admin = AUTH.registerFailure(admin, 1000);
      assert.strictEqual(AUTH.isLocked(admin, 1000), false);
    }
    admin = AUTH.registerFailure(admin, 1000);
    assert.strictEqual(AUTH.isLocked(admin, 1000), true);
    assert.strictEqual(AUTH.lockRemaining(admin, 1000), 5 * 60000);
    assert.strictEqual(AUTH.isLocked(admin, 1000 + 5 * 60000), false);
  });

  await it("重复触发锁定会翻倍（上限 60 分钟）", () => {
    let admin = AUTH.resetFailures();
    let now = 0;
    const lockOnce = () => {
      for (let i = 0; i < 5; i += 1) admin = AUTH.registerFailure(admin, now);
      const remain = AUTH.lockRemaining(admin, now);
      now = admin.lockedUntil;
      return remain;
    };
    assert.strictEqual(lockOnce(), 5 * 60000);
    assert.strictEqual(lockOnce(), 10 * 60000);
    assert.strictEqual(lockOnce(), 20 * 60000);
    assert.strictEqual(lockOnce(), 40 * 60000);
    assert.strictEqual(lockOnce(), 60 * 60000);   // 封顶
  });

  await it("管理会话 10 分钟过期", () => {
    const s = AUTH.openSession(1000);
    assert.strictEqual(AUTH.sessionValid(s, 1000 + 9 * 60000), true);
    assert.strictEqual(AUTH.sessionValid(s, 1000 + 10 * 60000), false);
    assert.strictEqual(AUTH.sessionValid(null, 1000), false);
  });

  // ---------- 输出 ----------
  await it("文案字段：超长截断、留空保持为空、换行保留", () => {
    const d = SCHEMA.defaultRules();
    const r = RULES.validateRules({
      ...d,
      noticeTitle: "标".repeat(100),
      noticeText: "   ",
      legalText: "第一行" + String.fromCharCode(10) + "第二行",
      legalEnabled: true,
    }).rules;
    assert.strictEqual(r.noticeTitle.length, 40, "标题没截断");
    assert.strictEqual(r.noticeText, "   ", "留空/空格应原样保留（表示不显示）");
    assert.strictEqual(r.legalText, "第一行" + String.fromCharCode(10) + "第二行", "换行丢了");
    assert.strictEqual(r.legalEnabled, true, "开关没生效");
    const untouched = RULES.validateRules({ ...d }).rules;
    assert.strictEqual(untouched.noticeTitle, d.noticeTitle, "没传字段应回落到默认");
  });

  await it("改口令：旧口令失效、新口令可用", async () => {
    const auth = AUTH;
    const rec = { password: await auth.createRecord("oldpass123"),
                  recovery: await auth.createRecord(auth.normalizeRecovery("AAAA-BBBB-CCCC-DDDD")) };
    assert.strictEqual(await auth.verify("oldpass123", rec.password), true);

    const changed = { ...rec, password: await auth.createRecord("newpass456") };
    assert.strictEqual(await auth.verify("oldpass123", changed.password), false, "旧口令应失效");
    assert.strictEqual(await auth.verify("newpass456", changed.password), true, "新口令应可用");
    assert.strictEqual(await auth.verify(auth.normalizeRecovery("AAAA-BBBB-CCCC-DDDD"), changed.recovery),
                       true, "未改恢复码时应保持可用");
  });

  let failed = 0;
  for (const [ok, name, msg] of results) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
    if (!ok) failed += 1;
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
