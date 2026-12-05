// 游戏计时：按时间戳累加（不是按 tick 计数），暂停不计时，跨重启可恢复
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});
  const SCHEMA = SG.SCHEMA;

  const MAX_GAP_MS = 120000;   // 超过 2 分钟的间隔视为休眠/异常，不补记

  function id(now) {
    return `s_${now}_${Math.floor(Math.random() * 1e6)}`;
  }

  function startSession(state, now, domain) {
    if (state.current && state.current.domain === domain) return state.current;
    closeSession(state, now, "switch");
    state.current = {
      id: id(now),
      domain: domain || "",
      startAt: now,
      endAt: null,
      usedMs: 0,
      pauses: [],
      status: "open",
    };
    return state.current;
  }

  function closeSession(state, now, status = "normal") {
    if (!state.current) return null;
    const s = state.current;
    s.endAt = now;
    s.status = status;
    state.sessions.push(s);
    state.current = null;
    return s;
  }

  function pause(state, now) {
    if (state.paused) return state;
    state.paused = true;
    state.pausedAt = now;
    if (state.current) state.current.pauses.push({ at: now, resumeAt: null });
    state.lastTickAt = now;
    return state;
  }

  function resume(state, now) {
    if (!state.paused) return state;
    state.paused = false;
    state.pausedAt = null;
    if (state.current) {
      const last = state.current.pauses[state.current.pauses.length - 1];
      if (last && last.resumeAt === null) last.resumeAt = now;
    }
    state.lastTickAt = now;
    return state;
  }

  /**
   * 结算一次。
   * ctx: { domain 当前前台游戏域名, anyGame 是否有游戏标签, focused 窗口是否在前台 }
   * 只有"有游戏 + 窗口在前台 + 未暂停"才累加；用时间戳差值，所以多标签重叠不会重复计。
   */
  function accrue(state, now, ctx, limits = {}) {
    let anomaly = null;
    const active = ctx.anyGame && ctx.focused && !state.paused && !state.emergencyPaused;
    if (!active) {
      state.lastTickAt = now;
      return { state, delta: 0, anomaly };
    }
    const last = Number(state.lastTickAt || now);
    let delta = now - last;
    if (delta < 0) delta = 0;

    // 还没有会话 = 刚开始玩：只开会话，不结算之前的时间
    // （否则在文档页停留 30 秒后打开游戏，会把那 30 秒算成游戏时间）
    if (!state.current) {
      if (ctx.domain) startSession(state, now, ctx.domain);
      state.lastTickAt = now;
      return { state, delta: 0, anomaly };
    }

    if (delta > MAX_GAP_MS) {
      anomaly = "gap";
      delta = 0;
      state.anomalies.push({ at: now, kind: "gap", gapMs: now - last });
    }
    // 封顶 1：时段结束后不再计时（避免关闭后多记几分钟）
    if (typeof limits.windowEndAt === "number") {
      if (last >= limits.windowEndAt) delta = 0;
      else delta = Math.min(delta, limits.windowEndAt - last);
    }
    // 封顶 2：不允许超出剩余额度（记录要精确到毫秒）
    if (typeof limits.remainingMs === "number") {
      delta = Math.min(delta, Math.max(0, limits.remainingMs));
    }
    // 这一段先记给「当前（旧的）会话」，再切换站点
    if (delta > 0) {
      state.usedMs = Number(state.usedMs || 0) + delta;
      state.current.usedMs += delta;
    }
    if (ctx.domain) startSession(state, now, ctx.domain);
    state.lastTickAt = now;
    return { state, delta, anomaly };
  }

  /** 浏览器重启/Service Worker 唤醒：不补记关闭期间的时间，异常要留痕 */
  function recover(state, now) {
    let anomaly = null;
    if (state.date !== SCHEMA.dateKey(now)) {
      const s = closeSession(state, state.lastTickAt || now, "day-rollover");
      anomaly = "day-rollover";
      state.anomalies.push({ at: now, kind: "day-rollover", closedSession: s ? s.id : null });
      const fresh = SCHEMA.createState(now);
      fresh.sessions = state.sessions;      // 交给记录模块归档后再清空
      fresh.anomalies = state.anomalies;
      fresh.emergencyPaused = state.emergencyPaused;
      state = fresh;
    } else if (state.current && now - Number(state.lastTickAt || now) > MAX_GAP_MS) {
      closeSession(state, state.lastTickAt || now, "stale");
      anomaly = "stale";
      state.anomalies.push({ at: now, kind: "stale", lastTickAt: state.lastTickAt });
      // 只有「确认是断档」才重置；正常情况必须保留差值，否则 accrue 永远算出 0
      state.lastTickAt = now;
    }
    return { state, anomaly };
  }

  function remainingMs(state, rules) {
    const quota = SG.POLICY.totalQuotaMs(rules, state);
    return Math.max(0, quota - Number(state.usedMs || 0));
  }

  SG.TIMER = {
    MAX_GAP_MS,
    startSession, closeSession, pause, resume, accrue, recover, remainingMs,
  };
})();
