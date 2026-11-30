// 采样策略：纯函数，方便用 node 直接测（tests/test_extension_js.py）
const STUDYGUARD_SAMPLE_INTERVAL_MS = 6000;

self.studyGuardShouldSample = function (key, lastKey, now, lastSampleAt) {
  if (key !== lastKey) return true;
  return now - lastSampleAt >= STUDYGUARD_SAMPLE_INTERVAL_MS;
};

// 构造警示页 URL（纯函数，node 可测）
self.studyGuardBlockedUrl = function (base, info) {
  const q = new URLSearchParams({
    host: info.host || "",
    at: String(info.at || ""),
    reason: info.reason || "",
    count: String(info.count || ""),
  });
  return base + "?" + q.toString();
};

// 管理员解锁组合键：Ctrl + Alt + Shift + U（纯函数，node 可测）
self.studyGuardIsUnlockCombo = function (event) {
  return Boolean(
    event &&
    event.ctrlKey && event.altKey && event.shiftKey &&
    String(event.key).toLowerCase() === "u"
  );
};

// 学习站判定：域名等于或在白名单域名之下（纯函数，node 可测）
self.studyGuardIsStudyHost = function (host, domains) {
  const h = String(host || "").toLowerCase().replace(/^[.]+|[.]+$/g, "");
  if (!h) return false;
  for (const raw of domains || []) {
    const d = String(raw || "").toLowerCase().replace(/^[.]+|[.]+$/g, "");
    if (!d) continue;
    if (h === d || h.endsWith("." + d)) return true;
  }
  return false;
};
