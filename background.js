// 后台：每 30 秒判定一次当前标签，决定「放行并计时」还是「拦截」
try { chrome.storage.local.set({ swStartedAt: Date.now() }); } catch (_) {}
importScripts(
  "lib/schema.js", "lib/rules.js", "lib/policy-engine.js",
  "lib/game-timer.js", "lib/auth.js", "lib/judge.js",
  "lib/store.js", "lib/probe.js",
);

const TICK_ALARM = "sg-tick";
const PROBE_TTL_MS = 6000;
const BLOCK_PAGE = "pages/block.html";
const probeCache = new Map();      // tabId -> { url, at, features }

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

async function probe(tab) {
  const now = Date.now();
  const cached = probeCache.get(tab.id);
  if (cached && cached.url === tab.url && now - cached.at < PROBE_TTL_MS) {
    return cached.features;
  }
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: self.studyGuardProbe,
    });
    const features = res ? res.result : null;
    probeCache.set(tab.id, { url: tab.url, at: now, features });
    return features;
  } catch (_) {
    return null;
  }
}

function setBadge(remainingMs) {
  try {
    const minutes = Math.max(0, Math.ceil(remainingMs / 60000));
    chrome.action.setBadgeText({ text: String(minutes) });
    chrome.action.setBadgeBackgroundColor({ color: minutes > 0 ? "#2d7ef7" : "#c0392b" });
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

async function tickOnce() {
  const now = Date.now();
  try { chrome.storage.local.set({ swTickAt: now }); } catch (_) {}
  const rules = await SG.STORE.getRules();
  let st = (await SG.STORE.getState()) || SG.SCHEMA.createState(now);
  st = SG.TIMER.recover(st, now).state;

  const tab = await activeTab();
  if (!tab) {
    st.lastTickAt = now;
    await SG.STORE.saveState(st);
    return;
  }

  const features = await probe(tab);
  const verdict = SG.JUDGE.judge({ url: tab.url, title: tab.title, features, rules });

  if (!verdict.game) {
    SG.TIMER.closeSession(st, now, "leave");
    st.lastTickAt = now;
    await SG.STORE.saveState(st);
    setBadge(SG.POLICY.totalQuotaMs(rules, st) - (st.usedMs || 0));
    return;
  }

  const decision = SG.POLICY.evaluate({ now, rules, state: st, domain: verdict.host });

  if (decision.decision === "ALLOW") {
    const win = SG.POLICY.windowFor(rules, now);
    const windowEndAt = win ? SG.POLICY.atTime(now, win.end) : null;
    const focused = (await windowFocused()) && (await idleActive());
    const res = SG.TIMER.accrue(
      st, now,
      { domain: verdict.host, anyGame: true, focused, idle: true },
      { remainingMs: decision.remainingMs, windowEndAt },
    );
    st = res.state;
    await SG.STORE.saveState(st);

    // 刚好吃满额度 → 立刻拦截
    if (SG.TIMER.remainingMs(st, rules) <= 0) {
      await redirect(tab, verdict, { ...decision, decision: "BLOCK", reason: "quota-exhausted" },
                     st, rules);
    }
    setBadge(SG.TIMER.remainingMs(st, rules));
    return;
  }

  // BLOCK / PAUSE：不计时，直接跳拦截页
  st.lastTickAt = now;
  await SG.STORE.saveState(st);
  await redirect(tab, verdict, decision, st, rules);
  setBadge(0);
}

async function boot() {
  await SG.STORE.ensureDefaults();
  ensureAlarm();
  tick();
}

chrome.runtime.onInstalled.addListener(boot);
chrome.runtime.onStartup.addListener(boot);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === TICK_ALARM) tick();
});
chrome.tabs.onActivated.addListener(() => tick());
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.status === "complete") tick();
});

boot();
