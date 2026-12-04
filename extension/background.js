importScripts("probe.js", "policy.js");

const HOST = "com.studyguard.host";
const RECONNECT_MIN = 1000;
const RECONNECT_MAX = 30000;
const REPORT_INTERVAL_MS = 2000;
const PLAY_TICK_MS = 30000;       // 兜底节拍（SW 活跃时）
const TICK_ALARM = "sg-tick";     // MV3 可靠的节拍源
const TICK_ALARM_MIN = 0.5;       // 30 秒
const IDLE_SECONDS = 120;         // 空闲超过 2 分钟不计时

let port = null;
let backoff = RECONNECT_MIN;
let failures = 0;
let reporting = false;
let lastReportKey = "";
let lastSampleAt = 0;
const tabUrls = new Map();
const pendingUnlocks = new Map();
const pendingAdmin = new Map();

let play = { goalMinutes: 0, seconds: 0, quotaMet: false };
const allowedTabs = new Map();   // tabId -> 被判定为"允许游戏"时的 URL
let idleState = "active";
let lastPlayAt = 0;

function badge(text, color) {
  try {
    chrome.action.setBadgeText({ text });
    if (color) chrome.action.setBadgeBackgroundColor({ color });
  } catch (_) {}
}

function connect() {
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (_) {
    scheduleReconnect();
    return;
  }
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    port = null;
    scheduleReconnect();
  });
  port.postMessage({
    type: "hello",
    extVersion: chrome.runtime.getManifest().version,
  });
  backoff = RECONNECT_MIN;
}

function scheduleReconnect() {
  failures += 1;
  badge("!", "#c00");
  if (failures > 10) {
    // 不无限重试；把原因留在 popup 里
    chrome.storage.local.set({ lastError: "守护启动失败（重试超过 10 次）" });
    return;
  }
  setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, RECONNECT_MAX);
}

function onHostMessage(msg) {
  if (!msg || !msg.type) return;
  failures = 0;
  badge("");
  if (msg.type === "hello") {
    play = {
      goalMinutes: msg.dailyGameMinutes || 0,
      seconds: msg.playSeconds || 0,
      quotaMet: Boolean(msg.quotaMet),
    };
    chrome.storage.local.set({
      lastState: msg.state || "", mode: msg.mode || "",
      playSeconds: play.seconds, playGoalMinutes: play.goalMinutes,
      quotaMet: play.quotaMet, blockMode: msg.blockMode || "page",
    });
  }
  if (msg.type === "verdict") {
    const tabId = msg.tabId;
    if (typeof tabId === "number") {
      if (msg.decision === "allow") {
        const known = tabUrls.get(tabId) || "";
        if (known) {
          allowedTabs.set(tabId, known);
        } else {
          // SW 重启后 tabUrls 会丢，用 tabs.get 兜底，否则计时永远不启动
          try {
            chrome.tabs.get(tabId, (tab) => {
              if (tab && tab.url) allowedTabs.set(tabId, tab.url);
            });
          } catch (_) {}
        }
      } else {
        allowedTabs.delete(tabId);
      }
    }
  }
  if (msg.type === "play") {
    play.seconds = msg.seconds || 0;
    play.quotaMet = Boolean(msg.quotaMet);
    chrome.storage.local.set({
      playSeconds: play.seconds, quotaMet: play.quotaMet,
      playRemainingSeconds: msg.remainingSeconds || 0,
      playGoalMinutes: msg.goalSeconds ? Math.round(msg.goalSeconds / 60)
                                       : play.goalMinutes,
    });
  }
  if (msg.type === "status") {
    chrome.storage.local.set({ lastState: msg.state || "", mode: msg.mode || "" });
  }
  if (msg.type === "block" && typeof msg.tabId === "number") {
    allowedTabs.delete(msg.tabId);
    applyBlock(msg);
  }
  if (msg.type === "unlocked" || msg.type === "unlock-failed") {
    resolveUnlock(msg);
  }
  if (msg.reqId && pendingAdmin.has(msg.reqId)) {
    const entry = pendingAdmin.get(msg.reqId);
    pendingAdmin.delete(msg.reqId);
    clearTimeout(entry.timer);
    entry.resolve({ ok: msg.type !== "config-error", data: msg });
  }
  if (msg.type === "pass") {
    chrome.storage.local.set({ lastPass: msg.minutes });
  }
}

function applyBlock(msg) {
  const tabId = msg.tabId;
  const action = msg.action || "page";
  try {
    if (action === "close") {
      chrome.tabs.remove(tabId);
      return;
    }
    if (action === "blank") {
      chrome.tabs.update(tabId, { url: "about:blank" });
      return;
    }
  } catch (_) {
    return;
  }
  showBlocked(msg);          // 默认：本机策略拦截页
}

function showBlocked(msg) {
  const known = tabUrls.get(msg.tabId) || "";
  if (known) return renderBlocked(msg, known);
  // 缓存里没有（Service Worker 重启 / 首次）→ 向浏览器要一次
  try {
    chrome.tabs.get(msg.tabId, (tab) => renderBlocked(msg, (tab && tab.url) || ""));
  } catch (_) {
    renderBlocked(msg, "");
  }
}

function renderBlocked(msg, url) {
  let host = "";
  try { host = url ? new URL(url).hostname : ""; } catch (_) {}
  const info = { url, host, at: Date.now(), reason: msg.reason || "",
                 count: msg.count || 0 };
  chrome.storage.local.set({ lastBlock: info });
  const page = self.studyGuardBlockedUrl(
    chrome.runtime.getURL("blocked.html"), info);
  chrome.tabs.update(msg.tabId, { url: page });
}

function resolveUnlock(msg) {
  const entry = pendingUnlocks.get(msg.reqId);
  if (!entry) return;
  pendingUnlocks.delete(msg.reqId);
  clearTimeout(entry.timer);
  if (msg.type === "unlocked") {
    chrome.storage.local.set({ passMinutes: msg.minutes || 0 });
    entry.resolve({ ok: true, minutes: msg.minutes || 0 });
  } else {
    entry.resolve({ ok: false, reason: msg.reason || "failed" });
  }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  return tab || null;
}

async function sample(tab) {
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: self.studyGuardProbe,
    });
    return res ? res.result : null;
  } catch (_) {
    return null;
  }
}

async function reportOnce() {
  if (!port || reporting) return;
  reporting = true;
  try {
    const tab = await activeTab();
    if (!tab || !tab.url || !/^https?:/.test(tab.url)) return;
    const key = `${tab.id}|${tab.url}`;
    const now = Date.now();
    // 关键：不能只在 URL 变化时采样。慢加载的游戏第一次采样帧率/画布还没起来，
    // 之后同一 URL 不再采样就会永久漏判。所以同一 URL 也按间隔重采。
    let features = null;
    if (self.studyGuardShouldSample(key, lastReportKey, now, lastSampleAt)) {
      features = await sample(tab);
      lastSampleAt = now;
    }
    lastReportKey = key;
    tabUrls.set(tab.id, tab.url);
    port.postMessage({
      type: "report",
      tabId: tab.id,
      url: tab.url,
      title: tab.title || "",
      features,
    });
  } finally {
    reporting = false;
  }
}

function adminSend(payload, timeoutMs = 8000) {
  return new Promise((resolve) => {
    if (!port) return resolve({ ok: false, reason: "daemon-down" });
    const reqId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const timer = setTimeout(() => {
      if (pendingAdmin.delete(reqId)) resolve({ ok: false, reason: "timeout" });
    }, timeoutMs);
    pendingAdmin.set(reqId, { resolve, timer });
    port.postMessage({ ...payload, reqId });
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg && msg.type === "admin-login") {
    adminSend({ type: "verifySecret", secret: msg.secret })
      .then((r) => {
        if (!r.ok) return sendResponse({ ok: false, reason: r.reason });
        sendResponse({ ok: Boolean(r.data && r.data.ok),
                       reason: r.data && r.data.reason });
      });
    return true;
  }
  if (msg && msg.type === "admin-request") {
    const op = msg.op;
    const payload = msg.payload || {};
    adminSend({ type: op, ...payload })
      .then((r) => sendResponse(r))
      .catch(() => sendResponse({ ok: false, reason: "error" }));
    return true;
  }
  if (!msg || msg.type !== "unlock-from-page") return false;
  if (!port) {
    sendResponse({ ok: false, reason: "daemon-down" });
    return false;
  }
  const reqId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const timer = setTimeout(() => {
    if (pendingUnlocks.delete(reqId)) {
      sendResponse({ ok: false, reason: "timeout" });
    }
  }, 8000);
  pendingUnlocks.set(reqId, {
    resolve: sendResponse,
    timer,
  });
  port.postMessage({ type: "unlock", secret: msg.secret,
                     action: "release", reqId });
  return true;                      // 异步回复
});

// ---------- 游戏时长计时（只有"被放行的游戏页 + 前台 + 不空闲"才计时） ----------
async function playTick() {
  const now = Date.now();
  let countable = Boolean(port) && !play.quotaMet && allowedTabs.size > 0;
  if (countable && idleState !== "active") countable = false;      // 空闲/锁屏不计时
  if (countable) {
    try {
      const win = await chrome.windows.getLastFocused({ populate: false });
      if (!win || !win.focused) countable = false;                 // 浏览器不在前台
    } catch (_) {
      countable = false;
    }
  }
  let tab = null;
  if (countable) {
    tab = await activeTab();
    if (!tab || !tab.url || !/^https?:/.test(tab.url)) countable = false;
    else if (!allowedTabs.has(tab.id)) countable = false;          // 不是被放行的游戏页
    else if (allowedTabs.get(tab.id) !== tab.url) countable = false; // 页面已跳走
  }
  if (!countable) {
    lastPlayAt = now;                 // 不计时的区间，之后不能补记
    return;
  }
  const seconds = self.studyGuardPlayDelta(now, lastPlayAt);
  lastPlayAt = now;
  if (seconds > 0) port.postMessage({ type: "playTick", seconds });
}

function ensureAlarm() {
  try {
    chrome.alarms.create(TICK_ALARM, { periodInMinutes: TICK_ALARM_MIN });
  } catch (_) {}
}

function onAlarm(alarm) {
  if (!alarm || alarm.name !== TICK_ALARM) return;
  reportOnce();
  playTick();
}

try {
  chrome.idle.setDetectionInterval(IDLE_SECONDS);
  chrome.idle.queryState(IDLE_SECONDS).then((state) => { idleState = state; });
  chrome.idle.onStateChanged.addListener((state) => { idleState = state; });
} catch (_) {}

try {
  chrome.alarms.onAlarm.addListener(onAlarm);
  chrome.runtime.onInstalled.addListener(ensureAlarm);
  chrome.runtime.onStartup.addListener(ensureAlarm);
} catch (_) {}
ensureAlarm();

connect();
setInterval(reportOnce, REPORT_INTERVAL_MS);
setInterval(playTick, PLAY_TICK_MS);

chrome.tabs.onActivated.addListener(() => {
  lastReportKey = "";
  lastSampleAt = 0;
  reportOnce();
});

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status === "complete" && tab.active) {
    lastReportKey = "";
    lastSampleAt = 0;
    reportOnce();
  }
});
