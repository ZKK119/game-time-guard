// 游戏记录：把计时会话归档成「哪天 / 哪个网页 / 多长时间」，并提供查询与 CSV 导出
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});
  const MAX_DAYS = 30;         // 只留最近 30 天
  const MAX_SESSIONS = 300;    // 每天最多留 300 条会话明细

  const emptyDay = () => ({ totalMs: 0, byHost: {}, sessions: [] });

  function dayOf(ms) {
    return SG.SCHEMA.dateKey(Number(ms) || Number(Date.now()));
  }

  function hhmmss(ms) {
    const d = new Date(Number(ms) || 0);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function fmtDuration(ms) {
    const sec = Math.max(0, Math.round(Number(ms) || 0) / 1000);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h) return `${h} 小时 ${m} 分钟`;
    if (m) return `${m} 分钟`;
    return `${s} 秒`;
  }

  /** 把一条会话并进某天的记录（纯函数，不改入参） */
  function addSession(rec, s) {
    const host = s.domain || s.host || "(未知)";
    const ms = Math.max(0, Math.round(Number(s.usedMs === undefined ? s.ms : s.usedMs) || 0));
    const next = {
      totalMs: Number(rec && rec.totalMs || 0) + ms,
      byHost: { ...((rec && rec.byHost) || {}) },
      sessions: [...((rec && rec.sessions) || [])],
    };
    next.byHost[host] = Number(next.byHost[host] || 0) + ms;
    next.sessions.push({
      id: s.id || "",
      host,
      title: String(s.title || "").slice(0, 160),
      startAt: Number(s.startAt) || 0,
      endAt: Number(s.endAt) || 0,
      ms,
      status: s.status || "normal",
    });
    if (next.sessions.length > MAX_SESSIONS) {
      next.sessions = next.sessions.slice(-MAX_SESSIONS);
    }
    return next;
  }

  /**
   * 把 state.sessions（已关闭的会话）归档进 records，并清空 state.sessions。
   * 返回裁剪后的 records。
   */
  function archive(records, state, now) {
    const out = { ...(records || {}) };
    const list = (state && Array.isArray(state.sessions)) ? state.sessions : [];
    for (const s of list) {
      const day = dayOf(s.startAt || now);
      out[day] = addSession(out[day] || emptyDay(), s);
    }
    if (state) state.sessions = [];
    return prune(out, now);
  }

  function prune(records, now, keepDays = MAX_DAYS) {
    const cutoff = dayOf(Number(now) - keepDays * 86400000);
    const out = {};
    for (const [day, rec] of Object.entries(records || {})) {
      if (day >= cutoff) out[day] = rec;
    }
    return out;
  }

  /** 某一天的视图：已归档 + 正在进行的会话（家长后台可实时看到） */
  function dayView(records, state, now) {
    const day = dayOf(now);
    const base = (records && records[day]) || emptyDay();
    const view = {
      day,
      totalMs: Number(base.totalMs || 0),
      byHost: { ...(base.byHost || {}) },
      sessions: [...(base.sessions || [])],
    };
    const cur = (state && state.date === day) ? state.current : null;
    if (cur) {
      const live = Math.max(0, Math.round(Number(cur.usedMs) || 0));
      const host = cur.domain || "(未知)";
      view.totalMs += live;
      view.byHost[host] = Number(view.byHost[host] || 0) + live;
      view.sessions.push({
        id: cur.id || "", host, title: cur.title || "",
        startAt: Number(cur.startAt) || 0, endAt: 0, ms: live, status: "open",
      });
    }
    return view;
  }

  function topHosts(view, limit = 5) {
    return Object.entries((view && view.byHost) || {})
      .map(([host, ms]) => ({ host, ms: Number(ms) || 0 }))
      .sort((a, b) => b.ms - a.ms)
      .slice(0, limit);
  }

  /** 最近若干条会话（含今天正在进行的），按开始时间倒序 */
  function recentSessions(records, state, now, limit = 30) {
    const today = dayView(records, state, now);
    const rows = [];
    const days = Object.keys(records || {}).sort().reverse().slice(0, 7);
    for (const day of days) {
      for (const s of ((records[day] && records[day].sessions) || [])) {
        rows.push({ ...s, day });
      }
    }
    for (const s of today.sessions) {
      if (s.status === "open") rows.push({ ...s, day: today.day });
    }
    return rows.sort((a, b) => (Number(b.startAt) || 0) - (Number(a.startAt) || 0)).slice(0, limit);
  }

  function csvEscape(value) {
    const s = String(value === undefined || value === null ? "" : value);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  /** 导出成 CSV 文本（Excel 打开需要 BOM，调用方加） */
  function toCsv(records) {
    const lines = [["日期", "网页", "分钟", "开始", "结束", "状态", "标题"].join(",")];
    for (const day of Object.keys(records || {}).sort()) {
      const sessions = (records[day] && records[day].sessions) || [];
      for (const s of sessions) {
        lines.push([
          day,
          s.host,
          Math.round((Number(s.ms) || 0) / 6000) / 10,   // 保留一位小数的分钟
          hhmmss(s.startAt),
          s.endAt ? hhmmss(s.endAt) : "进行中",
          s.status,
          s.title,
        ].map(csvEscape).join(","));
      }
    }
    return lines.join("\r\n");
  }

  SG.RECORDS = {
    MAX_DAYS, MAX_SESSIONS,
    dayOf, hhmmss, fmtDuration,
    addSession, archive, prune, dayView, topHosts, recentSessions, toCsv,
  };
})();
