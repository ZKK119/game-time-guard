// 存储模型与默认规则（纯数据，无 chrome API，可在 node 里测试）
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});

  const STORAGE = {
    auth: "sg.auth",         // { salt, hash, iterations, recoveryHash, createdAt }
    rules: "sg.rules",       // { windows, dailyMinutes, allowedDomains, blockedDomains, reviewDomains }
    state: "sg.state",       // 当日计时状态（见 createState）
    records: "sg.records",   // { "2026-11-30": { sessions: [], summary: {} } }
    notice: "sg.notice",     // { seenFull: false }
    admin: "sg.admin",       // { failCount, lockedUntil }
    log: "sg.log",           // [ { at, action, detail } ]
  };

  // Date.getDay(): 0=周日
  const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

  function hm(text) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || "").trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h < 0 || h > 23 || min < 0 || min > 59) return null;
    return h * 60 + min;
  }

  function defaultWindows() {
    return {
      mon: null, tue: null, wed: null, thu: null,
      fri: { start: hm("18:00"), end: hm("21:00") },
      sat: { start: hm("09:00"), end: hm("21:00") },
      sun: { start: hm("09:00"), end: hm("20:00") },
    };
  }

  const DEFAULT_GAME_DOMAINS = [
    "4399.com", "7k7k.com", "poki.com", "crazygames.com", "miniclip.com",
    "y8.com", "kongregate.com", "armorgames.com", "itch.io", "friv.com",
    "coolmathgames.com", "krunker.io", "slither.io", "agar.io", "diep.io",
  ];

  const DEFAULT_KEYWORDS = ["4399小游戏", "7k7k小游戏", "小游戏 - ", "在线小游戏"];

  const DEFAULT_WEIGHTS = {
    canvas_ratio: 10,
    fps: 10,
    engine: 30,
    webgl: 20,
    pointer_lock: 20,
    no_scroll: 10,
  };

  function defaultRules() {
    return {
      windows: defaultWindows(),
      overrides: {},
      dailyMinutes: 60,
      threshold: 40,
      weights: { ...DEFAULT_WEIGHTS },
      gameDomains: [...DEFAULT_GAME_DOMAINS],
      blockedDomains: [],
      titleKeywords: [...DEFAULT_KEYWORDS],
      allowDomains: [],
      reviewDomains: [],
      grants: [],
      alertEnabled: true,        // 玩满 N 分钟在页面上提醒一次
      alertMinutes: 10,
    };
  }

  function createState(now) {
    return {
      date: dateKey(now),
      usedMs: 0,
      bonusMs: 0,
      paused: false,
      pausedAt: null,
      emergencyPaused: false,
      lastTickAt: now,
      current: null,
      sessions: [],
      anomalies: [],
      remindBucket: 0,          // 今天已经提醒到第几个 N 分钟（防重复提醒）
    };
  }

  function dateKey(now) {
    const d = new Date(now);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  SG.SCHEMA = {
    version: 1,
    STORAGE,
    DAY_KEYS,
    hm,
    defaultWindows,
    defaultRules,
    DEFAULT_GAME_DOMAINS,
    DEFAULT_KEYWORDS,
    DEFAULT_WEIGHTS,
    createState,
    dateKey,
  };
})();
