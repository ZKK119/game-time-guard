(() => {
  const $ = (id) => document.getElementById(id);

  function fmt(seconds) {
    const s = Math.max(0, Math.round(Number(seconds || 0)));
    return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  }

  function showVersion() {
    const el = document.getElementById("ver");
    if (!el) return;
    try {
      el.textContent = "v" + chrome.runtime.getManifest().version;
    } catch (_) {}
  }

  async function init() {
    showVersion();
    const store = chrome.storage.local;
    const keys = ["sg.rules", "sg.state", "sg.records"];
    const data = await store.get([...keys, "swStartedAt", "swTickAt"]);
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

    const beat = document.getElementById("beat");
    if (beat) {
      const tick = Number(state.lastTickAt || 0);
      beat.textContent = tick
        ? "后台心跳：" + new Date(tick).toLocaleTimeString()
        : "后台心跳：从未运行";
    }
    const swEl = document.getElementById("sw");
    if (swEl) {
      const boot = Number(data.swStartedAt || 0);
      const lastTick = Number(data.swTickAt || 0);
      swEl.textContent = boot
        ? `后台启动 ${new Date(boot).toLocaleTimeString()} · 最近判定 ${lastTick ? new Date(lastTick).toLocaleTimeString() : "无"}`
        : "后台启动：从未";
    }

    const hostsEl = $("hosts");
    if (hostsEl && SG.RECORDS) {
      const view = SG.RECORDS.dayView(data["sg.records"] || {}, state, Date.now());
      const top = SG.RECORDS.topHosts(view, 3);
      hostsEl.textContent = top.length
        ? "主要网页：" + top.map((t) => t.host + " " + SG.RECORDS.fmtDuration(t.ms)).join("、")
        : "今天还没有游戏记录";
    }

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
