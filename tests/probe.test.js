// probe.js 用例：在模拟页面环境里真的执行注入函数
// node tests/probe.test.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..", "extension");
const src = fs.readFileSync(path.join(ROOT, "lib", "probe.js"), "utf8");

function makeEnv({ globals = {}, gpu = false, canvasGpu = "", swf = false, canvases = [] } = {}) {
  const fakeCanvas = () => ({
    getBoundingClientRect: () => ({ width: 100, height: 100 }),
    getContext: () => null,
  });
  const document = {
    querySelectorAll(sel) {
      if (sel === "canvas") return canvases.map(fakeCanvas);
      if (sel === "iframe, frame") return [];
      if (sel === "video") return [];
      return [];
    },
    querySelector(sel) {
      return swf && sel.includes("shockwave") ? {} : null;
    },
    documentElement: { scrollHeight: 800 },
    body: { innerText: "x".repeat(500) },
    pointerLockElement: null,
  };
  const window = {
    innerWidth: 1600, innerHeight: 900, document,
    __sgWatchSnapshot: () => ({ keyRate: 0, touchRate: 0, keyboardLock: false,
                                canvasGpu, rtc: { inKbps: 0, outKbps: 0, outVideo: false, pcs: 0 } }),
    ...globals,
  };
  const navigator = { gpu: gpu ? { requestAdapter() {} } : undefined };
  const ctx = {
    window, document, navigator,
    performance: { now: () => 0 },
    requestAnimationFrame: (fn) => fn(16),
    Math, Number, String, Boolean, Array, JSON, Promise,
  };
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: "probe.js" });
  return ctx;
}

const results = [];
async function it(name, fn) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

(async () => {
  await it("普通页面：没有引擎、没有 WebGPU、没有 Flash", async () => {
    const f = await makeEnv().studyGuardProbe();
    assert.strictEqual(f.engines.length, 0);
    assert.strictEqual(f.webgpu, false);
    assert.strictEqual(f.flash_embed, false);
  });

  await it("识别 Ruffle（Flash 模拟器）", async () => {
    const f = await makeEnv({ globals: { RufflePlayer: { newest: () => ({}) } } }).studyGuardProbe();
    assert.ok(f.engines.includes("Ruffle"), JSON.stringify(f.engines));
  });

  await it("识别 EmulatorJS（老游戏模拟器）", async () => {
    const a = await makeEnv({ globals: { EmulatorJS: {} } }).studyGuardProbe();
    assert.ok(a.engines.includes("EmulatorJS"));
    const b = await makeEnv({ globals: { EJS_player: {} } }).studyGuardProbe();
    assert.ok(b.engines.includes("EmulatorJS"));
    const c = await makeEnv({ globals: { EJS_emulator: {} } }).studyGuardProbe();
    assert.ok(c.engines.includes("EmulatorJS"));
  });

  await it("识别 WebGPU：页面真的创建了 webgpu 画布才算", async () => {
    const f = await makeEnv({ canvasGpu: "webgpu" }).studyGuardProbe();
    assert.strictEqual(f.webgpu, true);
  });

  await it("只有 navigator.gpu 存在不算 WebGPU（每个页面都有，会误判）", async () => {
    const f = await makeEnv({ gpu: true, canvasGpu: "" }).studyGuardProbe();
    assert.strictEqual(f.webgpu, false);
  });

  await it("识别页面里的 .swf 嵌入", async () => {
    const f = await makeEnv({ swf: true }).studyGuardProbe();
    assert.strictEqual(f.flash_embed, true);
  });

  await it("没有 canvas 时立刻返回（不空等帧率采样）", async () => {
    let rafCalls = 0;
    const env = makeEnv();
    env.requestAnimationFrame = () => { rafCalls += 1; return 0; };
    const f = await env.studyGuardProbe();
    assert.strictEqual(rafCalls, 0, "没有 canvas 不该跑 rAF 循环");
    assert.strictEqual(f.canvas_ratio, 0);
    assert.strictEqual(f.fps, 0);
  });

  let failed = 0;
  for (const [ok, name, msg] of results) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
    if (!ok) failed += 1;
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
