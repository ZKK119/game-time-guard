// 后台：每 30 秒判定一次当前标签，决定「放行并计时」还是「拦截」
try { chrome.storage.local.set({ swStartedAt: Date.now() }); } catch (_) {}
importScripts(
  "lib/schema.js", "lib/rules.js", "lib/policy-engine.js",
  "lib/game-timer.js", "lib/auth.js", "lib/judge.js",
  "lib/store.js", "lib/probe.js", "lib/records.js", "lib/session-tracker.js",
  "lib/shared-client.js", "lib/policy-cache.js", "lib/offline-queue.js", "lib/migrate.js", "lib/mobile-bridge.js",
);

const TICK_ALARM = "sg-tick";
const PROBE_TTL_MS = 300000;   // 同一页面 5 分钟内不重复采样（省 CPU）
const BLOCK_PAGE = "pages/block.html";
const probeCache = new Map();      // tabId -> { url, at, features }
// Task 9：多标签会话追踪。存在即计时，多标签按 UTC 区间并集结算。
let tracker = SG.SESSIONS.create();
let activeTabId = null;
// Task 10：桌面策略缓存 + 离线用量队列
let policyCache = SG.POLICY_CACHE.create();
let outbox = SG.OUTBOX.create();
let mobileClientId = null;
async function getMobileClientId() {
  if (mobileClientId) return mobileClientId;
  try {
    const data = await chrome.storage.local.get(["sg.mobileClientId"]);
    const storedClientId = data["sg.mobileClientId"];
    mobileClientId = typeof storedClientId === "string" && /^[A-Za-z0-9_-]{24,80}$/.test(storedClientId)
      ? storedClientId : "browser-" + Date.now().toString(16) + "-" + Math.floor(Math.random() * 0x7fffffff).toString(16).padStart(16, "0");
    if (storedClientId !== mobileClientId) await chrome.storage.local.set({ "sg.mobileClientId": mobileClientId });
  } catch (_) { mobileClientId = "browser-" + Date.now().toString(16) + "-0000000000000000"; }
  return mobileClientId;
}

async function reportMobileActivity(cfg, tabs) {
  if (!cfg) return;
  const clientId = await getMobileClientId();
  const report = SG.MOBILE_BRIDGE.activity(clientId, tracker.sessions, tabs, "浏览器");
  await bridgeFetch(cfg, "/sg/v2/activity", {
    method: "POST", headers: { "Content-Type": "application/json", "X-SG-Client-ID": clientId }, body: JSON.stringify(report),
  });
}

async function pollMobileCommands(cfg) {
  if (!cfg) return;
  const clientId = await getMobileClientId();
  const data = await bridgeFetch(cfg, "/sg/v2/mobile-commands", {
    headers: { "X-SG-Client-ID": clientId },
  });
  const commands = data && Array.isArray(data.commands) ? data.commands : [];
  for (const command of commands) {
    const result = await SG.MOBILE_BRIDGE.execute(command, clientId, tracker, chrome.tabs, Date.now());
    if (!result) continue;
    await bridgeFetch(cfg, "/sg/v2/mobile-commands/result", {
      method: "POST", headers: { "Content-Type": "application/json", "X-SG-Client-ID": clientId }, body: JSON.stringify(result),
    });
  }
}

let savedSyncValues = {};
async function saveSyncState() {
  try {
    const values = {
      "sg.policyCache": SG.POLICY_CACHE.serialize(policyCache),
      "sg.outbox": SG.OUTBOX.serialize(outbox),
    };
    const changes = {};
    const encoded = {};
    for (const key of Object.keys(values)) {
      encoded[key] = JSON.stringify(values[key]);
      if (encoded[key] !== savedSyncValues[key]) changes[key] = values[key];
    }
    if (!Object.keys(changes).length) return;
    await chrome.storage.local.set(changes);
    // Mark as saved only after storage accepts the write; a failure must be retryable.
    for (const key of Object.keys(changes)) savedSyncValues[key] = encoded[key];
  } catch (_) {}
}

async function loadSyncState() {
  try {
    const data = await chrome.storage.local.get(["sg.policyCache", "sg.outbox"]);
    if (data && data["sg.policyCache"]) policyCache = SG.POLICY_CACHE.deserialize(data["sg.policyCache"]);
    if (data && data["sg.outbox"]) outbox = SG.OUTBOX.deserialize(data["sg.outbox"]);
    if (data && data["sg.policyCache"]) savedSyncValues["sg.policyCache"] = JSON.stringify(SG.POLICY_CACHE.serialize(policyCache));
    if (data && data["sg.outbox"]) savedSyncValues["sg.outbox"] = JSON.stringify(SG.OUTBOX.serialize(outbox));
  } catch (_) {}
}

/** 拉桌面权威策略；失败返回 null（调用方按离线处理） */
async function fetchPolicy(cfg) {
  if (!cfg) return null;
  const raw = await bridgeFetch(cfg, "/sg/v2/policy");
  if (!raw) return null;
  const validated = SG.SHARED_CLIENT.validateSnapshot(raw);
  if (!validated.ok) return { error: validated.error };
  return { snapshot: validated.snapshot };
}

/** 重连后把队列里的区间补交给桌面端（幂等 eventId） */
async function flushOutbox(cfg, now) {
  if (!cfg) return { sent: 0, failed: 0 };
  const ready = SG.OUTBOX.pending(outbox, now);
  let sent = 0;
  let failed = 0;
  for (const ev of ready) {
    let res = null;
    try {
      res = await bridgeFetch(cfg, "/sg/v2/intervals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(ev),
      });
    } catch (_) { res = null; }
    if (res) {
      outbox = SG.OUTBOX.ack(outbox, ev.eventId).queue;
      sent += 1;
    } else {
      outbox = SG.OUTBOX.fail(outbox, ev.eventId, now, { error: "desktop-unavailable" }).queue;
      failed += 1;
    }
  }
  if (sent || failed) await saveSyncState();
  return { sent, failed };
}

/**
 * 用桌面权威策略覆盖本地判定。
 * 优先级：紧急锁定 > 临时放行 > 时段窗口 > 额度。
 * 离线/无快照时不动本地判定，只把"仅本浏览器"标出来。
 */
function applyDesktopPolicy(decision, effective, now) {
  if (!effective || !effective.snapshot) {
    decision.offlineOnly = Boolean(effective && effective.offline);
    decision.policySource = effective ? effective.source : "local";
    decision.policyNote = effective ? effective.note : "";
    return;  // 没有桌面策略：沿用本地规则，但已标记仅本浏览器
  }
  const snap = effective.snapshot;
  decision.policySource = effective.source;
  decision.policyNote = effective.note;
  decision.offlineOnly = Boolean(effective.offline);
  decision.desktopRevision = snap.revision;

  if (snap.emergencyLocked) {
    decision.decision = "BLOCK";
    decision.reason = "emergency-lock";
    return;
  }
  const allowUntil = snap.temporaryAllowUntilUtc ? Date.parse(snap.temporaryAllowUntilUtc) : NaN;
  if (Number.isFinite(allowUntil) && allowUntil > now) {
    decision.decision = "ALLOW";
    decision.reason = "temporary-allow";
    decision.remainingMs = allowUntil - now; // 临时放行仍计时，但不受额度限制，最长至 UTC 截止点
    decision.desktopWindowEndAt = allowUntil;
    return;
  }
  const dayKey = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date(now).getDay()];
  const localDate = new Date(now);
  const today = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, "0")}-${String(localDate.getDate()).padStart(2, "0")}`;
  let window = snap.overrides && snap.overrides[today] !== undefined
    ? snap.overrides[today]
    : (snap.windows ? snap.windows[dayKey] : null);
  if (window === null || window === undefined) {
    decision.decision = "BLOCK";
    decision.reason = "outside-window";
    return;
  }
  const d = new Date(now);
  const minutes = d.getHours() * 60 + d.getMinutes();
  if (minutes < window.start || minutes >= window.end) {
    decision.decision = "BLOCK";
    decision.reason = "outside-window";
    return;
  }
  if (Number(snap.remainingMs) <= 0) {
    decision.decision = "BLOCK";
    decision.reason = "quota-exhausted";
    return;
  }
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const endAt = start.getTime() + window.end * 60000;
  decision.desktopWindowEndAt = endAt;
  decision.decision = "ALLOW";
  decision.reason = decision.reason === "quota-exhausted" ? "desktop-allowed" : decision.reason;
  decision.remainingMs = Number(snap.remainingMs);
}

let lastConflictKey = "";
function appendPolicyConflict(error, revision) {
  const key = `${error}|${revision}`;
  if (key === lastConflictKey) return;
  lastConflictKey = key;
  try {
    chrome.storage.local.get(["sg.policyConflicts"], (data) => {
      const list = Array.isArray(data && data["sg.policyConflicts"]) ? data["sg.policyConflicts"] : [];
      list.push({ at: Date.now(), error: String(error), revision: revision === null ? null : Number(revision) });
      chrome.storage.local.set({ "sg.policyConflicts": list.slice(-20) });
    });
  } catch (_) {}
}

async function saveTracker() {
  try { await chrome.storage.local.set({ "sg.workSessions": SG.SESSIONS.serialize(tracker) }); } catch (_) {}
}

async function loadTracker() {
  try {
    const data = await chrome.storage.local.get(["sg.workSessions"]);
    if (data && data["sg.workSessions"]) tracker = SG.SESSIONS.deserialize(data["sg.workSessions"]);
  } catch (_) {}
}

/** 把已关闭的区间归档进当日记录（沿用原 records 结构，字段名做映射） */
function appendWorkSessions(st, closed, now) {
  if (!st || !Array.isArray(closed) || !closed.length) return;
  if (!Array.isArray(st.sessions)) st.sessions = [];
  for (const s of closed) {
    const ms = Math.max(0, Number(s.endUtcMs) - Number(s.startUtcMs));
    if (ms <= 0) continue;
    st.sessions.push({
      id: s.sessionId,
      domain: s.target,
      startAt: s.startUtcMs,
      endAt: s.endUtcMs,
      usedMs: ms,
      status: "normal",
    });
  }
}

function ensureAlarm() {
  try {
    chrome.alarms.create(TICK_ALARM, { periodInMinutes: 0.5 });
  } catch (_) {}
}

async function activeTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab || !tab.url || !/^https?:/.test(tab.url)) return null;
    return tab;
  } catch (_) {
    return null;
  }
}

/** 判断某个 tab 是否当前活动标签（多标签扫描时用来决定是否值得采样） */
async function activeTabish(tab) {
  try {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return Boolean(active && tab && active.id === tab.id);
  } catch (_) {
    return false;
  }
}

async function windowFocused() {
  try {
    const win = await chrome.windows.getLastFocused({ populate: false });
    return Boolean(win && win.focused);
  } catch (_) {
    return false;
  }
}

async function idleActive() {
  try {
    return (await chrome.idle.queryState(120)) === "active";
  } catch (_) {
    return true;
  }
}

function probeKey(tab) {
  // 标题也是键的一部分：单页应用换路由时标题通常会变，从而重新采样
  return `${tab.id}|${tab.url}|${String(tab.title || "").slice(0, 80)}`;
}

/** 汇总各 frame 的采样结果：跨域 iframe 里的游戏靠这一步才能看到 */
function mergeFrames(results) {
  const frames = Array.isArray(results) ? results.filter(Boolean) : [];
  if (!frames.length) return null;
  const top = frames.find((f) => f.frameId === 0) || frames[0];
  const merged = {
    canvas_ratio: 0,
    fps: 0,
    engines: [],
    webgl: false,
    pointer_lock: false,
    no_scroll: Boolean(top && top.result && top.result.no_scroll),
    frames: frames.length,
    video_ratio: 0,
    video_playing: false,
    gamepad: false,
    input_key_rate: 0,
    input_touch_rate: 0,
    keyboard_lock: false,
    webgpu: false,
    flash_embed: false,
    rtc_in_kbps: 0,
    rtc_out_kbps: 0,
    rtc_out_video: false,
    iframes: 0,
    frameDetails: [],
  };
  let seen = false;
  for (const frame of frames) {
    const x = frame.result;
    if (!x) continue;
    seen = true;
    merged.canvas_ratio = Math.max(merged.canvas_ratio, Number(x.canvas_ratio) || 0);
    merged.fps = Math.max(merged.fps, Number(x.fps) || 0);
    merged.webgl = merged.webgl || Boolean(x.webgl);
    merged.pointer_lock = merged.pointer_lock || Boolean(x.pointer_lock);
    // 串流 / 输入信号：取各 frame 里最活跃的那个
    merged.video_ratio = Math.max(merged.video_ratio, Number(x.video_ratio) || 0);
    merged.video_playing = merged.video_playing || Boolean(x.video_playing);
    merged.gamepad = merged.gamepad || Boolean(x.gamepad);
    merged.input_key_rate = Math.max(merged.input_key_rate, Number(x.input_key_rate) || 0);
    merged.input_touch_rate = Math.max(merged.input_touch_rate, Number(x.input_touch_rate) || 0);
    merged.keyboard_lock = merged.keyboard_lock || Boolean(x.keyboard_lock);
    merged.webgpu = merged.webgpu || Boolean(x.webgpu);
    merged.flash_embed = merged.flash_embed || Boolean(x.flash_embed);
    merged.rtc_in_kbps = Math.max(merged.rtc_in_kbps, Number(x.rtc_in_kbps) || 0);
    merged.rtc_out_kbps = Math.max(merged.rtc_out_kbps, Number(x.rtc_out_kbps) || 0);
    merged.rtc_out_video = merged.rtc_out_video || Boolean(x.rtc_out_video);
    merged.iframes = Math.max(merged.iframes, Number(x.iframes) || 0);
    merged.frameDetails.push({
      id: frame.frameId,
      href: String(x.href || "").slice(0, 90),
      canvases: Number(x.canvases) || 0,
      ratio: Math.round((Number(x.canvas_ratio) || 0) * 100) / 100,
    });
    for (const name of x.engines || []) {
      if (!merged.engines.includes(name)) merged.engines.push(name);
    }
  }
  return seen ? merged : null;
}

async function probe(tab) {
  const now = Date.now();
  const key = probeKey(tab);
  const cached = probeCache.get(key);
  if (cached && now - cached.at < (cached.ttl || PROBE_TTL_MS)) return cached.features;
  if (probeCache.size > 40) probeCache.clear();      // 防无限增长

  let features = null;
  try {
    // allFrames：很多游戏站把游戏放在跨域 iframe 里（如 quenq.com → vc.quenq.com），
    // 只看顶层页面会得到 0 分，永远认不出来
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      world: "MAIN",
      func: self.studyGuardProbe,
    });
    features = mergeFrames(results);
  } catch (_) {
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: "MAIN",
        func: self.studyGuardProbe,
      });
      features = mergeFrames([res]);
    } catch (_) {
      features = null;
    }
  }
  // 缓存时长分级：
  //  - 有明显游戏特征 → 5 分钟（省资源）
  //  - 什么都没采到（注入失败/页面还在加载）→ 15 秒后重试
  //  - 有 iframe 但还没特征 → 15 秒后重试（游戏可能正在 iframe 里加载）
  //  - 没有 iframe 的普通页面 → 5 分钟（文字页不会突然变成游戏）
  const signal = features && (
    Number(features.canvas_ratio) > 0 ||
    Number(features.fps) >= 30 ||
    features.webgl ||
    (features.engines || []).length > 0
  );
  let ttl = PROBE_TTL_MS;
  if (!features) ttl = 15000;
  else if (!signal) ttl = Number(features.iframes) > 0 ? 15000 : PROBE_TTL_MS;
  probeCache.set(key, { at: now, features, ttl });
  return features;
}

function setBadge(remainingMs) {
  try {
    const minutes = Math.max(0, Math.ceil(remainingMs / 60000));
    chrome.action.setBadgeText({ text: String(minutes) });
    chrome.action.setBadgeBackgroundColor({ color: minutes > 0 ? "#2d7ef7" : "#c0392b" });
  } catch (_) {}
}

/** 把 {used} / {left} / {quota} / {host} / {next} / {percent} 换成实际值 */
function fillTemplate(tpl, vars) {
  return String(tpl === undefined || tpl === null ? "" : tpl)
    .replace(/\{(\w+)\}/g, (whole, key) =>
      Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : whole);
}

/** 秒数格式化：47:26 / 1:05:09 */
function clockText(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const p = (n) => String(n).padStart(2, "0");
  return h ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}

/** 游戏页角落常驻显示：已玩 / 剩余，页面内每秒自走，后台每跳校准一次 */
function renderHud(payload) {
  try {
    const isTop = window.top === window;
    if (!isTop) {
      const sw = (window.screen && window.screen.width) || 0;
      const sh = (window.screen && window.screen.height) || 0;
      const looksFullscreen = Boolean(document.fullscreenElement) ||
        (sw > 0 && sh > 0 && window.innerWidth >= sw - 2 && window.innerHeight >= sh - 2);
      if (!looksFullscreen) return;
    }

    const ID = "sg-hud";
    const host = document.fullscreenElement || document.documentElement;
    let el = document.getElementById(ID);
    if (!el) {
      el = document.createElement("div");
      el.id = ID;
      el.style.cssText = "position:fixed;z-index:2147483647;display:flex;flex-direction:column;"
        + "gap:6px;min-width:210px;padding:10px 14px;border-radius:12px;"
        + "background:rgba(12,17,28,.9);color:#fff;border:1px solid rgba(255,255,255,.16);"
        + "font:600 14px/1.35 system-ui,'Microsoft YaHei',sans-serif;pointer-events:none;"
        + "box-shadow:0 10px 28px rgba(0,0,0,.45);white-space:nowrap;transition:opacity .3s";
      el.innerHTML =
        '<div style="display:flex;align-items:baseline;gap:10px">'
        + '<span data-k="used" style="font-size:15px;color:#e8eefc"></span>'
        + '<span data-k="left" style="font-size:19px;font-weight:800;letter-spacing:.5px"></span>'
        + '</div>'
        + '<div style="height:7px;background:rgba(255,255,255,.18);border-radius:4px;overflow:hidden">'
        + '<i data-k="bar" style="display:block;height:100%;width:0;background:#4ade80"></i></div>'
        + '<div data-k="hint" style="font-size:11.5px;font-weight:500;color:#9fb0cc"></div>';
      el.__sg = { timer: null, base: null, refreshedAt: 0 };
    }
    if (el.parentNode !== host) host.appendChild(el);

    // 位置：四角吸附（tl / tr / bl / br），大小用整体缩放
    const corner = String(payload.corner || "tr");
    const vertical = corner.charAt(0) === "b" ? "bottom" : "top";
    const horizontal = corner.charAt(1) === "l" ? "left" : "right";
    const scale = Math.min(2, Math.max(0.7, Number(payload.scale) || 1));
    el.style.top = vertical === "top" ? "14px" : "auto";
    el.style.bottom = vertical === "bottom" ? "14px" : "auto";
    el.style.left = horizontal === "left" ? "14px" : "auto";
    el.style.right = horizontal === "right" ? "14px" : "auto";
    el.style.transformOrigin = vertical + " " + horizontal;
    el.style.transform = "scale(" + scale + ")";

    // 校准基准：后台每 30 秒给一次真值，页面内自己每秒走
    el.__sg.base = {
      usedMs: Number(payload.usedMs) || 0,
      leftMs: Number(payload.leftMs) || 0,
      quotaMs: Number(payload.quotaMs) || 0,
      at: Date.now(),
    };
    el.__sg.refreshedAt = Date.now();

    function clock(ms) {
      const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const sec = total % 60;
      const pad = (n) => (n < 10 ? "0" + n : String(n));
      return h ? h + ":" + pad(m) + ":" + pad(sec) : pad(m) + ":" + pad(sec);
    }

    function paint() {
      const base = el.__sg.base;
      if (!base) return;
      const drift = Math.max(0, Date.now() - base.at);
      const used = base.usedMs + drift;
      const left = Math.max(0, base.leftMs - drift);
      const quota = base.quotaMs || 1;
      const leftMin = left / 60000;
      const color = leftMin <= 5 ? "#f87171" : leftMin <= 15 ? "#fbbf24" : "#4ade80";

      const usedEl = el.querySelector('[data-k="used"]');
      const leftEl = el.querySelector('[data-k="left"]');
      const barEl = el.querySelector('[data-k="bar"]');
      const hintEl = el.querySelector('[data-k="hint"]');
      if (usedEl) usedEl.textContent = "已玩 " + clock(used);
      if (leftEl) { leftEl.textContent = "剩 " + clock(left); leftEl.style.color = color; }
      if (barEl) {
        barEl.style.width = Math.max(0, Math.min(100, (left / quota) * 100)) + "%";
        barEl.style.background = color;
      }
      if (hintEl) {
        const danger = leftMin <= 5;
        const hintText = String(danger ? (payload.hintDanger || "") : (payload.hint || ""));
        hintEl.textContent = hintText;
        hintEl.style.display = hintText.trim() ? "block" : "none";   // 留空 = 不显示这一行
        hintEl.style.color = danger ? "#fca5a5" : "#9fb0cc";
      }
      el.style.borderColor = leftMin <= 5 ? "rgba(248,113,113,.85)" : "rgba(255,255,255,.16)";
      // 后台 2 分钟没来校准 → 变淡（说明已离开或后台停了）
      el.style.opacity = Date.now() - el.__sg.refreshedAt > 120000 ? "0.45" : "1";
    }

    paint();
    if (!el.__sg.timer) el.__sg.timer = setInterval(paint, 1000);

    // 进出全屏时立刻跟随
    if (!window.__sgHudFs) {
      window.__sgHudFs = true;
      document.addEventListener("fullscreenchange", function () {
        const node = document.getElementById("sg-hud");
        if (!node) return;
        const h = document.fullscreenElement || document.documentElement;
        if (node.parentNode !== h) h.appendChild(node);
      });
    }
  } catch (_) {}
}

/** 开始玩 / 时间用完时的大提示（8 秒，居中，字大） */
function showGuardNotice(payload) {
  try {
    const isTop = window.top === window;
    if (!isTop) {
      const sw = (window.screen && window.screen.width) || 0;
      const sh = (window.screen && window.screen.height) || 0;
      const looksFullscreen = Boolean(document.fullscreenElement) ||
        (sw > 0 && sh > 0 && window.innerWidth >= sw - 2 && window.innerHeight >= sh - 2);
      // 子 frame 平时不显示，避免同一页面出现两个角标；
      // 但游戏用 iframe 真全屏时，只有这个 frame 是可见的，必须由它来显示
      if (!looksFullscreen) return;
    }
    const ID = "sg-guard-notice";
    const old = document.getElementById(ID);
    if (old) old.remove();
    const host = document.fullscreenElement || document.documentElement;
    const pos = String(payload.pos || "center");
    const scale = Math.min(2, Math.max(0.7, Number(payload.scale) || 1));
    const box = document.createElement("div");
    box.id = ID;
    const place = pos === "top"
      ? "top:9%;transform:translateX(-50%) scale(" + scale + ");transform-origin:top center;"
      : pos === "bottom"
        ? "bottom:9%;transform:translateX(-50%) scale(" + scale + ");transform-origin:bottom center;"
        : "top:50%;transform:translate(-50%,-50%) scale(" + scale + ");transform-origin:center center;";
    box.style.cssText = "position:fixed;z-index:2147483647;left:50%;" + place
      + "max-width:min(560px,86vw);padding:22px 28px;border-radius:16px;text-align:center;"
      + "background:rgba(10,14,24,.94);color:#fff;border:1px solid rgba(255,255,255,.18);"
      + "box-shadow:0 18px 50px rgba(0,0,0,.55);pointer-events:none;"
      + "font:500 15px/1.6 system-ui,'Microsoft YaHei',sans-serif;transition:opacity .8s";
    // 用 textContent 而不是 innerHTML：家长可改文案，不能让其中的 < > 破坏排版
    const rows = [
      { text: String(payload.title || ""), css: "font-size:26px;font-weight:800;letter-spacing:1px;margin-bottom:10px;white-space:pre-line" },
      { text: String(payload.text || ""), css: "font-size:17px;font-weight:600;line-height:1.7;white-space:pre-line" },
      { text: String(payload.sub || ""), css: "margin-top:12px;font-size:13px;color:#9fb0cc;white-space:pre-line" },
    ];
    let shown = 0;
    for (const row of rows) {
      if (!row.text.trim()) continue;          // 留空 = 这一行不显示
      const el = document.createElement("div");
      el.style.cssText = row.css;
      el.textContent = row.text;
      box.appendChild(el);
      shown += 1;
    }
    if (!shown) return;                        // 三行都留空就不弹了
    host.appendChild(box);
    const hold = Math.max(3000, Number(payload.holdMs) || 8000);
    setTimeout(() => { box.style.opacity = "0"; }, hold);
    setTimeout(() => { try { box.remove(); } catch (_) {} }, hold + 900);
  } catch (_) {}
}

/** 把已关闭的会话归档进「记录」并清空（archive 会重置 st.sessions） */
async function flushSessions(st, now) {
  if (!st || !Array.isArray(st.sessions) || !st.sessions.length) return;
  try {
    const records = await SG.STORE.getRecords();
    await SG.STORE.saveRecords(SG.RECORDS.archive(records, st, now));
  } catch (_) {}
}

function blockUrl(tab, verdict, decision, st, rules) {
  const quota = SG.POLICY.totalQuotaMs(rules, st);
  const params = new URLSearchParams({
    host: verdict.host || "",
    // 用策略原因（outside-window / quota-exhausted / emergency…），不是识别原因
    reason: decision.reason || verdict.reason || "",
    decision: decision.decision,
    at: String(Date.now()),
    used: String(Math.floor((st.usedMs || 0) / 1000)),
    quota: String(Math.floor(quota / 1000)),
    next: String(decision.nextOpenAt || "")
  });
  return chrome.runtime.getURL(BLOCK_PAGE) + "?" + params.toString();
}

async function redirect(tab, verdict, decision, st, rules) {
  const target = blockUrl(tab, verdict, decision, st, rules);
  const own = chrome.runtime.getURL(BLOCK_PAGE);
  if (tab.url.startsWith(own)) return;          // 已在拦截页，别循环
  try {
    await chrome.storage.local.set({
      lastBlock: {
        host: verdict.host || "",
        reason: decision.reason || verdict.reason || "",
        decision: decision.decision,
        at: Date.now(),
        usedSeconds: Math.floor((st.usedMs || 0) / 1000),
        quotaSeconds: Math.floor(SG.POLICY.totalQuotaMs(rules, st) / 1000),
        nextOpenAt: decision.nextOpenAt || 0
      }
    });
    await chrome.tabs.update(tab.id, { url: target });
  } catch (_) {}
}

let ticking = false;

async function tick() {
  if (ticking) return;              // 并发保护：启动 tick 与事件 tick 不叠加
  ticking = true;
  try {
    await tickOnce();
  } finally {
    ticking = false;
  }
}

let lastBeatAt = 0;

// ---------- 与桌面端共享账本（本机接口） ----------
const BRIDGE_TIMEOUT_MS = 1500;

async function bridgeConfig() {
  try {
    const data = await chrome.storage.local.get(["sg.bridge"]);
    const b = data["sg.bridge"];
    if (!b || b.enabled === false || !b.url) return null;
    return { url: String(b.url).replace(/\/+$/, ""), token: String(b.token || "") };
  } catch (_) {
    return null;
  }
}

async function bridgeFetch(cfg, path, init) {
  if (!cfg || typeof fetch !== "function") return null;
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), BRIDGE_TIMEOUT_MS) : null;
  try {
    const headers = Object.assign({}, (init && init.headers) || {});
    if (cfg.token) headers["X-SG-Token"] = cfg.token;
    const res = await fetch(cfg.url + path, Object.assign({}, init, { headers, signal: ctrl ? ctrl.signal : undefined }));
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function bridgeStatus(cfg) {
  const data = await bridgeFetch(cfg, "/sg/status");
  return data && data.ok ? data : null;
}

async function bridgeAdd(cfg, ms, source) {
  if (!cfg || !(ms > 0)) return null;
  const data = await bridgeFetch(cfg, "/sg/add", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ms: Math.round(ms), source: source || "浏览器插件" }),
  });
  return data && data.ok ? data : null;
}

let lastJudgeKey = "";

/** 记录每次「结论变化」的判定，供诊断页查看（同一个站同一结论不重复记） */
async function logJudgement(verdict, decision, features) {
  try {
    const key = [verdict.host, verdict.reason, verdict.game ? "G" : "N",
                 decision ? decision.decision : ""].join("|");
    if (key === lastJudgeKey) return;
    lastJudgeKey = key;
    const data = await chrome.storage.local.get(["sg.judgeLog"]);
    const list = Array.isArray(data["sg.judgeLog"]) ? data["sg.judgeLog"] : [];
    list.push({
      at: Date.now(),
      host: verdict.host || "",
      game: Boolean(verdict.game),
      reason: verdict.reason || "",
      score: Number(verdict.score) || 0,
      hits: (verdict.hits || []).slice(0, 5),
      action: decision ? decision.decision : "",
      why: decision ? decision.reason : "",
      feat: features
        ? {
            frames_detail: (features.frameDetails || []).slice(0, 6),
            frames: Number(features.frames) || 1,
            iframes: Number(features.iframes) || 0,
            canvas: Math.round((Number(features.canvas_ratio) || 0) * 100) / 100,
            fps: Math.round(Number(features.fps) || 0),
            engines: (features.engines || []).join(","),
            video: Math.round((Number(features.video_ratio) || 0) * 100) / 100,
            rtc: Number(features.rtc_in_kbps) || 0,
          }
        : null,
    });
    await chrome.storage.local.set({ "sg.judgeLog": list.slice(-80) });
  } catch (_) {}
}

async function gameTabsNow(rules) {
  // 重新查存活标签：单标签时代的 activeTab 只能看到一个，多游戏标签会被漏计。
  let tabs = [];
  try { tabs = await chrome.tabs.query({}); } catch (_) { tabs = []; }
  const out = [];
  let activeId = null;
  try {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active) activeId = active.id;
  } catch (_) {}
  for (const tab of tabs) {
    if (!tab || !tab.url || !/^https?:/.test(tab.url)) continue;
    // 先用 URL/标题判：命中名单或关键词就不用往页面里注入脚本（省 CPU）
    let verdict = SG.JUDGE.prejudge({ url: tab.url, title: tab.title, rules });
    if (!verdict || !verdict.game) {
      // 仅对「当前活动标签」做特征采样：后台标签采样既不必要也费 CPU。
      // 采样结果进 probeCache，30 秒后的 tick 复用，不会重复注入。
      const isActive = tab.id === activeId;
      if (!isActive) continue;
      const features = await probe(tab);
      verdict = SG.JUDGE.judge({ url: tab.url, title: tab.title, features, rules });
    }
    if (verdict && verdict.game) out.push({ tab, verdict });
  }
  return { tabs, gameTabs: out };
}

async function tickOnce() {
  const now = Date.now();
  // 心跳只用于诊断，最多 2 分钟写一次（每次写盘都是一次磁盘 IO）
  if (now - lastBeatAt > 120000) {
    lastBeatAt = now;
    try { chrome.storage.local.set({ swTickAt: now }); } catch (_) {}
  }
  const rules = await SG.STORE.getRules();
  let st = (await SG.STORE.getState()) || SG.SCHEMA.createState(now);
  const recovered = SG.TIMER.recover(st, now);
  st = recovered.state;
  const rolled = Boolean(recovered.anomaly);

  const bridgeCfg = await bridgeConfig();
  const shared = bridgeCfg ? await bridgeStatus(bridgeCfg) : null;

  // Task 10：拉取桌面权威策略快照，成功才更新缓存（失败一律保留旧快照，不回退本地规则）
  let desktopPolicy = null;
  if (bridgeCfg) {
    const fetched = await fetchPolicy(bridgeCfg);
    if (fetched && fetched.snapshot) {
      const saved = SG.POLICY_CACHE.save(policyCache, fetched.snapshot, now);
      if (saved.ok) {
        policyCache = saved.cache;
        desktopPolicy = fetched.snapshot;
      } else {
        // revision 冲突/回退：不静默覆盖，留痕并继续用缓存
        appendPolicyConflict(saved.error, fetched.snapshot.revision);
        desktopPolicy = policyCache.snapshot;
      }
      await saveSyncState();
      // 记录最近一次真正拿到桌面策略的时刻，popup 据此区分"在线/离线"，
      // 不能靠"有缓存"就当在线（缓存正是离线时才会用到）。
      try { await chrome.storage.local.set({ "sg.desktopLastOkAt": now }); } catch (_) {}
    } else if (fetched && fetched.error) {
      appendPolicyConflict(fetched.error, null);
    }
    // 在线就把离线队列补交掉（幂等 eventId，重复提交不会重复计）
    if (shared) await flushOutbox(bridgeCfg, now);
  }
  const effective = SG.POLICY_CACHE.effective(policyCache, desktopPolicy);
  // 家长在桌面端关掉插件 → 不拦、不计时（把当前会话收掉）
  if (shared && shared.extensionEnabled === false) {
    const leftovers = SG.SESSIONS.closeAll(tracker, now);
    appendWorkSessions(st, leftovers, now);
    SG.TIMER.closeSession(st, now, "leave");
    st.lastTickAt = now;
    await flushSessions(st, now);
    await SG.STORE.saveState(st);
    setBadge(0);
    return;
  }

  const scan = await gameTabsNow(rules);

  // ---- 维护多标签会话：存活标签延续/新开，离开的关闭 ----
  const liveIds = scan.tabs.map((t) => t.id);
  const gameIds = new Set(scan.gameTabs.map((g) => g.tab.id));
  const closedByEvent = [];
  for (const { tab, verdict } of scan.gameTabs) {
    const res = SG.SESSIONS.touch(tracker, { tabId: tab.id, host: verdict.host, now, source: "web" });
    if (res.closed) closedByEvent.push(res.closed);
    // 当前正在看的那个游戏标签：供拦截/角标使用
    if (!activeTabId || activeTabId === tab.id) activeTabId = tab.id;
  }
  // 已不再判定为游戏的标签 → 关会话。
  // 关键：只有「能确认已不是游戏」才关闭。
  // 靠 canvas/FPS 等特征才认得出的游戏，切到后台后本轮不会重新采样，
  // 若因此直接关掉会话，就会把计时误停（用户要求：标签存在即计时）。
  let activeId = null;
  try {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    activeId = active && active.id != null ? active.id : null;
  } catch (_) {}
  for (const key of Object.keys(tracker.sessions)) {
    const tabId = Number(key);
    if (gameIds.has(tabId)) continue;
    const alive = scan.tabs.find((t) => t.id === tabId);
    if (!alive) continue;                     // 标签已不存在 → 交给 sweep
    const pre = SG.JUDGE.prejudge({ url: alive.url, title: alive.title, rules });
    const confirmedNonGame = Boolean(pre && !pre.game);   // 白名单等明确非游戏
    const activeReevaluated = tabId === activeId;         // 活动标签每轮都会重新判定
    if (!confirmedNonGame && !activeReevaluated) continue; // 后台且无法确认 → 保留会话继续计时
    const closed = SG.SESSIONS.leave(tracker, tabId, now);
    if (closed) closedByEvent.push(closed);
  }
  // 幽灵会话（标签已不存在）与断档
  const swept = SG.SESSIONS.sweep(tracker, now, { liveTabIds: liveIds });
  const closedAll = closedByEvent.concat(swept);
  if (closedAll.length) appendWorkSessions(st, closedAll, now);

  const anyGame = SG.SESSIONS.activeCount(tracker) > 0;

  // 手机控制台桥接必须在所有早退路径之前运行：即使当前没有活动游戏，
  // 也要上报空活动以触发桌面服务的 30 秒停止宽限，并领取已确认的关标签命令。
  if (bridgeCfg) {
    try { await reportMobileActivity(bridgeCfg, scan.tabs); } catch (_) {}
    try { await pollMobileCommands(bridgeCfg); } catch (_) {}
  }

  // 当前 tab：优先用真正活动的那一个；它若不再是游戏，就退回任一存活游戏标签
  let tab = null;
  let verdict = null;
  try {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active && active.id != null) {
      const hit = scan.gameTabs.find((g) => g.tab.id === active.id);
      if (hit) { tab = hit.tab; verdict = hit.verdict; }
    }
  } catch (_) {}
  if (!tab && scan.gameTabs.length) {
    tab = scan.gameTabs[0].tab;
    verdict = scan.gameTabs[0].verdict;
  }
  // 所有游戏标签都在后台、且本轮没被重新采样（特征型游戏）：
  // 用存活会话继续计时，不能因为「当前看的是别的页面」就停表。
  if (!verdict) {
    const tracked = Object.values(tracker.sessions)[0];
    if (tracked) {
      verdict = { host: tracked.target, game: true, reason: "tracked-session", score: 999, hits: ["tracked"] };
    }
  }

  if (!anyGame || !verdict) {
    SG.TIMER.closeSession(st, now, "leave");
    st.lastTickAt = now;
    if (rolled || closedAll.length) {
      await flushSessions(st, now);
      await SG.STORE.saveState(st);
    }
    setBadge(SG.POLICY.totalQuotaMs(rules, st) - (st.usedMs || 0));
    // 普通浏览（无游戏标签、无会话变化）不写盘：每次 tick 都落盘会产生无意义的磁盘 IO。
    if (closedAll.length || rolled) await saveTracker();
    return;
  }

  // 当前活动标签不是游戏，但别的标签还在玩 → 不打开新页面拦截（否则会打断正常浏览），
  // 只结算已存在的游戏区间并更新角标。
  let activeIsGame = false;
  if (tab) {
    try {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      activeIsGame = Boolean(active && active.id === tab.id);
    } catch (_) { activeIsGame = true; }
  }

  let features = null;
  if (tab && activeIsGame && !verdict.game) {
    features = await probe(tab);
    verdict = SG.JUDGE.judge({ url: tab.url, title: tab.title, features, rules });
  }
  if (tab && activeIsGame && !verdict.game) {
    await logJudgement(verdict, null, features);
  }

  const decision = SG.POLICY.evaluate({ now, rules, state: st, domain: verdict.host });
  // Task 10/11：桌面端是在线策略唯一权威。有快照时用桌面口径覆盖本地判定，
  // 缓存/离线时明确标注"仅本浏览器"，绝不能反过来修改桌面规则。
  applyDesktopPolicy(decision, effective, now);
  // 共享账本有额度时以它为准（桌面端和插件共用一个时间池）
  // 旧版 /sg/status 额度兼容仅用于没有 V2 策略快照的桌面端；
  // 一旦拿到 V2，桌面快照已经包含 authoritative remainingMs，不能再被旧状态覆盖，
  // 否则临时放行绕额度会被 legacy 分支反向推翻。
  if (!effective.snapshot && shared && decision.decision === "ALLOW" && Number(shared.remainingMs) <= 0) {
    decision.decision = "BLOCK";
    decision.reason = "quota-exhausted";
  }
  // 反过来：本地额度算完了，但共享账本还有时间 → 以账本为准放行
  if (!effective.snapshot && shared && decision.decision === "BLOCK" && decision.reason === "quota-exhausted"
      && Number(shared.remainingMs) > 0) {
    decision.decision = "ALLOW";
    decision.reason = "shared-quota";
  }
  if (activeIsGame) await logJudgement(verdict, decision, features);

  if (decision.decision === "ALLOW") {
    // 计时口径：只要还有游戏标签（含后台/最小化），墙钟就在走。
    // 多个标签同时开着也只按墙钟走一份，天然就是并集，不会倍增。
    const localWin = SG.POLICY.windowFor(rules, now);
    const localWindowEndAt = localWin ? SG.POLICY.atTime(now, localWin.end) : null;
    const windowEndAt = typeof decision.desktopWindowEndAt === "number"
      ? decision.desktopWindowEndAt
      : localWindowEndAt;
    const wasPlaying = Boolean(st.current && st.current.domain);
    const res = SG.TIMER.accrue(
      st, now,
      { domain: verdict.host, anyGame: true, focused: true, idle: true },
      { remainingMs: decision.remainingMs, windowEndAt },
    );
    st = res.state;
    if (st.current) st.current.title = String(tab && tab.title ? tab.title : "").slice(0, 160);
    const startedNow = !wasPlaying && Boolean(st.current);
    st.lastTickAt = now;
    await flushSessions(st, now);
    await SG.STORE.saveState(st);
    await saveTracker();

    let leftMs = SG.TIMER.remainingMs(st, rules);
    if (shared) {
      const added = await bridgeAdd(bridgeCfg, res.delta, "浏览器插件");
      const src = added || shared;
      // 临时放行由桌面 V2 快照明确授权并绕过 quota；旧 /sg/status 的 remainingMs=0
      // 不能在 UI 的第二次额度检查里重新拦截它。
      leftMs = decision.reason === "temporary-allow"
        ? Math.max(0, Number(decision.remainingMs || 0) - Number(res.delta || 0))
        : Math.max(0, Number(src.remainingMs) || 0);
    } else if (res.delta > 0) {
      // 桌面端离线：不丢用量，把这段实际区间持久排队，重连后幂等补交。
      // eventId 用会话 id + 区间端点，同一段不会重复入队。
      const seg = {
        eventId: `web-${st.current && st.current.id ? st.current.id : "anon"}-${Math.round(now - res.delta)}-${Math.round(now)}`,
        sessionId: (st.current && st.current.id) ? String(st.current.id) : `anon-${Math.round(now)}`,
        startUtc: new Date(now - res.delta).toISOString(),
        endUtc: new Date(now).toISOString(),
        source: "web",
        target: verdict.host || "",
      };
      const queued = SG.OUTBOX.enqueue(outbox, seg, now);
      if (queued.ok) { outbox = queued.queue; await saveSyncState(); }
    }
    if (!activeIsGame) {
      // 别的标签在玩、当前在看正常页面：只更新角标，不跳转
      setBadge(leftMs);
      return;
    }
    if (leftMs <= 0) {
      // 刚好吃满额度 → 立刻拦截
      await redirect(tab, verdict, { ...decision, decision: "BLOCK", reason: "quota-exhausted" },
                     st, rules);
      setBadge(0);
      return;
    }

    const quotaMs = SG.POLICY.totalQuotaMs(rules, st);
    const vars = {
      used: clockText(st.usedMs),
      left: clockText(leftMs),
      quota: clockText(quotaMs),
      host: verdict.host || "",
      percent: quotaMs > 0 ? String(Math.max(0, Math.round((leftMs / quotaMs) * 100))) : "0",
      next: decision.nextOpenAt
        ? new Date(decision.nextOpenAt).toLocaleString("zh-CN", { hour12: false })
        : "",
    };
    const hudArgs = {
      usedMs: Number(st.usedMs || 0),
      leftMs,
      quotaMs,
      corner: rules.hudCorner || "tr",
      scale: Number(rules.hudScale) || 1,
      hint: fillTemplate(rules.hudHint, vars),
      hintDanger: fillTemplate(rules.hudHintDanger, vars),
    };
    if (rules.hudEnabled !== false) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true },
          func: renderHud,
          args: [hudArgs],
        });
      } catch (_) {}
    }

    // 刚开始玩 → 大提示（8 秒）；时间用完 → 也随之提示一次
    if (rules.noticeEnabled !== false && (startedNow || leftMs <= 0)) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true },
          func: showGuardNotice,
          args: [{
            title: fillTemplate(rules.noticeTitle, vars),
            text: fillTemplate(rules.noticeText, vars),
            sub: fillTemplate(rules.noticeSub, vars),
            holdMs: Math.max(3000, Number(rules.noticeSeconds || 8) * 1000),
            pos: rules.noticePos || "center",
            scale: Number(rules.noticeScale) || 1,
          }],
        });
      } catch (_) {}
    }
    setBadge(leftMs);
    return;
  }

  // BLOCK / PAUSE：不计时
  st.lastTickAt = now;
  await flushSessions(st, now);
  await SG.STORE.saveState(st);
  await saveTracker();
  if (activeIsGame) {
    await redirect(tab, verdict, decision, st, rules);
    setBadge(0);
  } else {
    setBadge(0);
  }
}

/** Task 14：首次启动时把 1.8.4 旧数据迁移到统一 schema（幂等） */
async function migrateIfNeeded() {
  try {
    const data = await chrome.storage.local.get(null);
    if (Number(data["sg.schemaVersion"] || 0) >= SG.MIGRATE.TARGET_SCHEMA) return false;
    const migrated = SG.MIGRATE.migrateStorage(data, Date.now());
    await chrome.storage.local.set(migrated);
    return true;
  } catch (_) {
    return false;
  }
}

async function boot() {
  await migrateIfNeeded();
  await SG.STORE.ensureDefaults();
  await loadTracker();
  await loadSyncState();
  ensureAlarm();
  tick();
}

chrome.runtime.onInstalled.addListener(boot);
chrome.runtime.onStartup.addListener(boot);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === TICK_ALARM) tick();
});
// 事件触发的 tick 只对「同一次导航的重复事件」节流：
// 之前按时间一刀切，会把「新标签刚建好（还是 about:blank）」和「页面加载完成」
// 算成一次，导致打开游戏页时漏判、要等 30 秒定时跳才拦。
const EVENT_MIN_GAP_MS = 300;
let lastEventTickAt = 0;
let lastEventKey = "";

function eventTick(tabId, info) {
  const now = Date.now();
  const key = String(tabId) + "|" + ((info && info.status) || "") + "|" + ((info && info.url) || "");
  if (key === lastEventKey && now - lastEventTickAt < EVENT_MIN_GAP_MS) return;
  lastEventKey = key;
  lastEventTickAt = now;
  tick();
}

chrome.tabs.onActivated.addListener((info) => eventTick(info && info.tabId, { status: "activated" }));
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (!info) return;
  // loading 就开始判：已知游戏域名可以在页面还没渲染完时就拦下来
  if (info.status === "loading" || info.status === "complete") eventTick(tabId, info);
});
// 页面里的点击/按键（"点一下才开始"的游戏）：立刻判一次，别等 30 秒
let lastInputTickAt = 0;
try {
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.type !== "sg-input") return;
    const now = Date.now();
    if (now - lastInputTickAt < 1500) return;
    lastInputTickAt = now;
    tick();
  });
} catch (_) {}

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const key of Array.from(probeCache.keys())) {
    if (key.startsWith(tabId + "|")) probeCache.delete(key);
  }
});

boot();
