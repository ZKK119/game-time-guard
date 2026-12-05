// 隔离世界的小脚本：页面一有点击/按键，就通知后台立刻判一次。
// 原因：很多网页游戏是"点一下才开始"（为了拿到用户手势初始化 WebGL/WASM），
// 点之前页面里没有 canvas，采不到特征；点之后必须尽快判，不能等下一个 30 秒定时跳。
(() => {
  if (window.__sgWake) return;
  window.__sgWake = true;

  let last = 0;
  function ping() {
    const now = Date.now();
    if (now - last < 800) return;      // 一次点击/按键只唤醒一次
    last = now;
    try {
      chrome.runtime.sendMessage({ type: "sg-input" }, () => void chrome.runtime.lastError);
    } catch (_) {}
  }

  window.addEventListener("pointerdown", ping, true);
  window.addEventListener("keydown", ping, true);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) ping(); });
})();
