// 识别用例：node tests/judge.test.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const root = path.join(__dirname, "..", "extension", "lib");
const ctx = { console, URL };
ctx.globalThis = ctx;
vm.createContext(ctx);
for (const f of ["schema.js", "rules.js", "judge.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, f), "utf8"), ctx, { filename: f });
}
const { SCHEMA, RULES, JUDGE } = ctx.SG;

function rules(extra = {}) {
  return RULES.validateRules({ ...SCHEMA.defaultRules(), ...extra }).rules;
}

const results = [];
function it(name, fn) {
  try { fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

it("域名命中：整站与子域名", () => {
  assert.strictEqual(JUDGE.judge({ url: "https://www.4399.com/", title: "", features: null, rules: rules() }).game, true);
  assert.strictEqual(JUDGE.judge({ url: "https://4399.com/", title: "", features: null, rules: rules() }).game, true);
});

it("白名单优先于游戏名单", () => {
  const r = rules({ allowDomains: ["school.4399.com"] });
  const v = JUDGE.judge({ url: "https://school.4399.com/x", title: "", features: null, rules: r });
  assert.strictEqual(v.game, false);
  assert.strictEqual(v.reason, "allow");
});

it("伪装域名不算命中", () => {
  const v = JUDGE.judge({ url: "https://4399.com.evil.net/", title: "", features: null, rules: rules() });
  assert.strictEqual(v.game, false);
});

it("标题关键词命中", () => {
  const v = JUDGE.judge({ url: "https://unknown.test/", title: "4399小游戏 - 无敌版", features: null, rules: rules() });
  assert.strictEqual(v.game, true);
  assert.strictEqual(v.reason, "title");
});

it("特征不足阈值不判游戏", () => {
  const v = JUDGE.judge({ url: "https://unknown.test/", title: "文档",
    features: { canvas_ratio: 0.9, fps: 60 }, rules: rules() });
  assert.strictEqual(v.game, false);
  assert.strictEqual(v.score, 20);
  assert.strictEqual(v.reason, "below-threshold");
});

it("特征达到阈值判游戏（canvas+fps+engine=50）", () => {
  const v = JUDGE.judge({ url: "https://unknown.test/", title: "",
    features: { canvas_ratio: 0.9, fps: 60, engines: ["Phaser"] }, rules: rules() });
  assert.strictEqual(v.game, true);
  assert.strictEqual(v.score, 50);
  assert.ok(v.hits.includes("engine:Phaser"));
});

it("WebGL 单项不足以误伤正常网站", () => {
  const v = JUDGE.judge({ url: "https://unknown.test/", title: "",
    features: { canvas_ratio: 0.1, fps: 10, webgl: true }, rules: rules() });
  assert.strictEqual(v.game, false);
  assert.strictEqual(v.score, 20);
});

it("阈值可调：调低后同一页面会被判游戏", () => {
  const r = rules({ threshold: 20 });
  const v = JUDGE.judge({ url: "https://unknown.test/", title: "",
    features: { canvas_ratio: 0.8, fps: 60 }, rules: r });
  assert.strictEqual(v.game, true);
  assert.strictEqual(v.reason, "score");
});

it("没有特征时不乱判", () => {
  const v = JUDGE.judge({ url: "https://unknown.test/", title: "新闻", features: null, rules: rules() });
  assert.strictEqual(v.game, false);
  assert.strictEqual(v.reason, "no-signal");
});

it("域名归一化：大写/端口/路径都能匹配", () => {
  const v = JUDGE.judge({ url: "https://WWW.4399.COM:8443/flash/x.htm", title: "", features: null, rules: rules() });
  assert.strictEqual(v.game, true);
  assert.strictEqual(v.host, "www.4399.com");
});

it("prejudge：名单命中直接定论（不需要采样）", () => {
  const v = JUDGE.prejudge({ url: "https://www.4399.com/game", title: "", rules: rules() });
  assert.ok(v, "应该直接返回结论");
  assert.strictEqual(v.game, true);
  assert.strictEqual(v.reason, "domain");
});

it("prejudge：白名单直接定论", () => {
  const v = JUDGE.prejudge({ url: "https://school.example/", title: "小游戏", rules: rules({ allowDomains: ["example"] }) });
  assert.ok(v);
  assert.strictEqual(v.reason, "allow");
});

it("prejudge：陌生站点返回 null（必须采样）", () => {
  const v = JUDGE.prejudge({ url: "https://unknown-site.test/", title: "首页", rules: rules() });
  assert.strictEqual(v, null);
});

let failed = 0;
for (const [ok, name, msg] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
  if (!ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
