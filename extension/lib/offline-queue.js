// Task 10：离线用量队列（持久 outbox）。
//
// 桌面端离线时不丢用量：把区间事件持久排队，重连后按 eventId 幂等补交。
// 要点：
// - eventId 是幂等键，同一条永不重复入队/重复上报；
// - 已确认的 eventId 记录在 acked 里，浏览器重启后也不会"复活"；
// - 失败按指数退避，有上限；队列本身也有条数上限，超出丢最旧并计数；
// - 只持久业务字段，绝不持久 token / 口令。
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});

  const VERSION = 1;
  const DEFAULT_MAX_EVENTS = 500;
  const DEFAULT_BASE_MS = 2000;
  const DEFAULT_CAP_MS = 300000;
  const KEEP_ACKED = 500;
  const EVENT_FIELDS = ["eventId", "sessionId", "startUtc", "endUtc", "source", "target"];

  function create() {
    return { version: VERSION, events: [], acked: [], stats: { duplicates: 0, dropped: 0 } };
  }

  function normalize(queue) {
    const q = queue && typeof queue === "object" ? queue : create();
    if (!Array.isArray(q.events)) q.events = [];
    if (!Array.isArray(q.acked)) q.acked = [];
    if (!q.stats || typeof q.stats !== "object") q.stats = { duplicates: 0, dropped: 0 };
    if (typeof q.stats.duplicates !== "number") q.stats.duplicates = 0;
    if (typeof q.stats.dropped !== "number") q.stats.dropped = 0;
    q.version = VERSION;
    return q;
  }

  function cleanEvent(raw) {
    const out = {};
    for (const field of EVENT_FIELDS) out[field] = raw[field];
    return out;
  }

  function validInterval(ev) {
    if (!ev || typeof ev !== "object") return false;
    for (const field of ["eventId", "sessionId", "startUtc", "endUtc", "source", "target"]) {
      if (typeof ev[field] !== "string" || !ev[field]) return false;
    }
    const s = Date.parse(ev.startUtc);
    const e = Date.parse(ev.endUtc);
    return Number.isFinite(s) && Number.isFinite(e) && e > s;
  }

  function enqueue(queue, event, now, options = {}) {
    const q = normalize(queue);
    if (!validInterval(event)) return { ok: false, error: "invalid-interval", queue: q };
    const id = event.eventId;
    if (q.acked.includes(id)) {
      // 已经确认过的永不复活
      q.stats.duplicates += 1;
      return { ok: true, queue: q, duplicate: true };
    }
    if (q.events.some((e) => e.eventId === id)) {
      q.stats.duplicates += 1;
      return { ok: true, queue: q, duplicate: true };
    }
    const maxEvents = Number(options.maxEvents) > 0 ? Number(options.maxEvents) : DEFAULT_MAX_EVENTS;
    const entry = cleanEvent(event);
    entry.enqueuedAt = Number(now) || 0;
    entry.attempts = 0;
    entry.dueAt = 0;
    entry.lastError = null;
    q.events.push(entry);
    while (q.events.length > maxEvents) {
      q.events.shift();
      q.stats.dropped += 1;
    }
    return { ok: true, queue: q, duplicate: false };
  }

  /** 取出可以发送的事件（退避未到期的跳过） */
  function pending(queue, now) {
    const q = normalize(queue);
    const at = Number.isFinite(now) ? Number(now) : Date.now();
    return q.events
      .filter((e) => (Number(e.dueAt) || 0) <= at)
      .sort((a, b) => (Number(a.enqueuedAt) || 0) - (Number(b.enqueuedAt) || 0))
      .map(cleanEvent);
  }

  function ack(queue, eventId) {
    const q = normalize(queue);
    const idx = q.events.findIndex((e) => e.eventId === eventId);
    if (idx >= 0) q.events.splice(idx, 1);
    if (!q.acked.includes(eventId)) q.acked.push(eventId);
    if (q.acked.length > KEEP_ACKED) q.acked = q.acked.slice(-KEEP_ACKED);
    return { ok: true, queue: q, removed: idx >= 0 };
  }

  function fail(queue, eventId, now, options = {}) {
    const q = normalize(queue);
    const entry = q.events.find((e) => e.eventId === eventId);
    if (!entry) return { ok: false, error: "not-found", queue: q };
    const base = Number(options.baseMs) > 0 ? Number(options.baseMs) : DEFAULT_BASE_MS;
    const cap = Number(options.capMs) > 0 ? Number(options.capMs) : DEFAULT_CAP_MS;
    entry.attempts = (Number(entry.attempts) || 0) + 1;
    const backoff = Math.min(cap, base * Math.pow(2, Math.min(entry.attempts - 1, 20)));
    entry.dueAt = (Number(now) || Date.now()) + backoff;
    if (options.error) entry.lastError = String(options.error).slice(0, 120);
    return { ok: true, queue: q, attempts: entry.attempts, dueAt: entry.dueAt };
  }

  function dueAt(queue, eventId) {
    const q = normalize(queue);
    const entry = q.events.find((e) => e.eventId === eventId);
    return entry ? Number(entry.dueAt) || 0 : 0;
  }

  function stats(queue) {
    const q = normalize(queue);
    return {
      pending: q.events.length,
      acked: q.acked.length,
      duplicates: q.stats.duplicates,
      dropped: q.stats.dropped,
    };
  }

  function serialize(queue) {
    const q = normalize(queue);
    return {
      version: VERSION,
      events: q.events.map((e) => ({ ...cleanEvent(e), enqueuedAt: e.enqueuedAt,
                                     attempts: e.attempts, dueAt: e.dueAt, lastError: e.lastError })),
      acked: q.acked.slice(),
      stats: { ...q.stats },
    };
  }

  function deserialize(saved) {
    const q = create();
    if (!saved || typeof saved !== "object") return q;
    if (Array.isArray(saved.events)) {
      for (const raw of saved.events) {
        if (!validInterval(raw)) continue;
        const entry = cleanEvent(raw);
        entry.enqueuedAt = Number(raw.enqueuedAt) || 0;
        entry.attempts = Number(raw.attempts) || 0;
        entry.dueAt = Number(raw.dueAt) || 0;
        entry.lastError = raw.lastError || null;
        q.events.push(entry);
      }
    }
    if (Array.isArray(saved.acked)) q.acked = saved.acked.filter((x) => typeof x === "string").slice(-KEEP_ACKED);
    if (saved.stats && typeof saved.stats === "object") {
      q.stats.duplicates = Number(saved.stats.duplicates) || 0;
      q.stats.dropped = Number(saved.stats.dropped) || 0;
    }
    return q;
  }

  SG.OUTBOX = {
    VERSION, DEFAULT_MAX_EVENTS, DEFAULT_BASE_MS, DEFAULT_CAP_MS,
    create, enqueue, pending, ack, fail, dueAt, stats, serialize, deserialize,
  };
})();
