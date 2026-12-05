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

// ---------- 云游戏 / 串流 ----------
const STREAM_BASE = { canvas_ratio: 0, fps: 0, engines: [], webgl: false,
                      pointer_lock: false, no_scroll: false };

it("云游戏：入站视频流、无上行 → 判为游戏（没有 canvas 也能抓）", () => {
  const v = JUDGE.judge({ url: "https://cloud.example/play", title: "Cloud Play", rules: rules(),
    features: { ...STREAM_BASE, rtc_in_kbps: 3000, rtc_out_video: false } });
  assert.strictEqual(v.game, true, "应判为游戏，实际 score=" + v.score);
  assert.ok(v.hits.includes("stream:rtc"), JSON.stringify(v.hits));
});

it("视频会议：有上行视频 → 不判游戏", () => {
  const v = JUDGE.judge({ url: "https://meet.example/room", title: "Meeting", rules: rules(),
    features: { ...STREAM_BASE, rtc_in_kbps: 3000, rtc_out_kbps: 1500, rtc_out_video: true } });
  assert.strictEqual(v.game, false, "视频会议被误判，score=" + v.score);
});

it("全屏视频 + 高频键盘 → 判为游戏/串流", () => {
  const v = JUDGE.judge({ url: "https://stream.example/watch", title: "Play", rules: rules(),
    features: { ...STREAM_BASE, video_ratio: 0.95, video_playing: true, input_key_rate: 3 } });
  assert.strictEqual(v.game, true, "应判为游戏，score=" + v.score);
  assert.ok(v.hits.includes("stream:video+input"));
});

it("B 站全屏看视频（低按键频率、无手柄）→ 不判游戏", () => {
  const v = JUDGE.judge({ url: "https://www.bilibili.com/video/BV1", title: "视频", rules: rules(),
    features: { ...STREAM_BASE, video_ratio: 1, video_playing: true, input_key_rate: 0.2 } });
  assert.strictEqual(v.game, false, "视频站被误判，score=" + v.score);
});

it("全屏视频 + 手柄 → 判为游戏", () => {
  const v = JUDGE.judge({ url: "https://stream.example/play", title: "Play", rules: rules(),
    features: { ...STREAM_BASE, video_ratio: 0.9, video_playing: true, gamepad: true } });
  assert.strictEqual(v.game, true, "score=" + v.score);
});

it("只调用 keyboard.lock（悬疑视频站）→ 分数不够，不判游戏", () => {
  const v = JUDGE.judge({ url: "https://video.example/", title: "Video", rules: rules(),
    features: { ...STREAM_BASE, keyboard_lock: true } });
  assert.strictEqual(v.game, false, "单独 keyboard_lock 不该判定，score=" + v.score);
  assert.ok(v.score > 0, "应该有加分");
});

it("键盘锁 + 全屏视频 + 输入 → 高分判为游戏", () => {
  const v = JUDGE.judge({ url: "https://cloud.example/play", title: "Play", rules: rules(),
    features: { ...STREAM_BASE, video_ratio: 0.92, video_playing: true,
                input_key_rate: 2, keyboard_lock: true } });
  assert.strictEqual(v.game, true, "score=" + v.score);
});

it("低码率（<1Mbps）的入站流不算云游戏", () => {
  const v = JUDGE.judge({ url: "https://meet.example/", title: "Meeting", rules: rules(),
    features: { ...STREAM_BASE, rtc_in_kbps: 300, rtc_out_video: false } });
  assert.strictEqual(v.game, false, "score=" + v.score);
});

// ---------- Flash 模拟 / WebGPU ----------
it("Ruffle 跑 Flash 游戏（canvas + 帧率 + Ruffle）→ 判为游戏", () => {
  const v = JUDGE.judge({ url: "https://flash.example/play", title: "Game", rules: rules(),
    features: { ...STREAM_BASE, canvas_ratio: 1, fps: 60, engines: ["Ruffle"] } });
  assert.strictEqual(v.game, true, "score=" + v.score);
  assert.ok(v.hits.includes("engine:Ruffle"));
});

it("EmulatorJS 老游戏 → 判为游戏", () => {
  const v = JUDGE.judge({ url: "https://emu.example/play", title: "Retro", rules: rules(),
    features: { ...STREAM_BASE, canvas_ratio: 0.9, fps: 60, engines: ["EmulatorJS"] } });
  assert.strictEqual(v.game, true, "score=" + v.score);
});

it("WebGPU 游戏（canvas + 帧率 + webgpu）→ 刚好到阈值，判为游戏", () => {
  const v = JUDGE.judge({ url: "https://gpu.example/game", title: "Play", rules: rules(),
    features: { ...STREAM_BASE, canvas_ratio: 1, fps: 60, webgpu: true } });
  assert.strictEqual(v.score, 40, "分数应该是 40，实际 " + v.score);
  assert.strictEqual(v.game, true);
  assert.ok(v.hits.includes("webgpu"));
});

it("只有 WebGPU、没有 canvas/帧率（3D 演示站）→ 不误判", () => {
  const v = JUDGE.judge({ url: "https://three.example/demo", title: "Samples", rules: rules(),
    features: { ...STREAM_BASE, webgpu: true } });
  assert.strictEqual(v.game, false, "score=" + v.score);
});

it("嵌了 .swf 且有大 canvas → 判为游戏（Ruffle 还没初始化的兜底）", () => {
  const v = JUDGE.judge({ url: "https://old.example/game.swf", title: "Old Game", rules: rules(),
    features: { ...STREAM_BASE, canvas_ratio: 0.8, fps: 30, flash_embed: true } });
  assert.strictEqual(v.game, true, "score=" + v.score);
  assert.ok(v.hits.includes("flash_embed"));
});

it("只有残缺的 .swf 横幅、没有 canvas → 不判游戏", () => {
  const v = JUDGE.judge({ url: "https://old.example/", title: "首页", rules: rules(),
    features: { ...STREAM_BASE, flash_embed: true } });
  assert.strictEqual(v.game, false, "score=" + v.score);
});

it("canvas 占视口 40% 也算（不再要求 60%）", () => {
  const v = JUDGE.judge({ url: "https://gpu.example/demo", title: "Demo", rules: rules(),
    features: { ...STREAM_BASE, canvas_ratio: 0.4, fps: 60, webgpu: true } });
  assert.strictEqual(v.score, 40, "分数不对：" + v.score);
  assert.strictEqual(v.game, true);
});

it("canvas 只有 20% → 不算", () => {
  const v = JUDGE.judge({ url: "https://x.example/", title: "x", rules: rules(),
    features: { ...STREAM_BASE, canvas_ratio: 0.2, fps: 60 } });
  assert.strictEqual(v.score, 10, "只该拿帧率分：" + v.score);
});

let failed = 0;
for (const [ok, name, msg] of results) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
  if (!ok) failed += 1;
}
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
