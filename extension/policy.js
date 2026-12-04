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

// 由时间戳差值算本次应上报的游玩秒数（纯函数，node 可测）
// 返回 0 表示这一段不计时（休眠/挂起/时钟异常）
self.studyGuardPlayDelta = function (now, lastAt) {
  if (!lastAt) return 0;
  const seconds = (Number(now) - Number(lastAt)) / 1000;
  if (!(seconds > 0)) return 0;
  if (seconds > 120) return 0;              // 超过 2 分钟：休眠或挂起，不补记
  return Math.min(90, Math.max(1, Math.floor(seconds)));
};
