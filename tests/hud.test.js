// 注入函数必须在页面环境里真的能跑，而且角标要每秒自己跳
// node tests/hud.test.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..", "extension");
const bg = fs.readFileSync(path.join(ROOT, "background.js"), "utf8");

/** 从源码里按大括号配平取出一个函数定义 */
function extract(name) {
  const start = bg.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `background.js 里找不到 ${name}`);
  let depth = 0;
  for (let i = start; i < bg.length; i += 1) {
    if (bg[i] === "{") depth += 1;
    else if (bg[i] === "}") {
      depth -= 1;
      if (depth === 0) return bg.slice(start, i + 1);
    }
  }
  throw new Error(`${name} 大括号不配对`);
}

/** 极简 DOM 桩 + 可控时钟 + 可手动触发的 setInterval */
function makeEnv({ innerWidth = 1600, innerHeight = 900, screenW = 1920, screenH = 1080,
                   isTop = true, fullscreen = null } = {}) {
  const created = [];
  const nodes = {};
  const timers = [];
  const clock = { now: 1796000000000 };

  function makeNode(tag) {
    const node = {
      tagName: tag,
      id: "",
      style: {},
      dataset: {},
      textContent: "",
      _html: "",
      children: [],
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = v; },
      querySelector(sel) {
        const m = /\[data-k="([\w-]+)"\]/.exec(sel);
        const key = m ? m[1] : sel;
        if (!nodes[key]) nodes[key] = { textContent: "", style: {} };
        return nodes[key];
      },
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      remove() {
        if (this.parentNode) {
          this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
        }
      },
      addEventListener() {},
    };
    created.push(node);
    return node;
  }

  const documentElement = makeNode("html");
  const document = {
    fullscreenElement: fullscreen,
    documentElement,
    body: makeNode("body"),
    getElementById(id) { return documentElement.children.find((c) => c.id === id) || null; },
    createElement: makeNode,
    addEventListener() {},
  };
  const window = {
    innerWidth, innerHeight, screen: { width: screenW, height: screenH },
    document,
    __sgHudFs: false,
  };
  window.top = isTop ? window : { closed: false };

  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(clock.now); else super(...args); }
    static now() { return clock.now; }
  }

  const ctx = {
    window, document, screen: window.screen,
    Math, Number, String, Boolean, JSON, Date: FakeDate,
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  };
  ctx.globalThis = ctx;
  return { ctx, nodes, created, documentElement, document, clock, timers };
}

const results = [];
function it(name, fn) {
  try { fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

const hudSrc = extract("renderHud");
const noticeSrc = extract("showGuardNotice");

function load(src, name, env) {
  const script = new vm.Script(`(function(){ ${src}; return ${name}; })()`);
  return script.runInContext(vm.createContext(env.ctx));
}

const basePayload = {
  usedMs: 754000, leftMs: 2846000, quotaMs: 3600000, corner: "tr", scale: 1,
};

it("渲染角标并显示秒级文本", () => {
  const env = makeEnv();
  load(hudSrc, "renderHud", env)({ ...basePayload });
  assert.ok(env.nodes.used, "没渲染出节点（注入函数抛错被吞了）");
  assert.strictEqual(env.nodes.used.textContent, "已玩 12:34");
  assert.strictEqual(env.nodes.left.textContent, "剩 47:26");
});

it("页面内每秒自走：后台不来校准，时间也在跳", () => {
  const env = makeEnv();
  load(hudSrc, "renderHud", env)({ ...basePayload });
  const paint = env.timers[0];
  assert.ok(paint, "没有挂上每秒计时器");

  env.clock.now += 1000;
  paint();
  assert.strictEqual(env.nodes.used.textContent, "已玩 12:35");
  assert.strictEqual(env.nodes.left.textContent, "剩 47:25");

  env.clock.now += 5000;
  paint();
  assert.strictEqual(env.nodes.used.textContent, "已玩 12:40");
  assert.strictEqual(env.nodes.left.textContent, "剩 47:20");
});

it("剩余归零后不会出现负数", () => {
  const env = makeEnv();
  load(hudSrc, "renderHud", env)({ ...basePayload, usedMs: 3599000, leftMs: 1000 });
  env.clock.now += 5000;
  env.timers[0]();
  assert.strictEqual(env.nodes.left.textContent, "剩 00:00");
});

it("四角定位与缩放生效", () => {
  const env = makeEnv();
  const renderHud = load(hudSrc, "renderHud", env);

  renderHud({ ...basePayload, corner: "tl", scale: 1.4 });
  let el = env.documentElement.children[0];
  assert.strictEqual(el.style.left, "14px");
  assert.strictEqual(el.style.top, "14px");
  assert.strictEqual(el.style.right, "auto");
  assert.strictEqual(el.style.transform, "scale(1.4)");

  renderHud({ ...basePayload, corner: "br", scale: 1 });
  el = env.documentElement.children[0];
  assert.strictEqual(el.style.right, "14px");
  assert.strictEqual(el.style.bottom, "14px");
  assert.strictEqual(el.style.top, "auto");
});

it("重复刷新不会新建节点（只更新）", () => {
  const env = makeEnv();
  const renderHud = load(hudSrc, "renderHud", env);
  renderHud({ ...basePayload });
  const count = env.created.length;
  renderHud({ ...basePayload, usedMs: basePayload.usedMs + 30000, leftMs: basePayload.leftMs - 30000 });
  assert.strictEqual(env.created.length, count, "重复创建了节点");
  assert.strictEqual(env.nodes.used.textContent, "已玩 13:04");
});

it("子 frame 平时不画角标（避免重复）", () => {
  const env = makeEnv({ isTop: false, innerWidth: 1280, innerHeight: 720 });
  let appended = 0;
  env.documentElement.appendChild = function (c) { appended += 1; this.children.push(c); };
  load(hudSrc, "renderHud", env)({ ...basePayload });
  assert.strictEqual(appended, 0, "子 frame 不该画角标");
});

it("真全屏的 iframe 里要画（否则全屏时看不见）", () => {
  const env = makeEnv({ isTop: false, innerWidth: 1920, innerHeight: 1080 });
  let appended = 0;
  env.documentElement.appendChild = function (c) { appended += 1; this.children.push(c); };
  load(hudSrc, "renderHud", env)({ ...basePayload });
  assert.strictEqual(appended, 1, "全屏 iframe 里应该画角标");
});

it("提示卡用 textContent 渲染：文案里的标签不生效、换行保留", () => {
  const env = makeEnv();
  load(noticeSrc, "showGuardNotice", env)({
    title: "标题",
    text: "<b>不是标签</b>" + String.fromCharCode(10) + "第二行",
    sub: "副行",
    holdMs: 5000,
    pos: "center",
    scale: 1,
  });
  const box = env.documentElement.children[0];
  const body = (box.children || [])[1];
  assert.ok(body, "没有正文节点");
  assert.strictEqual(body.textContent, "<b>不是标签</b>" + String.fromCharCode(10) + "第二行",
                       "换行或文案被改了");
  assert.strictEqual(body.innerHTML, "", "文案不该塞进 innerHTML");
});

it("开始提示能跑、带出文案、位置与缩放生效", () => {
  const env = makeEnv();
  load(noticeSrc, "showGuardNotice", env)({
    title: "健康游戏保护已启动",
    text: "检测到未成年在该网络游玩游戏，已启动健康游戏保护功能",
    sub: "本次已玩 00:00:00 · 今日剩余 00:59:58",
    holdMs: 8000,
    pos: "top",
    scale: 1.25,
  });
  const box = env.documentElement.children[0];
  assert.ok(box, "没有生成提示节点");
  const texts = (box.children || []).map((c) => c.textContent).join("|");
  assert.ok(texts.includes("未成年"), texts);
  assert.ok(box.style.cssText.includes("top:9%"), box.style.cssText);
  assert.ok(box.style.cssText.includes("scale(1.25)"), box.style.cssText);
});

it("留空的行不渲染", () => {
  const env = makeEnv();
  load(noticeSrc, "showGuardNotice", env)({
    title: "只留标题", text: "", sub: "   ", holdMs: 5000, pos: "center", scale: 1,
  });
  const box = env.documentElement.children[0];
  assert.ok(box, "标题非空应该还在");
  assert.strictEqual(box.children.length, 1, "空行不该渲染出来");
});

it("三行都留空就不弹提示", () => {
  const env = makeEnv();
  let appended = 0;
  const raw = env.documentElement.appendChild;
  env.documentElement.appendChild = function (c) { appended += 1; return raw.call(this, c); };
  load(noticeSrc, "showGuardNotice", env)({ title: "", text: "  ", sub: "", holdMs: 5000 });
  assert.strictEqual(appended, 0, "全空时不该出现提示卡");
});

it("角标小字留空时隐藏这一行", () => {
  const env = makeEnv();
  load(hudSrc, "renderHud", env)({ ...basePayload, hint: "", hintDanger: "" });
  assert.strictEqual(env.nodes.hint.style.display, "none");
});

let failed = 0;
for (const [ok, name, msg] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
  if (!ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
