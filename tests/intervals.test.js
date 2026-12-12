// 独立算法 oracle：node tests/intervals.test.js
const assert = require("assert");

function it(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (error) {
    console.log(`FAIL  ${name}  -> ${error.message}`);
    return false;
  }
}

let passed = 0;
let failed = 0;
function check(name, fn) {
  if (it(name, fn)) passed += 1;
  else failed += 1;
}

// Independent oracle over [startUtcMs, endUtcMs) pairs; it does not call production C# code.
function unionMs(intervals) {
  const sorted = intervals
    .filter(([start, end]) => end > start)
    .map(([start, end]) => [start, end])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let start = null;
  let end = null;
  for (const interval of sorted) {
    if (start === null) {
      [start, end] = interval;
    } else if (interval[0] <= end) {
      end = Math.max(end, interval[1]);
    } else {
      total += end - start;
      [start, end] = interval;
    }
  }
  return start === null ? total : total + end - start;
}

check("重叠区间按并集计算", () => {
  assert.strictEqual(unionMs([[0, 10000], [5000, 15000]]), 15000);
});
check("完全相同区间只计算一次", () => {
  assert.strictEqual(unionMs([[0, 10000], [0, 10000]]), 10000);
});
check("相邻区间连续计算且无重复", () => {
  assert.strictEqual(unionMs([[0, 10000], [10000, 15000]]), 15000);
});
check("UTC 午夜边界前后按绝对时间区间并集", () => {
  const midnight = Date.UTC(2026, 11, 13);
  assert.strictEqual(unionMs([[midnight - 5000, midnight + 5000], [midnight + 3000, midnight + 8000]]), 13000);
});
check("不同来源的重叠区间只计算一次", () => {
  const sessions = [
    { source: "desktop", interval: [1000, 11000] },
    { source: "browser", interval: [6000, 16000] },
  ];
  assert.strictEqual(unionMs(sessions.map((session) => session.interval)), 15000);
});

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
