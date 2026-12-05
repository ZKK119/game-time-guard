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
    "quenq.com", "emulatorgames.net", "retrogames.cc",
  ];

  const DEFAULT_KEYWORDS = ["4399小游戏", "7k7k小游戏", "小游戏 - ", "在线小游戏"];

  const DEFAULT_WEIGHTS = {
    canvas_ratio: 10,
    fps: 10,
    engine: 30,
    webgl: 20,
    pointer_lock: 20,
    no_scroll: 10,
    stream_rtc: 50,          // 入站视频流 + 无上行视频（云游戏铁证）
    stream_video: 40,        // 全屏视频 + 键盘/手柄/指针锁
    keyboard_lock: 25,       // 调用了 keyboard.lock
    webgpu: 20,              // 用 WebGPU 渲染（不是 WebGL）
    flash: 20,               // 页面里嵌了 .swf（Flash 时代的老游戏）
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
      hudEnabled: true,          // 玩游戏时在页面角落常驻显示「已玩 / 剩余」
      hudCorner: "tr",           // tl | tr | bl | br
      hudScale: 1,               // 0.7 ~ 2.0
      noticePos: "center",       // top | center | bottom
      noticeScale: 1,            // 0.7 ~ 2.0
      noticeEnabled: true,       // 开始玩 / 时间用完时的大提示
      noticeSeconds: 8,
      noticeText: "检测到未成年在该网络游玩游戏，已启动健康游戏保护功能",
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
