// Task 13：家长设置的分组模型与权限判定（纯函数，便于自检）。
//
// 核心规则（用户确认）：桌面端是策略唯一权威。
// - 在线：桌面策略项只读，网页识别/显示类专属设置仍可改；
// - 离线：桌面策略项退化为"仅本浏览器"作用域，允许本地兜底；
// - 未配对：全部本地作用域。
// 任何情况下都不能凭配对码反向修改桌面规则。
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});

  // 桌面权威字段：额度、时段、计时口径、锁定/放行
  const DESKTOP_FIELDS = [
    "dailyMinutes", "weeklyMinutes", "quotaMode", "windows", "exceptions",
    "timerMode", "emergencyLocked", "temporaryAllowUntil",
  ];
  // 网页专属字段：识别与显示，扩展自己说了算
  const WEB_FIELDS = [
    "gameDomains", "allowDomains", "blockedDomains", "titleKeywords", "threshold",
    "hudEnabled", "hudCorner", "hudScale", "hudHint", "hudHintDanger",
    "noticeEnabled", "noticeText", "noticeTitle", "noticeSub", "noticePos",
    "noticeSeconds", "noticeScale",
  ];

  const GROUPS = [
    { id: "overview", label: "概要", desc: "家庭使用概况与同步状态" },
    { id: "identify", label: "网页识别", desc: "哪些网页算游戏" },
    { id: "display", label: "网页显示", desc: "角标与开场提示" },
    { id: "records", label: "记录与诊断", desc: "使用记录与问题排查" },
    { id: "security", label: "安全", desc: "家长口令与恢复码" },
  ];

  function sourceInfo({ state, snapshot }) {
    if (state === "connected") {
      return {
        text: "策略来源：桌面端（唯一权威）；这里的额度与时段由桌面端决定",
        scope: "desktop", readonly: true,
      };
    }
    if (state === "offline") {
      return {
        text: "本浏览器离线模式：桌面端当前离线，以下桌面策略项仅对本浏览器生效",
        scope: "local-scope", readonly: false,
      };
    }
    return {
      text: "未配对桌面端：只能使用本浏览器本地规则（仅本浏览器生效）",
      scope: "local-scope", readonly: false,
    };
  }

  function controlAccess({ state }) {
    const connected = state === "connected";
    return {
      desktopPolicyDisabled: connected,
      localQuotaActionsDisabled: connected,
      localEmergencyDisabled: connected,
      scope: connected ? "desktop" : "local-scope",
    };
  }

  function fieldPermissions({ state, snapshot }) {
    const perms = {};
    const online = state === "connected";
    for (const f of DESKTOP_FIELDS) perms[f] = online ? "readonly" : "local-scope";
    for (const f of WEB_FIELDS) perms[f] = online ? "editable" : "local-scope";
    return perms;
  }

  function localEmergencyAttempt({ state }) {
    if (state === "connected") {
      return {
        allowed: false,
        message: "紧急锁定由桌面端统一管理，请到桌面端「家庭控制台」操作（浏览器端不能改桌面规则）",
      };
    }
    return {
      allowed: true,
      message: "已在本浏览器本地锁定；仅本浏览器生效，桌面端游戏不受影响",
    };
  }

  function syncAgeText(savedAt, now) {
    if (!savedAt) return "从未同步";
    const diff = Math.max(0, Number(now) - Number(savedAt));
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return `刚刚同步（${Math.floor(diff / 1000)} 秒前）`;
    if (mins < 60) return `同步于 ${mins} 分钟前`;
    const hours = Math.floor(mins / 60);
    return `同步于 ${hours} 小时 ${mins % 60} 分钟前`;
  }

  function overviewInfo({ state, snapshot, now, savedAt, queueCount }) {
    const revision = snapshot ? Number(snapshot.revision) : null;
    const count = Number(queueCount) || 0;
    return {
      revision,
      revisionText: revision === null ? "未取得桌面策略" : `桌面策略版本 r${revision}`,
      syncAge: syncAgeText(savedAt, now),
      queueCount: count,
      queueText: count > 0 ? `离线待同步 ${count} 条（重连后自动补交）` : "离线待同步 0 条",
      source: sourceInfo({ state, snapshot }).text,
    };
  }

  function quotaTerms({ mode }) {
    const weekly = mode === "weekly";
    return {
      weekly,
      unit: weekly ? "本周" : "今日",
      quotaLabel: weekly ? "每周额度" : "每日额度",
      resetLabel: weekly ? "下周一时重置" : "明日 0 点重置",
    };
  }

  function diagnose(error) {
    const key = String(error || "");
    if (key === "bad-token") {
      return {
        error: key,
        advice: "配对码不正确或已更换：请到桌面端「家庭控制台 → 设置 → 浏览器桥接」重新复制配对码，粘贴后再试。",
      };
    }
    if (key === "unsupported-version") {
      return {
        error: key,
        advice: "桌面端版本与新扩展不兼容：请把两端升级到同一版本后重新配对。",
      };
    }
    if (key === "unavailable" || key === "") {
      return {
        error: key || "unavailable",
        advice: "连不上桌面端：确认 SoftwareGuard 正在托盘运行、桥接已启用、端口未被防火墙拦截；离线期间本浏览器仍按最后策略兜底。",
      };
    }
    return { error: key, advice: "未知错误，请查看「记录与诊断」页的判定日志后重新配对。" };
  }

  SG.DASHBOARD_MODEL = {
    GROUPS, DESKTOP_FIELDS, WEB_FIELDS,
    sourceInfo, fieldPermissions, controlAccess, localEmergencyAttempt,
    overviewInfo, quotaTerms, diagnose, syncAgeText,
  };
})();
