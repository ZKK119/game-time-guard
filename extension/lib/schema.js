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
      noticeTitle: "健康游戏保护已启动",
      noticeText: "检测到未成年在该网络游玩游戏，已启动健康游戏保护功能",
      noticeSub: "本次已玩 {used} · 今日剩余 {left}",
      hudHint: "健康游戏保护 · 家长设置",
      hudHintDanger: "即将用完，请保存进度",
      blockGuardTitle: "健康游戏保护已启动",
      blockGuardText: "本机已启用家长设置的游戏时间保护",
      blockLead: "本设备由家长设置，规则可在扩展后台调整。",
      blockNote: "本页面由浏览器扩展在本机拦截产生，不是网站或游戏平台的处罚。",
      legalEnabled: false,
      legalSummary: "参考依据（展开查看）",
      legalText: "《关于进一步严格管理 切实防止未成年人沉迷网络游戏的通知》(国家新闻出版署，2021-09-01 施行)：未成年人仅可在周五、周六、周日及法定节假日每日 20:00–21:00 使用网络游戏服务，每日不超过 1 小时。\n《中华人民共和国未成年人保护法》第七十五条：网络游戏服务提供者应当要求未成年人以真实身份信息注册并登录，并作出适龄提示。\n《未成年人网络保护条例》(2024-01-01 施行)：平台应提供未成年人模式或专区，落实网络沉迷防治。\n\n说明：上述规定约束的是网络游戏服务提供者。本扩展是家长在本机自行安装的管控工具，与游戏平台及监管部门无关联，也不进行实名核验。",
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
