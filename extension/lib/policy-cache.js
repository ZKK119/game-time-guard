// Task 10：桌面策略缓存。
//
// 桌面端是在线策略唯一权威。扩展只缓存「最后一次拿到的有效快照」，离线时用它兜底，
// 并明确标注"仅本浏览器"。任何情况下扩展都不能凭缓存反向修改桌面规则。
// 这里不保存配对码/口令——token 只在 background 的 bridgeConfig 里短暂使用。
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});

  const VERSION = 1;
  // 定时字段：每次轮询都会变，不能算作"策略变化冲突"
  const VOLATILE_FIELDS = ["usedMs", "remainingMs", "emergencyLocked", "temporaryAllowUntilUtc", "extensionEnabled"];
  const FORBIDDEN_FIELDS = ["token", "bridgeToken", "xSgToken", "password", "pairingCode", "auth"];

  function create() {
    return { version: VERSION, snapshot: null, savedAt: 0 };
  }

  function stripSecrets(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return snapshot;
    const out = { ...snapshot };
    for (const field of FORBIDDEN_FIELDS) delete out[field];
    return out;
  }

  function stablePolicy(snapshot) {
    if (!snapshot) return "";
    const copy = { ...snapshot };
    for (const field of VOLATILE_FIELDS) delete copy[field];
    const keys = Object.keys(copy).sort();
    return JSON.stringify(keys.map((k) => [k, copy[k]]));
  }

  /**
   * 写入一个来自桌面的快照。
   * - revision 变小 → stale-revision（拒绝，不能静默回退到旧的宽松策略）
   * - revision 相同但策略内容不同 → revision-conflict（拒绝并上报，不能静默覆盖）
   * - revision 相同、只有定时字段变化 → 接受（这是正常的轮询更新）
   */
  function save(cache, snapshot, now) {
    const base = cache && cache.snapshot ? cache : create();
    if (!snapshot || typeof snapshot !== "object") {
      return { ok: false, error: "invalid-snapshot", cache: base };
    }
    const clean = stripSecrets(snapshot);
    if (!base.snapshot) {
      return { ok: true, cache: { version: VERSION, snapshot: clean, savedAt: Number(now) || 0 } };
    }
    const prev = Number(base.snapshot.revision) || 0;
    const next = Number(clean.revision) || 0;
    if (next < prev) return { ok: false, error: "stale-revision", cache: base };
    if (next === prev && stablePolicy(base.snapshot) !== stablePolicy(clean)) {
      return { ok: false, error: "revision-conflict", cache: base };
    }
    return { ok: true, cache: { version: VERSION, snapshot: clean, savedAt: Number(now) || 0 } };
  }

  /**
   * 当前生效的策略。
   * online=true  → 桌面端权威
   * online=false → 最后有效快照，明确"仅本浏览器"
   * 无缓存       → 本地规则兜底
   */
  function effective(cache, liveSnapshot, now) {
    const c = cache || create();
    if (liveSnapshot && typeof liveSnapshot === "object") {
      return {
        source: "desktop", offline: false, snapshot: stripSecrets(liveSnapshot),
        savedAt: Number(now) || 0,
        note: "策略来源：桌面端（权威）",
      };
    }
    if (c.snapshot) {
      const savedAt = Number(c.savedAt) || 0;
      const when = savedAt ? new Date(savedAt).toLocaleString("zh-CN", { hour12: false }) : "未知时间";
      return {
        source: "desktop-cached", offline: true, snapshot: c.snapshot, savedAt,
        note: `桌面端当前离线，使用 ${when} 的最后策略快照；仅本浏览器生效`,
      };
    }
    return {
      source: "local", offline: true, snapshot: null, savedAt: 0,
      note: "从未连上桌面端，只能使用本浏览器本地规则；仅本浏览器生效",
    };
  }

  function serialize(cache) {
    const c = cache || create();
    return { version: VERSION, savedAt: Number(c.savedAt) || 0,
             snapshot: c.snapshot ? stripSecrets(c.snapshot) : null };
  }

  function deserialize(saved) {
    const out = create();
    if (!saved || typeof saved !== "object") return out;
    if (saved.snapshot && typeof saved.snapshot === "object") {
      out.snapshot = stripSecrets(saved.snapshot);
      out.savedAt = Number(saved.savedAt) || 0;
    }
    return out;
  }

  SG.POLICY_CACHE = { VERSION, create, save, effective, serialize, deserialize, stablePolicy };
})();
