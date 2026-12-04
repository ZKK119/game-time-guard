// 策略引擎：只做决策，不碰 chrome API
// 优先级严格按 PRD 4.4：紧急暂停 > 禁止规则 > 开放时段 > 每日额度 > 暂停 > 临时授权 > 默认
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});
  const SCHEMA = SG.SCHEMA;

  function dayKey(now) {
    return SCHEMA.DAY_KEYS[new Date(now).getDay()];
  }

  function minutesOfDay(now) {
    const d = new Date(now);
    return d.getHours() * 60 + d.getMinutes();
  }

  function windowFor(rules, now) {
    if (SG.RULES && SG.RULES.windowsFor) return SG.RULES.windowsFor(rules, now);
    return (rules.windows || {})[dayKey(now)] || null;
  }

  function inList(domain, list) {
    if (!domain) return false;
    if (SG.RULES && SG.RULES.matchesAny) return SG.RULES.matchesAny(domain, list);
    return (list || []).includes(domain);
  }

  function inWindow(rules, now) {
    const w = windowFor(rules, now);
    if (!w) return false;
    const m = minutesOfDay(now);
    return m >= w.start && m < w.end;
  }

  function atTime(now, minutes) {
    const d = new Date(now);
    d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
    return d.getTime();
  }

  /** 下一次开放时刻；找不到（全周关闭）返回 null */
  function nextOpenAt(rules, now) {
    for (let i = 0; i < 8; i += 1) {
      const probe = now + i * 86400000;
      const w = windowFor(rules, probe);
      if (!w) continue;
      const startTs = atTime(probe, w.start);
      if (startTs > now) return startTs;
    }
    return null;
  }

  /** 有效临时授权：域名匹配（null = 全部）且未过期 */
  function activeGrant(grants, now, domain) {
    for (const g of grants || []) {
      if (!g || !(g.from <= now && now < g.until)) continue;
      if (g.domain && domain && g.domain !== domain) continue;
      if (g.domain && !domain) continue;
      return g;
    }
    return null;
  }

  function totalQuotaMs(rules, state) {
    return Math.max(0, Number(rules.dailyMinutes || 0) * 60000 + Number(state.bonusMs || 0));
  }

  /**
   * @returns {{decision:"ALLOW"|"BLOCK"|"PAUSE"|"REVIEW", reason:string,
   *            remainingMs:number, nextOpenAt:number|null, grant:object|null}}
   */
  function evaluate({ now, rules, state, domain = "", grants = null }) {
    const quota = totalQuotaMs(rules, state);
    const remainingMs = Math.max(0, quota - Number(state.usedMs || 0));
    const grantList = grants || rules.grants || [];
    const grant = activeGrant(grantList, now, domain);
    const open = inWindow(rules, now);
    const next = nextOpenAt(rules, now);

    const base = { remainingMs, nextOpenAt: next, grant };

    // 1. 紧急暂停：最高优先级，任何授权都不能覆盖
    if (state.emergencyPaused) {
      return { ...base, decision: "PAUSE", reason: "emergency" };
    }
    // 2. 家长禁止规则（支持子域名）
    if (inList(domain, rules.blockedDomains)) {
      return { ...base, decision: "BLOCK", reason: "blocked-rule" };
    }
    // 3. 开放时段（带有"允许在时段外使用"的授权可以放行）
    if (!open && !(grant && grant.outsideWindow)) {
      return { ...base, decision: "BLOCK", reason: "outside-window" };
    }
    // 4. 每日额度
    if (remainingMs <= 0) {
      return { ...base, decision: "BLOCK", reason: "quota-exhausted" };
    }
    // 5. 暂停状态
    if (state.paused) {
      return { ...base, decision: "PAUSE", reason: "user-paused" };
    }
    // 5.5 待家长确认的疑似游戏：先限制，等家长判定
    if (inList(domain, rules.reviewDomains)) {
      return { ...base, decision: "REVIEW", reason: "needs-review" };
    }
    // 6. 有效临时授权
    if (grant) {
      return { ...base, decision: "ALLOW", reason: "grant" };
    }
    // 7. 默认：在时段内且有额度
    return { ...base, decision: "ALLOW", reason: "within-window" };
  }

  SG.POLICY = {
    dayKey, minutesOfDay, windowFor, inWindow, atTime,
    nextOpenAt, activeGrant, totalQuotaMs, evaluate,
  };
})();
