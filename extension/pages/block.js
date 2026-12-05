(() => {
  const p = new URLSearchParams(location.search);
  const $ = (id) => document.getElementById(id);

  const REASON = {
    "outside-window": "当前不在允许的游戏时段",
    "quota-exhausted": "今日游戏时长已用完",
    emergency: "家长已暂停所有游戏",
    "user-paused": "游戏已暂停",
    "blocked-rule": "该站点被家长禁止",
    "needs-review": "该站点待家长确认"
  };

  function minutes(seconds) {
    const s = Math.max(0, Number(seconds || 0));
    return `${Math.floor(s / 60)} 分钟`;
  }

  function fmtNext(ms) {
    const n = Number(ms || 0);
    if (!n) return "按周计划开放";
    const d = new Date(n);
    const pad = (x) => String(x).padStart(2, "0");
    const day = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][d.getDay()];
    return `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  async function applyNoticeText() {
    try {
      const data = await chrome.storage.local.get(["sg.rules"]);
      const text = data["sg.rules"] && data["sg.rules"].noticeText;
      const el = $("guard-text");
      if (el && text) el.textContent = text;
    } catch (_) {}
  }

  async function init() {
    await applyNoticeText();
    const reason = p.get("reason") || "";
    const decision = p.get("decision") || "";
    $("title").textContent = decision === "PAUSE"
      ? "游戏已暂停"
      : (REASON[reason] || "当前访问被限制");
    $("lead").textContent = decision === "PAUSE"
      ? "家长已暂停游戏。恢复后可以继续使用剩余时长。"
      : "本设备已开启家庭游戏时间管理，当前访问被限制。";

    let info = {
      host: p.get("host") || "",
      usedSeconds: Number(p.get("used") || 0),
      quotaSeconds: Number(p.get("quota") || 0),
      nextOpenAt: Number(p.get("next") || 0)
    };
    try {
      const { lastBlock } = await chrome.storage.local.get(["lastBlock"]);
      if (lastBlock) info = { ...info, ...lastBlock };
    } catch (_) {}

    $("f-host").textContent = info.host || "（未记录）";
    $("f-used").textContent = minutes(info.usedSeconds);
    $("f-quota").textContent = minutes(info.quotaSeconds);
    $("f-next").textContent = fmtNext(info.nextOpenAt);
  }

  $("close").addEventListener("click", () => {
    try { chrome.tabs.getCurrent((tab) => tab && chrome.tabs.remove(tab.id)); }
    catch (_) { window.close(); }
  });

  init();
})();
