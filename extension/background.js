// 后台：每 30 秒判定一次当前标签，决定「放行并计时」还是「拦截」
try { chrome.storage.local.set({ swStartedAt: Date.now() }); } catch (_) {}
importScripts(
  "lib/schema.js", "lib/rules.js", "lib/policy-engine.js",
  "lib/game-timer.js", "lib/auth.js", "lib/judge.js",
  "lib/store.js", "lib/probe.js", "lib/records.js",
);

const TICK_ALARM = "sg-tick";
const PROBE_TTL_MS = 300000;   // 同一页面 5 分钟内不重复采样（省 CPU）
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

function probeKey(tab) {
  // 标题也是键的一部分：单页应用换路由时标题通常会变，从而重新采样
  return `${tab.id}|${tab.url}|${String(tab.title || "").slice(0, 80)}`;
}

async function probe(tab) {
  const now = Date.now();
  const key = probeKey(tab);
  const cached = probeCache.get(key);
  if (cached && now - cached.at < PROBE_TTL_MS) return cached.features;
  if (probeCache.size > 40) probeCache.clear();      // 防无限增长
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      world: "MAIN",
      func: self.studyGuardProbe,
    });
    const features = res ? res.result : null;
    probeCache.set(key, { at: now, features });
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

/** 在游戏页角落常驻显示「已玩 / 剩余」（每跳刷新，不弹窗、不挡操作） */
function renderHud(payload) {
  try {
    const ID = "sg-hud";
    const host = document.fullscreenElement || document.documentElement;
    let el = document.getElementById(ID);
    if (!el) {
      el = document.createElement("div");
      el.id = ID;
      el.style.cssText = "position:fixed;z-index:2147483647;display:flex;align-items:center;gap:8px;"
        + "padding:7px 11px;border-radius:10px;background:rgba(17,24,39,.84);color:#fff;"
        + "font:600 13px/1.45 system-ui,'Microsoft YaHei',sans-serif;pointer-events:none;"
        + "box-shadow:0 4px 14px rgba(0,0,0,.28);white-space:nowrap;transition:opacity .3s";
      el.innerHTML = '<span data-k="a"></span><span data-k="b"></span>'
        + '<span style="width:52px;height:4px;background:rgba(255,255,255,.25);border-radius:2px;overflow:hidden">'
        + '<i data-k="bar" style="display:block;height:100%;width:0;background:#4ade80"></i></span>';
    }
    // 全屏播放/全屏游戏时，fixed 元素必须挂到全屏元素里才看得见
    if (el.parentNode !== host) host.appendChild(el);

    const left = Math.max(0, Number(payload.leftMin) || 0);
    const color = left <= 5 ? "#f87171" : left <= 15 ? "#fbbf24" : "#4ade80";
    el.style.top = "14px";
    el.style.left = payload.position === "left" ? "14px" : "auto";
    el.style.right = payload.position === "left" ? "auto" : "14px";

    const a = el.querySelector('[data-k="a"]');
    const b = el.querySelector('[data-k="b"]');
    const bar = el.querySelector('[data-k="bar"]');
    if (a) a.textContent = "已玩 " + (Number(payload.usedMin) || 0) + " 分";
    if (b) { b.textContent = "剩 " + left + " 分"; b.style.color = color; }
    if (bar) {
      const quota = Number(payload.quotaMin) || 0;
      const pct = quota > 0 ? Math.max(0, Math.min(100, (left / quota) * 100)) : 0;
      bar.style.width = pct + "%";
      bar.style.background = color;
    }
    el.dataset.at = String(Date.now());
    el.style.opacity = "1";

    // 进出全屏时立刻跟随，不用等下一跳
    if (!window.__sgHudFs) {
      window.__sgHudFs = true;
      document.addEventListener("fullscreenchange", () => {
        const node = document.getElementById("sg-hud");
        if (!node) return;
        const h = document.fullscreenElement || document.documentElement;
        if (node.parentNode !== h) h.appendChild(node);
      });
    }

    // 超过 2 分钟没刷新 → 变淡（说明已离开或后台停了），不误导
    if (!window.__sgHudTimer) {
      window.__sgHudTimer = setInterval(() => {
        const node = document.getElementById("sg-hud");
        if (!node) return;
        const stale = Date.now() - Number(node.dataset.at || 0) > 120000;
        node.style.opacity = stale ? "0.45" : "1";
      }, 15000);
    }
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

  const tab = await activeTab();
  if (!tab) {
    st.lastTickAt = now;
    if (rolled) {
      await flushSessions(st, now);
      await SG.STORE.saveState(st);
    }
    return;
  }

  // 先用 URL/标题判：命中名单或关键词就不用往页面里注入脚本（省 CPU）
  let verdict = SG.JUDGE.prejudge({ url: tab.url, title: tab.title, rules });
  if (!verdict) {
    const features = await probe(tab);
    verdict = SG.JUDGE.judge({ url: tab.url, title: tab.title, features, rules });
  }

  if (!verdict.game) {
    const closed = SG.TIMER.closeSession(st, now, "leave");
    st.lastTickAt = now;
    // 只在这几种情况下写盘：刚关掉一个会话 / 跨天 / 状态本身过期
    // 普通浏览（文档、新闻）时既不注入脚本也不写存储
    if (closed || rolled) {
      await flushSessions(st, now);
      await SG.STORE.saveState(st);
    }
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
    if (st.current) st.current.title = String(tab.title || "").slice(0, 160);
    await flushSessions(st, now);
    await SG.STORE.saveState(st);

    const leftMs = SG.TIMER.remainingMs(st, rules);
    if (leftMs <= 0) {
      // 刚好吃满额度 → 立刻拦截
      await redirect(tab, verdict, { ...decision, decision: "BLOCK", reason: "quota-exhausted" },
                     st, rules);
      setBadge(0);
      return;
    }

    if (rules.hudEnabled !== false) {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: renderHud,
          args: [{
            usedMin: Math.floor(Number(st.usedMs || 0) / 60000),
            leftMin: Math.ceil(leftMs / 60000),
            quotaMin: Math.ceil(SG.POLICY.totalQuotaMs(rules, st) / 60000),
            position: rules.hudPosition === "left" ? "left" : "right",
          }],
        });
      } catch (_) {}
    }
    setBadge(leftMs);
    return;
  }

  // BLOCK / PAUSE：不计时，直接跳拦截页
  st.lastTickAt = now;
  await flushSessions(st, now);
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
// 事件触发的 tick 做节流：连续切标签/连续导航不重复跑（probe 本身还有 5 分钟缓存）
const EVENT_MIN_GAP_MS = 2000;
let lastEventTickAt = 0;
function eventTick() {
  const now = Date.now();
  if (now - lastEventTickAt < EVENT_MIN_GAP_MS) return;
  lastEventTickAt = now;
  tick();
}

chrome.tabs.onActivated.addListener(() => eventTick());
chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.status === "complete") eventTick();
});
chrome.tabs.onRemoved.addListener((tabId) => {
  for (const key of Array.from(probeCache.keys())) {
    if (key.startsWith(tabId + "|")) probeCache.delete(key);
  }
});

boot();
