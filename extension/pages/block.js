(() => {
  const p = new URLSearchParams(location.search);
  const $ = (id) => document.getElementById(id);

  let lastBlock = {};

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

  /** 文案里的占位符：{host} {used} {quota} {next} */
  function fill(tpl, vars) {
    return String(tpl === undefined || tpl === null ? "" : tpl)
      .replace(/\{(\w+)\}/g, (whole, key) =>
        Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : whole);
  }

  async function applyTexts() {
    let rules = {};
    try {
      const data = await chrome.storage.local.get(["sg.rules", "lastBlock"]);
      rules = data["sg.rules"] || {};
      if (data.lastBlock) lastBlock = { ...lastBlock, ...data.lastBlock };
    } catch (_) {}

    const usedSec = Number(lastBlock.usedSeconds || 0);
    const quotaSec = Number(lastBlock.quotaSeconds || 0);
    const vars = {
      host: lastBlock.host || "",
      used: minutes(usedSec),
      left: minutes(Math.max(0, quotaSec - usedSec)),
      quota: minutes(quotaSec),
      next: fmtNext(lastBlock.nextOpenAt),
    };

    // 留空 = 这个元素直接不显示（避免留下空行）
    const set = (id, text) => {
      const el = $(id);
      if (!el) return;
      const value = text === undefined || text === null ? "" : String(text);
      if (!value.trim()) { el.hidden = true; return; }
      el.hidden = false;
      el.textContent = fill(value, vars);
    };
    set("guard-title", rules.blockGuardTitle);
    set("guard-text", rules.blockGuardText);
    set("note", rules.blockNote);

    const guard = document.querySelector(".guard");
    if (guard) {
      const empty = (!$("guard-title") || $("guard-title").hidden)
        && (!$("guard-text") || $("guard-text").hidden);
      guard.hidden = empty;
    }

    const legal = $("legal");
    const legalText = $("legal-text");
    const summaryEl = legal && legal.querySelector("summary");
    if (legal && legalText) {
      const on = rules.legalEnabled === true && String(rules.legalText || "").trim();
      legal.hidden = !on;
      if (on) {
        legalText.textContent = fill(rules.legalText, vars);
        if (summaryEl) {
          const label = String(rules.legalSummary === undefined ? "" : rules.legalSummary);
          summaryEl.textContent = label.trim() ? label : "​"; // 留空时保留可点区域
        }
      }
    }
  }

  async function init() {
    const reason = p.get("reason") || "";
    const decision = p.get("decision") || "";

    await applyTexts();

    $("title").textContent = decision === "PAUSE"
      ? "游戏已暂停"
      : (REASON[reason] || "当前访问被限制");

    // 标题下的说明：家长可改，没配就用默认口径
    let leadText = "";
    try {
      const data = await chrome.storage.local.get(["sg.rules"]);
      leadText = (data["sg.rules"] || {}).blockLead || "";
    } catch (_) {}
    const leadEl = $("lead");
    if (decision === "PAUSE") {
      leadEl.hidden = false;
      leadEl.textContent = "家长已暂停游戏。恢复后可以继续使用剩余时长。";
    } else if (!String(leadText || "").trim()) {
      leadEl.hidden = true;                       // 留空 = 不显示
    } else {
      leadEl.hidden = false;
      leadEl.textContent = leadText;
    }

    const info = {
      host: lastBlock.host || p.get("host") || "",
      usedSeconds: Number(lastBlock.usedSeconds !== undefined ? lastBlock.usedSeconds : p.get("used") || 0),
      quotaSeconds: Number(lastBlock.quotaSeconds !== undefined ? lastBlock.quotaSeconds : p.get("quota") || 0),
      nextOpenAt: Number(lastBlock.nextOpenAt !== undefined ? lastBlock.nextOpenAt : p.get("next") || 0),
    };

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
