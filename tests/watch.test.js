// watch.js 用例：输入频率、键盘锁、WebRTC 码率统计
// node tests/watch.test.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const ROOT = path.join(__dirname, "..", "extension");
const src = fs.readFileSync(path.join(ROOT, "lib", "watch.js"), "utf8");

function makeEnv() {
  const clock = { now: 1796000000000 };
  const listeners = {};
  const intervals = [];

  class FakeDate extends Date {
    constructor(...args) { if (args.length === 0) super(clock.now); else super(...args); }
    static now() { return clock.now; }
  }

  // 假的 RTCPeerConnection + getStats
  class FakePC {
    constructor() { this.stats = []; this.__sgPrev = {}; }
    async getStats() {
      const map = new Map();
      for (const s of this.stats) map.set(s.id, s);
      map.forEach = map.forEach.bind(map);
      return map;
    }
  }

  const keyboardHandlers = {};
  const contexts = {};
  class FakeCanvas {
    getContext(type) { contexts.last = type; return {}; }
  }
  const window = {
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    RTCPeerConnection: FakePC,
    HTMLCanvasElement: FakeCanvas,
  };
  const navigator = {
    keyboard: {
      lock() { keyboardHandlers.locked = true; return Promise.resolve(); },
      unlock() { keyboardHandlers.locked = false; return Promise.resolve(); },
    },
  };
  const ctx = {
    window, navigator, Date: FakeDate, Math, Number, String, Boolean, JSON, Promise, Array, Object,
    setInterval: (fn) => { intervals.push(fn); return intervals.length; },
    clearInterval: () => {},
  };
  ctx.globalThis = ctx;
  ctx.window.navigator = navigator;
  vm.createContext(ctx);
  vm.runInContext(src, ctx, { filename: "watch.js" });
  return { ctx, window, navigator, clock, listeners, intervals, keyboardHandlers, FakePC, FakeCanvas };
}

const results = [];
async function it(name, fn) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

(async () => {
  await it("键盘频率按最近 10 秒算", () => {
    const env = makeEnv();
    const fire = env.listeners.keydown[0];
    for (let i = 0; i < 20; i += 1) { env.clock.now += 100; fire(); }
    const snap = env.window.__sgWatchSnapshot();
    assert.ok(snap.keyRate >= 1.5, "频率不对：" + snap.keyRate);

    env.clock.now += 20000;                       // 20 秒后全部过期
    assert.strictEqual(env.window.__sgWatchSnapshot().keyRate, 0);
  });

  await it("触摸频率单独统计", () => {
    const env = makeEnv();
    const fire = env.listeners.touchstart[0];
    for (let i = 0; i < 30; i += 1) { env.clock.now += 200; fire(); }
    assert.ok(env.window.__sgWatchSnapshot().touchRate >= 2);
  });

  await it("keyboard.lock 被调用后置位", () => {
    const env = makeEnv();
    assert.strictEqual(env.window.__sgWatchSnapshot().keyboardLock, false);
    env.navigator.keyboard.lock();
    assert.strictEqual(env.window.__sgWatchSnapshot().keyboardLock, true);
    env.navigator.keyboard.unlock();
    assert.strictEqual(env.window.__sgWatchSnapshot().keyboardLock, false);
  });

  await it("RTC 连接关闭后释放引用并停轮询，新连接可重新启动", async () => {
    const env = makeEnv();
    const cleared = [];
    env.ctx.clearInterval = (id) => cleared.push(id);
    const pc = new env.window.RTCPeerConnection();
    let statsCalls = 0;
    pc.getStats = async () => { statsCalls++; return new Map(); };
    pc.connectionState = "closed";
    await env.intervals[0]();
    assert.strictEqual(statsCalls, 0, "关闭的连接不应再调用 getStats");
    assert.strictEqual(env.window.__sgPcs.length, 0);
    assert.strictEqual(cleared.length, 1);
    assert.strictEqual(env.window.__sgWatchSnapshot().rtc.pcs, 0);
    new env.window.RTCPeerConnection();
    assert.strictEqual(env.intervals.length, 2, "新连接必须恢复检测");
    assert.strictEqual(env.window.__sgPcs.length, 1);
  });

  await it("WebRTC 入站视频码率能算出来", async () => {
    const env = makeEnv();
    const PC = env.window.RTCPeerConnection;
    const pc = new PC();
    assert.strictEqual(env.intervals.length, 1, "创建连接后应开始轮询");

    let bytes = 0;
    pc.stats = [{ id: "in1", type: "inbound-rtp", kind: "video", timestamp: 1000, bytesReceived: 0 }];
    await env.intervals[0]();                     // 第一轮只记基线
    bytes = 250000;                               // 1 秒收到 250KB ≈ 2000 kbps
    pc.stats = [{ id: "in1", type: "inbound-rtp", kind: "video", timestamp: 2000, bytesReceived: bytes }];
    await env.intervals[0]();

    const rtc = env.window.__sgWatchSnapshot().rtc;
    assert.ok(rtc.inKbps >= 1900 && rtc.inKbps <= 2100, "码率不对：" + rtc.inKbps);
    assert.strictEqual(rtc.outVideo, false);
  });

  await it("有上行视频时标记 outVideo（视频会议不会被当成云游戏）", async () => {
    const env = makeEnv();
    const PC = env.window.RTCPeerConnection;
    const pc = new PC();
    pc.stats = [
      { id: "in1", type: "inbound-rtp", kind: "video", timestamp: 1000, bytesReceived: 0 },
      { id: "out1", type: "outbound-rtp", kind: "video", timestamp: 1000, bytesSent: 0 },
    ];
    await env.intervals[0]();
    pc.stats = [
      { id: "in1", type: "inbound-rtp", kind: "video", timestamp: 2000, bytesReceived: 200000 },
      { id: "out1", type: "outbound-rtp", kind: "video", timestamp: 2000, bytesSent: 150000 },
    ];
    await env.intervals[0]();
    const rtc = env.window.__sgWatchSnapshot().rtc;
    assert.strictEqual(rtc.outVideo, true);
    assert.ok(rtc.outKbps > 1000, "上行码率没算出来：" + rtc.outKbps);
  });

  await it("记录页面真实使用的渲染后端", () => {
    const env = makeEnv();
    const canvas = new env.FakeCanvas();
    canvas.getContext("2d");
    assert.strictEqual(env.window.__sgWatchSnapshot().canvasGpu, "", "2d 不该被当成 GPU");
    canvas.getContext("webgl");
    assert.strictEqual(env.window.__sgWatchSnapshot().canvasGpu, "webgl");
    canvas.getContext("webgpu");
    assert.strictEqual(env.window.__sgWatchSnapshot().canvasGpu, "webgpu");
  });

  await it("重复注入不会叠加监听器", () => {
    const env = makeEnv();
    const before = env.listeners.keydown.length;
    vm.runInContext(src, env.ctx, { filename: "watch.js" });
    assert.strictEqual(env.listeners.keydown.length, before);
  });

  let failed = 0;
  for (const [ok, name, msg] of results) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
    if (!ok) failed += 1;
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
