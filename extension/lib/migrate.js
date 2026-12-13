// Task 14：扩展侧旧数据迁移（1.8.4 → 统一策略）。
//
// 原则：
// - 用户已有的网页识别/显示规则、当天已用时长、历史记录**一律保留**，不重置；
// - 旧版含糊的 `paused` 不再承担锁定职责，改为临时放行说明（真正的锁定只在桌面端）；
// - 配对信息保留，但明确标记为只读来源——配对只授予「读策略 + 上报用量」；
// - 认证/口令类字段不进入迁移结果；
// - 迁移幂等，重复运行不会二次改坏数据。
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});

  const TARGET_SCHEMA = 2;
  const FORBIDDEN = ["sg.auth", "sg.admin", "sg.password", "token", "auth"];

  function isObject(v) {
    return Boolean(v) && typeof v === "object" && !Array.isArray(v);
  }

  function defaultRules() {
    return {
      dailyMinutes: 60, weeklyMinutes: 300, quotaMode: "daily", threshold: 40,
      gameDomains: [], titleKeywords: [], allowDomains: [], blockedDomains: [],
      hudEnabled: true, hudCorner: "tr", hudScale: 1,
    };
  }

  function defaultState(now) {
    const d = new Date(now || Date.now());
    const p = (n) => String(n).padStart(2, "0");
    return {
      date: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`,
      usedMs: 0, bonusMs: 0, paused: false, pausedAt: null,
      emergencyPaused: false, current: null, sessions: [], anomalies: [],
      lastTickAt: 0,
    };
  }

  function migrateStorage(raw, now) {
    const src = isObject(raw) ? raw : {};
    const out = {};

    // ---- 规则：原样保留，只补默认值 ----
    const baseRules = defaultRules();
    const srcRules = isObject(src["sg.rules"]) ? src["sg.rules"] : {};
    const rules = { ...baseRules };
    for (const [k, v] of Object.entries(srcRules)) {
      if (v === undefined) continue;
      rules[k] = v;
    }
    out["sg.rules"] = rules;

    // ---- 状态：保留用量，旧 paused 降级为说明 ----
    const baseState = defaultState(now);
    const srcState = isObject(src["sg.state"]) ? src["sg.state"] : {};
    const state = { ...baseState };
    for (const [k, v] of Object.entries(srcState)) {
      if (v === undefined) continue;
      state[k] = v;
    }
    const legacyPaused = Boolean(srcState.paused);
    const legacyEmergency = Boolean(srcState.emergencyPaused);
    state.paused = false;
    state.pausedAt = null;
    // 旧版「紧急暂停」只作用于本浏览器；统一后真正的锁定在桌面端。
    // 保守起见不清除它（用户可能正依赖它拦住网页），但要标明作用域。
    state.emergencyPaused = legacyEmergency;
    state.emergencyScope = legacyEmergency ? "browser-only" : null;
    state.pausedMigrationNote = legacyPaused
      ? "旧版「暂停」已结束：临时放行请到桌面端设置，锁定状态由桌面端统一管理"
      : "已结束";
    if (!Array.isArray(state.sessions)) state.sessions = [];
    if (!Array.isArray(state.anomalies)) state.anomalies = [];
    out["sg.state"] = state;

    // ---- 历史记录原样保留 ----
    if (isObject(src["sg.records"])) out["sg.records"] = src["sg.records"];

    // ---- 配对信息：保留，但标记只读权威 ----
    if (isObject(src["sg.bridge"])) {
      out["sg.bridge"] = { ...src["sg.bridge"], authority: "read-only" };
    }

    // ---- 新状态键：原样带过去（缓存/队列等），保证幂等 ----
    for (const key of ["sg.policyCache", "sg.outbox", "sg.workSessions", "sg.notice",
                       "sg.judgeLog", "sg.policyConflicts", "sg.desktopLastOkAt"]) {
      if (src[key] !== undefined) out[key] = src[key];
    }

    out["sg.schemaVersion"] = TARGET_SCHEMA;

    // ---- 保险：绝不带出认证类字段 ----
    for (const key of Object.keys(out)) {
      if (FORBIDDEN.includes(key)) delete out[key];
    }
    return out;
  }

  function authorityInfo(bridge) {
    if (isObject(bridge) && bridge.url) {
      return { authority: "desktop", text: "桌面端是策略唯一权威；本浏览器只读策略并上报用量" };
    }
    return { authority: "local", text: "尚未配对桌面端，只用本浏览器本地规则" };
  }

  SG.MIGRATE = { TARGET_SCHEMA, migrateStorage, authorityInfo };
})();
