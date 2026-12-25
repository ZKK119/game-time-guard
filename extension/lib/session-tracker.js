// 多标签会话追踪（Task 9）
//
// 口径（用户确认）：**游戏标签存在即计时**——切后台、最小化、输入闲置都继续算；
// 只有标签关闭、导航到非游戏页、或长时间断档（休眠/关机）才结束。
// 多个标签同时存在时按 UTC 半开区间并集结算，所以重叠部分只算一份实际墙钟时间。
// 归因（target）仍然分别记录，用于"哪段时间来自哪个站"的明细，不能相加冒充总量。
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});

  const DEFAULT_MAX_GAP_MS = 120000;   // 超过 2 分钟的间隔视为休眠/关机，不补记
  const VERSION = 1;

  let seq = 0;
  function nextId(now) {
    seq = (seq + 1) % 1000000;
    return `ws_${now}_${seq}`;
  }

  function create() {
    return { version: VERSION, sessions: {}, anomalies: [] };
  }

  function activeCount(tracker) {
    return Object.keys(tracker.sessions || {}).length;
  }

  function normalize(tracker) {
    if (!tracker || typeof tracker !== "object") return create();
    if (!tracker.sessions || typeof tracker.sessions !== "object") tracker.sessions = {};
    if (!Array.isArray(tracker.anomalies)) tracker.anomalies = [];
    tracker.version = VERSION;
    return tracker;
  }

  /**
   * 该标签此刻是游戏：延续或新开一个会话。
   * 同一标签换游戏（host 变化）时关掉旧会话、开新会话，边界正好在 now，不重复计时。
   */
  function touch(tracker, { tabId, host, url = "", now, source = "web" }) {
    normalize(tracker);
    const key = String(tabId);
    const at = Number(now);
    let session = tracker.sessions[key];
    if (session && session.target === (host || "")) {
      session.lastSeenUtcMs = at;
      if (url) session.url = url;
      return { tracker, opened: false, closed: null, session };
    }
    const closed = session ? closeOne(tracker, key, at) : null;
    if (!host) return { tracker, opened: false, closed, session: null };
    session = {
      sessionId: nextId(at),
      tabId: Number(tabId),
      target: host,
      url: url || "",
      source: source || "web",
      startUtcMs: at,
      lastSeenUtcMs: at,
    };
    tracker.sessions[key] = session;
    return { tracker, opened: true, closed, session };
  }

  function closeOne(tracker, key, at) {
    const s = tracker.sessions[key];
    if (!s) return null;
    delete tracker.sessions[key];
    const end = Math.max(Number(at), s.startUtcMs);
    return {
      sessionId: s.sessionId,
      tabId: s.tabId,
      target: s.target,
      source: s.source,
      startUtcMs: s.startUtcMs,
      endUtcMs: end,
    };
  }

  /** 标签关闭 */
  function remove(tracker, tabId, now) {
    normalize(tracker);
    return closeOne(tracker, String(tabId), Number(now));
  }

  /** 该标签导航到非游戏页（或判定不再是游戏） */
  function leave(tracker, tabId, now) {
    return remove(tracker, tabId, now);
  }

  /** 结束全部活动会话（例如桌面端关了插件、或今天结束） */
  function closeAll(tracker, now) {
    normalize(tracker);
    const at = Number(now);
    const out = [];
    for (const key of Object.keys(tracker.sessions)) {
      const closed = closeOne(tracker, key, at);
      if (closed) out.push(closed);
    }
    return out;
  }

  /**
   * 周期校正：
   * - liveTabIds 给出时必须据此清掉"幽灵会话"（Service Worker 重启后标签早已不存在）；
   * - 距离上次活动超过 maxGapMs 视为休眠/关机断档，按 lastSeenUtcMs 截断，不补记。
   */
  function sweep(tracker, now, options = {}) {
    normalize(tracker);
    const at = Number(now);
    const maxGap = Number.isFinite(options.maxGapMs) ? options.maxGapMs : DEFAULT_MAX_GAP_MS;
    const live = Array.isArray(options.liveTabIds)
      ? new Set(options.liveTabIds.map(String))
      : null;
    const out = [];
    for (const key of Object.keys(tracker.sessions)) {
      const s = tracker.sessions[key];
      const stale = at - Number(s.lastSeenUtcMs) > maxGap;
      const gone = live ? !live.has(key) : false;
      if (!stale && !gone) continue;
      // 断档：结束在最后一次被确认活着的时刻，断档期间一秒都不补
      const endAt = (stale ? Number(s.lastSeenUtcMs) : at);
      const closed = closeOne(tracker, key, endAt);
      if (!closed || closed.endUtcMs <= closed.startUtcMs) continue;
      if (stale && !gone) {
        tracker.anomalies.push({ at, kind: "gap", tabId: closed.tabId, gapMs: at - Number(s.lastSeenUtcMs) });
      }
      out.push(closed);
    }
    return out;
  }

  function serialize(tracker) {
    normalize(tracker);
    return JSON.parse(JSON.stringify(tracker));
  }

  function deserialize(saved) {
    const tracker = create();
    if (!saved || typeof saved !== "object") return tracker;
    if (saved.sessions && typeof saved.sessions === "object") {
      for (const [key, s] of Object.entries(saved.sessions)) {
        if (!s || typeof s !== "object") continue;
        tracker.sessions[key] = {
          sessionId: s.sessionId || nextId(Number(s.startUtcMs) || 0),
          tabId: Number(s.tabId),
          target: s.target || "",
          url: s.url || "",
          source: s.source || "web",
          startUtcMs: Number(s.startUtcMs) || 0,
          lastSeenUtcMs: Number(s.lastSeenUtcMs) || Number(s.startUtcMs) || 0,
        };
      }
    }
    if (Array.isArray(saved.anomalies)) tracker.anomalies = saved.anomalies.slice(-200);
    return tracker;
  }

  /** 独立 oracle：UTC 半开区间并集毫秒数（与桌面端 IntervalLedger 同口径） */
  function unionMs(intervals) {
    const parts = (intervals || [])
      .filter((i) => i && Number(i.endUtcMs) > Number(i.startUtcMs))
      .map((i) => [Number(i.startUtcMs), Number(i.endUtcMs)])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let total = 0;
    let start = null;
    let end = null;
    for (const [s, e] of parts) {
      if (start === null) { start = s; end = e; continue; }
      if (s <= end) { end = Math.max(end, e); continue; }
      total += end - start;
      start = s; end = e;
    }
    return start === null ? total : total + end - start;
  }

  /** 按 target 归因（各自并集，不能相加冒充总量） */
  function unionByTarget(intervals) {
    const groups = new Map();
    for (const i of intervals || []) {
      const key = `${i.source || "web"}|${i.target || ""}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(i);
    }
    const out = {};
    for (const [key, group] of groups) out[key] = unionMs(group);
    return out;
  }

  SG.SESSIONS = {
    DEFAULT_MAX_GAP_MS,
    VERSION,
    create, activeCount, touch, remove, leave, closeAll, sweep,
    serialize, deserialize, unionMs, unionByTarget,
  };
})();
