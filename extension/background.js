importScripts("probe.js", "policy.js");

const HOST = "com.studyguard.host";
const RECONNECT_MIN = 1000;
const RECONNECT_MAX = 30000;
const REPORT_INTERVAL_MS = 2000;

let port = null;
let backoff = RECONNECT_MIN;
let failures = 0;
let reporting = false;
let lastReportKey = "";
let lastSampleAt = 0;
const tabUrls = new Map();
const pendingUnlocks = new Map();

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
  if (msg.type === "hello" || msg.type === "status") {
    chrome.storage.local.set({ lastState: msg.state || "", mode: msg.mode || "" });
  }
  if (msg.type === "block" && typeof msg.tabId === "number") {
    showBlocked(msg);
  }
  if (msg.type === "unlocked" || msg.type === "unlock-failed") {
    resolveUnlock(msg);
  }
  if (msg.type === "pass") {
    chrome.storage.local.set({ lastPass: msg.minutes });
  }
}

function showBlocked(msg) {
  const url = tabUrls.get(msg.tabId) || "";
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

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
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

connect();
setInterval(reportOnce, REPORT_INTERVAL_MS);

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
