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
  });
  return base + "?" + q.toString();
};
