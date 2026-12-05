// 注入函数必须在页面环境里真的能跑（不能引用后台作用域的变量）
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

/** 极简 DOM 桩：够 renderHud / showGuardNotice 用 */
function makeEnv({ innerWidth = 1600, innerHeight = 900, screenW = 1920, screenH = 1080,
                   isTop = true, fullscreen = null } = {}) {
  const created = [];
  const nodes = {};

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
        const key = (m ? m[1] : sel);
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
    getElementById(id) {
      return documentElement.children.find((c) => c.id === id) || null;
    },
    createElement: makeNode,
    addEventListener() {},
  };
  const window = {
    innerWidth, innerHeight, screen: { width: screenW, height: screenH },
    document,
    __sgHudFs: false, __sgHudTimer: true,     // 不真的起 interval
  };
  window.top = isTop ? window : { closed: false };

  const ctx = {
    window, document, screen: window.screen,
    Math, Number, String, Boolean, Date, JSON,
    setInterval: () => 1, setTimeout: () => 1, clearTimeout: () => {},
  };
  ctx.globalThis = ctx;
  return { ctx, nodes, created, documentElement, document };
}

const results = [];
function it(name, fn) {
  try { fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

const hudSrc = extract("renderHud");
const noticeSrc = extract("showGuardNotice");

it("renderHud 在页面环境里能跑，并写入秒级文本", () => {
  const env = makeEnv();
  const run = new vm.Script(`(function(){ ${hudSrc}; return renderHud; })()`);
  const renderHud = run.runInContext(vm.createContext(env.ctx));
  renderHud({ usedMs: 754000, leftMs: 2847000, quotaMs: 3600000,
              usedText: "已玩 12:34", leftText: "剩 47:27", position: "right" });
  assert.strictEqual(env.nodes["a"] ? env.nodes["a"].textContent : undefined, undefined);
  const used = env.nodes["used"];
  const left = env.nodes["left"];
  assert.ok(used, "没渲染出 used 节点（多半是注入函数抛错被吞了）");
  assert.strictEqual(used.textContent, "已玩 12:34");
  assert.strictEqual(left.textContent, "剩 47:27");
});

it("renderHud 能更新已存在的角标（第二次调用不新建）", () => {
  const env = makeEnv();
  const run = new vm.Script(`(function(){ ${hudSrc}; return renderHud; })()`);
  const renderHud = run.runInContext(vm.createContext(env.ctx));
  const base = { usedMs: 0, leftMs: 3600000, quotaMs: 3600000, position: "right" };
  renderHud({ ...base, usedText: "已玩 00:00", leftText: "剩 60:00" });
  const count = env.created.length;
  renderHud({ ...base, usedText: "已玩 00:30", leftText: "剩 59:30" });
  assert.strictEqual(env.created.length, count, "重复创建了节点");
  assert.strictEqual(env.nodes["left"].textContent, "剩 59:30");
});

it("renderHud 支持左上角", () => {
  const env = makeEnv();
  const run = new vm.Script(`(function(){ ${hudSrc}; return renderHud; })()`);
  const renderHud = run.runInContext(vm.createContext(env.ctx));
  renderHud({ usedMs: 0, leftMs: 3600000, quotaMs: 3600000,
              usedText: "已玩 00:00", leftText: "剩 60:00", position: "left" });
  const el = env.documentElement.children[0];
  assert.strictEqual(el.style.left, "14px");
  assert.strictEqual(el.style.right, "auto");
});

it("子 frame 平时不画角标（避免重复）", () => {
  const env = makeEnv({ isTop: false, innerWidth: 1280, innerHeight: 720 });
  let appended = 0;
  env.documentElement.appendChild = function (c) { appended += 1; this.children.push(c); };
  const run = new vm.Script(`(function(){ ${hudSrc}; return renderHud; })()`);
  const renderHud = run.runInContext(vm.createContext(env.ctx));
  renderHud({ usedMs: 0, leftMs: 3600000, quotaMs: 3600000,
              usedText: "已玩 00:00", leftText: "剩 60:00", position: "right" });
  assert.strictEqual(appended, 0, "子 frame 不该画角标");
});

it("文件达全屏的 iframe 里要画（否则真全屏时看不见）", () => {
  const env = makeEnv({ isTop: false, innerWidth: 1920, innerHeight: 1080 });
  let appended = 0;
  env.documentElement.appendChild = function (c) { appended += 1; this.children.push(c); };
  const run = new vm.Script(`(function(){ ${hudSrc}; return renderHud; })()`);
  const renderHud = run.runInContext(vm.createContext(env.ctx));
  renderHud({ usedMs: 0, leftMs: 3600000, quotaMs: 3600000,
              usedText: "已玩 00:00", leftText: "剩 60:00", position: "right" });
  assert.strictEqual(appended, 1, "全屏的 iframe 里应该画角标");
});

it("showGuardNotice 能跑并且带出提示文字", () => {
  const env = makeEnv();
  const run = new vm.Script(`(function(){ ${noticeSrc}; return showGuardNotice; })()`);
  const showGuardNotice = run.runInContext(vm.createContext(env.ctx));
  showGuardNotice({
    title: "健康游戏保护已启动",
    text: "检测到未成年在该网络游玩游戏，已启动健康游戏保护功能",
    sub: "本次已玩 00:00:00 · 今日剩余 00:59:58",
    holdMs: 8000,
  });
  const box = env.documentElement.children[0];
  assert.ok(box, "没有生成提示节点");
  assert.ok(box.innerHTML.includes("未成年"), box.innerHTML);
  assert.ok(box.innerHTML.includes("健康游戏保护"), box.innerHTML);
});

let failed = 0;
for (const [ok, name, msg] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
  if (!ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
