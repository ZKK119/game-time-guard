(() => {
  const $ = (id) => document.getElementById(id);

  function fmt(seconds) {
    const s = Math.max(0, Math.round(Number(seconds || 0)));
    return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  }

  async function init() {
    const store = chrome.storage.local;
    const keys = ["sg.rules", "sg.state"];
    const data = await store.get(keys);
    const rules = data["sg.rules"] || {};
    let state = data["sg.state"] || {};

    const today = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const dateKey = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
    if (state.date !== dateKey) state = { usedMs: 0, bonusMs: 0, paused: false, emergencyPaused: false };

    const quotaMs = Math.max(0, (Number(rules.dailyMinutes || 0) * 60000) + Number(state.bonusMs || 0));
    const usedMs = Number(state.usedMs || 0);
    const leftMs = Math.max(0, quotaMs - usedMs);

    $("used").textContent = fmt(usedMs / 1000);
    $("quota").textContent = fmt(quotaMs / 1000);
    $("left").textContent = fmt(leftMs / 1000);
    $("fill").style.width = quotaMs ? `${Math.min(100, (usedMs / quotaMs) * 100)}%` : "0%";

    let status = "正常";
    if (state.emergencyPaused) status = "家长已暂停";
    else if (state.paused) status = "已暂停";
    else if (leftMs <= 0) status = "额度用完";
    $("status").textContent = status;
  }

  $("open").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("pages/dashboard.html") });
    window.close();
  });

  init();
})();
