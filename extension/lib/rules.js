// 规则层：校验、归一化、预设、节假日覆盖。纯函数，可在 node 测试。
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});
  const SCHEMA = SG.SCHEMA;

  const MIN_DAILY = 0;
  const MAX_DAILY = 720;            // 12 小时，防手滑写成 6000

  function clampFloat(value, lo, hi, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, Math.round(n * 100) / 100));
  }

  function clampInt(value, lo, hi, fallback) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
  }

  /** 接受 {start:"18:00",end:"21:00"} / {start:1080,end:1260} / null */
  function normalizeWindow(raw) {
    if (raw === null || raw === undefined || raw === false) return null;
    if (raw.closed === true) return null;
    let start = raw.start;
    let end = raw.end;
    if (typeof start === "string") start = SCHEMA.hm(start);
    if (typeof end === "string") end = SCHEMA.hm(end);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    start = Math.min(1439, Math.max(0, Math.round(start)));
    end = Math.min(1440, Math.max(0, Math.round(end)));
    if (end <= start) return null;
    return { start, end };
  }

  function normalizeDomain(text) {
    let d = String(text || "").trim().toLowerCase();
    if (!d) return "";
    d = d.replace(/^[a-z]+:\/\//, "");     // 去掉协议
    d = d.split("/")[0];                    // 去掉路径
    d = d.split(":")[0];                    // 去掉端口
    d = d.replace(/^\.+|\.+$/g, "");
    if (!/^[a-z0-9.-]+$/.test(d)) return "";
    return d;
  }

  function normalizeDomains(list) {
    const out = [];
    for (const item of list || []) {
      const d = normalizeDomain(item);
      if (d && !out.includes(d)) out.push(d);
    }
    return out;
  }

  function normalizeDate(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || "").trim());
    if (!m) return null;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const probe = new Date(y, mo - 1, d);
    if (probe.getFullYear() !== y || probe.getMonth() !== mo - 1 || probe.getDate() !== d) {
      return null;
    }
    return m[0];
  }

  /**
   * 校验并归一化整套规则。
   * 永远返回可用的规则对象；非法项被丢弃并计入 errors，而不是让整套失效。
   */
  function validateRules(input) {
    const errors = [];
    const src = input && typeof input === "object" ? input : {};
    const base = SCHEMA.defaultRules();

    const windows = {};
    for (const day of SCHEMA.DAY_KEYS) {
      const raw = src.windows ? src.windows[day] : base.windows[day];
      if (raw === undefined) { windows[day] = base.windows[day]; continue; }
      const normalized = normalizeWindow(raw);
      if (normalized === null && raw !== null && raw.closed !== true) {
        errors.push(`windows.${day} 时间段无效，已按"关闭"处理`);
      }
      windows[day] = normalized;
    }

    let dailyMinutes = src.dailyMinutes === undefined
      ? base.dailyMinutes
      : clampInt(src.dailyMinutes, MIN_DAILY, MAX_DAILY, base.dailyMinutes);
    if (src.dailyMinutes !== undefined && dailyMinutes !== Number(src.dailyMinutes)) {
      errors.push(`dailyMinutes 超出 ${MIN_DAILY}–${MAX_DAILY}，已修正为 ${dailyMinutes}`);
    }

    const overrides = {};
    if (src.overrides && typeof src.overrides === "object") {
      for (const [key, value] of Object.entries(src.overrides)) {
        const date = normalizeDate(key);
        if (!date) { errors.push(`overrides 日期无效: ${key}`); continue; }
        if (value === null || value === "closed" || value === false) {
          overrides[date] = null;                       // 当天全天关闭
        } else {
          const w = normalizeWindow(value);
          if (!w) { errors.push(`overrides.${key} 时间段无效`); continue; }
          overrides[date] = w;
        }
      }
    }

    const thresholdRaw = src.threshold === undefined ? base.threshold : src.threshold;
    const threshold = clampInt(thresholdRaw, 0, 200, base.threshold);
    if (src.threshold !== undefined && threshold !== Number(src.threshold)) {
      errors.push("threshold 超出 0–200，已修正");
    }
    const weights = { ...base.weights };
    if (src.weights && typeof src.weights === "object") {
      for (const key of Object.keys(base.weights)) {
        if (src.weights[key] !== undefined) {
          weights[key] = clampInt(src.weights[key], 0, 100, base.weights[key]);
        }
      }
    }
    const noticeSeconds = src.noticeSeconds === undefined
      ? base.noticeSeconds
      : clampInt(src.noticeSeconds, 3, 30, base.noticeSeconds);
    if (src.noticeSeconds !== undefined && noticeSeconds !== Number(src.noticeSeconds)) {
      errors.push("noticeSeconds 超出 3–30，已修正");
    }
    // 传 undefined 用默认值；明确传了就尊重它——包括留空（留空 = 界面上不显示这一行）
    const text = (value, fallback, max) => {
      if (value === undefined) return fallback;
      return String(value).replace(/\r\n/g, "\n").slice(0, max);
    };
    const noticeTitle = text(src.noticeTitle, base.noticeTitle, 40);
    const noticeText = text(src.noticeText, base.noticeText, 200);
    const noticeSub = text(src.noticeSub, base.noticeSub, 120);
    const hudHint = text(src.hudHint, base.hudHint, 40);
    const hudHintDanger = text(src.hudHintDanger, base.hudHintDanger, 40);
    const blockGuardTitle = text(src.blockGuardTitle, base.blockGuardTitle, 40);
    const blockGuardText = text(src.blockGuardText, base.blockGuardText, 120);
    const blockLead = text(src.blockLead, base.blockLead, 120);
    const blockNote = text(src.blockNote, base.blockNote, 200);
    const legalText = src.legalText === undefined
      ? base.legalText
      : String(src.legalText).replace(/\r\n/g, "\n").slice(0, 2000);
    const legalSummary = text(src.legalSummary, base.legalSummary, 40);
    const legalEnabled = src.legalEnabled === undefined ? base.legalEnabled : src.legalEnabled === true;

    const CORNERS = ["tl", "tr", "bl", "br"];
    let hudCornerRaw = src.hudCorner;
    if (hudCornerRaw === undefined && src.hudPosition !== undefined) {
      hudCornerRaw = src.hudPosition === "left" ? "tl" : "tr";   // 兼容旧字段
    }
    if (hudCornerRaw === undefined) hudCornerRaw = base.hudCorner;
    const hudCorner = CORNERS.includes(hudCornerRaw) ? hudCornerRaw : base.hudCorner;
    if (src.hudCorner !== undefined && hudCorner !== src.hudCorner) {
      errors.push("hudCorner 只能是 tl/tr/bl/br，已改为 " + base.hudCorner);
    }
    const hudScale = clampFloat(src.hudScale, 0.7, 2, base.hudScale);
    const noticeScale = clampFloat(src.noticeScale, 0.7, 2, base.noticeScale);
    const NOTICE_POS = ["top", "center", "bottom"];
    const noticePos = NOTICE_POS.includes(src.noticePos) ? src.noticePos : base.noticePos;
    if (src.noticePos !== undefined && noticePos !== src.noticePos) {
      errors.push("noticePos 只能是 top/center/bottom，已改为 " + base.noticePos);
    }
    const keywords = (src.titleKeywords === undefined
      ? base.titleKeywords
      : src.titleKeywords).map((k) => String(k || "").trim()).filter(Boolean).slice(0, 100);

    return {
      ok: errors.length === 0,
      errors,
      rules: {
        windows,
        overrides,
        dailyMinutes,
        threshold,
        weights,
        titleKeywords: keywords,
        gameDomains: normalizeDomains(src.gameDomains === undefined
          ? base.gameDomains : src.gameDomains),
        blockedDomains: normalizeDomains(src.blockedDomains),
        allowDomains: normalizeDomains(src.allowDomains),
        reviewDomains: normalizeDomains(src.reviewDomains),
        grants: Array.isArray(src.grants) ? src.grants : [],
        hudEnabled: src.hudEnabled === undefined ? base.hudEnabled : src.hudEnabled !== false,
        hudCorner,
        hudScale,
        noticePos,
        noticeScale,
        noticeEnabled: src.noticeEnabled === undefined ? base.noticeEnabled : src.noticeEnabled !== false,
        noticeSeconds,
        noticeTitle,
        noticeText,
        noticeSub,
        hudHint,
        hudHintDanger,
        blockGuardTitle,
        blockGuardText,
        blockLead,
        blockNote,
        legalEnabled,
        legalSummary,
        legalText,
        version: SCHEMA.version,
      },
    };
  }

  /** 某一天实际生效的时间段：节日覆盖 > 周规则 */
  function windowsFor(rules, now) {
    const key = SCHEMA.dateKey(now);
    const overrides = rules.overrides || {};
    if (Object.prototype.hasOwnProperty.call(overrides, key)) {
      return overrides[key];            // null = 全天关闭
    }
    return (rules.windows || {})[SCHEMA.DAY_KEYS[new Date(now).getDay()]] || null;
  }

  /** 域名匹配：等于或在其子域之下 */
  function domainMatches(host, pattern) {
    const h = String(host || "").toLowerCase().replace(/^\.+|\.+$/g, "");
    const p = String(pattern || "").toLowerCase().replace(/^\.+|\.+$/g, "");
    if (!h || !p) return false;
    return h === p || h.endsWith("." + p);
  }

  function matchesAny(host, patterns) {
    return (patterns || []).some((p) => domainMatches(host, p));
  }

  /** 预设方案：家长一键切换 */
  const PRESETS = {
    standard: () => ({ windows: {
      mon: null, tue: null, wed: null, thu: null,
      fri: { start: "18:00", end: "21:00" },
      sat: { start: "09:00", end: "21:00" },
      sun: { start: "09:00", end: "20:00" },
    }, dailyMinutes: 60 }),

    relaxed: () => ({ windows: {
      mon: null, tue: null, wed: null, thu: null,
      fri: { start: "17:00", end: "21:30" },
      sat: { start: "08:00", end: "21:30" },
      sun: { start: "08:00", end: "21:00" },
    }, dailyMinutes: 90 }),

    strict: () => ({ windows: {
      mon: null, tue: null, wed: null, thu: null,
      fri: { start: "19:00", end: "20:30" },
      sat: { start: "10:00", end: "20:00" },
      sun: { start: "10:00", end: "19:00" },
    }, dailyMinutes: 45 }),

    homeworkFirst: () => ({ windows: {
      mon: null, tue: null, wed: null, thu: null,
      fri: { start: "20:00", end: "21:00" },
      sat: { start: "14:00", end: "20:00" },
      sun: { start: "14:00", end: "19:00" },
    }, dailyMinutes: 45 }),
  };

  function applyPreset(name) {
    const factory = PRESETS[name];
    if (!factory) return null;
    const out = validateRules({ ...SCHEMA.defaultRules(), ...factory() });
    return out.rules;
  }

  SG.RULES = {
    MIN_DAILY, MAX_DAILY, PRESETS,
    normalizeWindow, normalizeDomain, normalizeDomains, normalizeDate,
    validateRules, windowsFor, domainMatches, matchesAny, applyPreset,
  };
})();
