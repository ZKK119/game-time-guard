(() => {
  const $ = (id) => document.getElementById(id);
  const DAYS = [["mon", "周一"], ["tue", "周二"], ["wed", "周三"], ["thu", "周四"],
                ["fri", "周五"], ["sat", "周六"], ["sun", "周日"]];
  const SESSION_KEY = "adminSession";
  const SESSION_MS = 10 * 60000;

  let rules = null;
  let state = null;
  let records = {};

  const TEXT_FIELDS = [
    ["t-notice-title", "noticeTitle"],
    ["t-notice-text", "noticeText"],
    ["t-notice-sub", "noticeSub"],
    ["t-hud-hint", "hudHint"],
    ["t-hud-danger", "hudHintDanger"],
    ["t-guard-title", "blockGuardTitle"],
    ["t-guard-text", "blockGuardText"],
    ["t-lead", "blockLead"],
    ["t-note", "blockNote"],
    ["t-legal-summary", "legalSummary"],
  ];

  const pad = (n) => String(n).padStart(2, "0");
  const todayKey = () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const fmt = (seconds) => `${Math.floor(Math.max(0, seconds) / 60)} 分钟`;
  const toHM = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  const fromHM = (text) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(text || ""));
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };

  function setMsg(el, text, kind) {
    el.textContent = text || "";
    el.className = "msg" + (kind ? " " + kind : "");
  }

  // ---------- 会话 ----------
  async function sessionAlive() {
    try {
      const data = await chrome.storage.session.get([SESSION_KEY]);
      const s = data[SESSION_KEY];
      return Boolean(s && s.exp && Date.now() < s.exp);
    } catch (_) {
      return false;
    }
  }
  async function openSession() {
    try {
      await chrome.storage.session.set({ [SESSION_KEY]: { exp: Date.now() + SESSION_MS } });
    } catch (_) {}
  }
  async function closeSession() {
    try { await chrome.storage.session.remove([SESSION_KEY]); } catch (_) {}
  }

  // ---------- 初始化 ----------
  async function boot() {
    await SG.STORE.ensureDefaults();
    const alive = await sessionAlive();
    const auth = await SG.STORE.getAuth();

    if (!auth) return showSetup();
    if (alive) return showPanel();
    showGate();
  }

  function showSetup() {
    $("setup").hidden = false;
    $("gate").hidden = true;
    $("panel").hidden = true;
    $("hint").textContent = "首次设置";
  }

  function showGate() {
    $("setup").hidden = true;
    $("gate").hidden = false;
    $("panel").hidden = true;
    $("hint").textContent = "未登录";
    $("hint").className = "state";
    $("g-pass").focus();
  }

  async function showPanel() {
    $("setup").hidden = true;
    $("gate").hidden = true;
    $("panel").hidden = false;
    $("hint").textContent = "已登录 · 10 分钟";
    $("hint").className = "state ok";
    await reload();
  }

  async function reload() {
    rules = await SG.STORE.getRules();
    state = (await SG.STORE.getState()) || SG.SCHEMA.createState(Date.now());
    if (state.date !== todayKey()) {
      state = SG.SCHEMA.createState(Date.now());
      await SG.STORE.saveState(state);
    }
    await loadShared();
    renderRules();
    renderToday();
    renderLists();
    renderTexts();
    await renderRecords();
    await refreshSharedHeader();
  }

  // ---------- 规则渲染/保存 ----------
  function renderRules() {
    const box = $("days");
    box.textContent = "";
    for (const [key, label] of DAYS) {
      const w = (rules.windows || {})[key];
      const row = document.createElement("div");
      row.className = "day";
      row.innerHTML =
        `<span class="name">${label}</span>` +
        `<input type="checkbox" data-day="${key}" ${w ? "checked" : ""}>` +
        `<input type="time" data-start="${key}" value="${w ? toHM(w.start) : "18:00"}">` +
        `<input type="time" data-end="${key}" value="${w ? toHM(w.end) : "21:00"}">`;
      box.appendChild(row);
    }
    $("f-daily").value = rules.dailyMinutes;
    $("f-threshold").value = rules.threshold;
  }

  function collectRules() {
    const windows = {};
    for (const [key] of DAYS) {
      const on = document.querySelector(`input[data-day="${key}"]`).checked;
      if (!on) { windows[key] = null; continue; }
      const start = fromHM(document.querySelector(`input[data-start="${key}"]`).value);
      const end = fromHM(document.querySelector(`input[data-end="${key}"]`).value);
      if (start === null || end === null) { windows[key] = null; continue; }
      windows[key] = { start, end };
    }
    return {
      ...rules,
      windows,
      dailyMinutes: Number($("f-daily").value),
      threshold: Number($("f-threshold").value),
      gameDomains: rules.gameDomains,
      allowDomains: rules.allowDomains,
      titleKeywords: rules.titleKeywords,
    };
  }

  $("save-rules").addEventListener("click", async () => {
    const access = await getControlAccess();
    if (access.desktopPolicyDisabled) {
      setMsg($("rules-msg"), "桌面端在线：开放时段和额度只在桌面端修改。", "err");
      return;
    }
    setMsg($("rules-msg"), "保存中…");
    const result = await SG.STORE.saveRules(collectRules());
    rules = result.rules;
    renderRules();
    if (result.errors.length) {
      setMsg($("rules-msg"), "已保存，但有修正：" + result.errors.join("；"), "err");
    } else {
      setMsg($("rules-msg"), "已保存并立即生效。", "ok");
    }
  });

  $("reset-rules").addEventListener("click", async () => {
    const access = await getControlAccess();
    if (access.desktopPolicyDisabled) {
      setMsg($("rules-msg"), "桌面端在线：不能从浏览器重置桌面规则。", "err");
      return;
    }
    if (!confirm("恢复成出厂默认（时段/额度/名单/显示全部重置）？口令不变。")) return;
    const result = await SG.STORE.saveRules(SG.SCHEMA.defaultRules());
    rules = result.rules;
    await reload();
    setMsg($("rules-msg"), "已恢复默认规则。", "ok");
  });

  // ---------- 今日 ----------
  function renderToday() {
    const quotaMs = Math.max(0, Number(rules.dailyMinutes || 0) * 60000
                              + Number(state.bonusMs || 0));
    const usedMs = Number(state.usedMs || 0);
    $("t-used").textContent = fmt(usedMs / 1000);
    $("t-quota").textContent = fmt(quotaMs / 1000);
    $("t-left").textContent = fmt((quotaMs - usedMs) / 1000);
    const label = state.emergencyPaused ? "解除本地紧急锁定" : "立即锁定本浏览器游戏";
    ["pause", "legacy-pause"].forEach((id) => { const el = $(id); if (el) el.textContent = label; });
  }

  async function addBonus(minutes) {
    const access = await getControlAccess();
    if (access.localQuotaActionsDisabled) {
      setMsg($("today-msg"), "桌面端在线：追加额度请在桌面端操作。", "err");
      return;
    }
    state.bonusMs = Number(state.bonusMs || 0) + minutes * 60000;
    await SG.STORE.saveState(state);
    renderToday();
    setMsg($("today-msg"), `已追加 ${minutes} 分钟额度。`, "ok");
  }

  $("add15").addEventListener("click", () => addBonus(15));
  $("add30").addEventListener("click", () => addBonus(30));

  $("reset").addEventListener("click", async () => {
    const access = await getControlAccess();
    if (access.localQuotaActionsDisabled) {
      setMsg($("today-msg"), "桌面端在线：不能从浏览器清空桌面用量。", "err");
      return;
    }
    state.usedMs = 0;
    state.bonusMs = 0;
    await SG.STORE.saveState(state);
    renderToday();
    setMsg($("today-msg"), "今日已用时长已清零。", "ok");
  });

  $("pause").addEventListener("click", async () => {
    const access = await getControlAccess();
    if (access.localEmergencyDisabled) {
      setMsg($("today-msg"), "紧急锁定由桌面端统一管理，请到桌面端操作。", "err");
      return;
    }
    state.emergencyPaused = !state.emergencyPaused;
    await SG.STORE.saveState(state);
    renderToday();
    const msg = state.emergencyPaused
      ? "已在本浏览器启用紧急锁定；仅本浏览器生效，桌面端不受影响。"
      : "已解除本浏览器紧急锁定。";
    setMsg($("today-msg"), msg, "ok");
  });

  // ---------- 名单 ----------
  function renderLists() {
    $("f-games").value = (rules.gameDomains || []).join("\n");
    $("f-keywords").value = (rules.titleKeywords || []).join("\n");
    $("f-allow").value = (rules.allowDomains || []).join("\n");
  }

  $("save-lists").addEventListener("click", async () => {
    const lines = (id) => $(id).value.split("\n").map((s) => s.trim()).filter(Boolean);
    setMsg($("lists-msg"), "保存中…");
    const result = await SG.STORE.saveRules({
      ...rules,
      gameDomains: lines("f-games"),
      titleKeywords: lines("f-keywords"),
      allowDomains: lines("f-allow"),
    });
    rules = result.rules;
    renderLists();
    if (result.errors.length) {
      setMsg($("lists-msg"), "已保存，但有修正：" + result.errors.join("；"), "err");
    } else {
      setMsg($("lists-msg"), "名单已保存并立即生效。", "ok");
    }
  });

  // ---------- 文案 ----------
  function renderTexts() {
    for (const [id, key] of TEXT_FIELDS) {
      const el = $(id);
      if (el) el.value = rules[key] === undefined ? "" : rules[key];
    }
    $("t-legal-on").checked = rules.legalEnabled === true;
    $("t-legal-text").value = rules.legalText || "";
    syncPreviewTexts();
  }

  /** 把文案页的内容实时反映到「记录」页的预览框里 */
  function syncPreviewTexts() {
    const val = (id) => {
      const el = $(id);
      return el ? el.value : "";
    };
    const set = (id, text) => {
      const el = $(id);
      if (el) el.textContent = text;
    };
    // 留空就隐藏对应的预览行，跟真实效果一致
    const setLine = (id, text) => {
      const el = $(id);
      if (!el) return;
      const value = String(text || "");
      el.textContent = value;
      el.style.display = value.trim() ? "" : "none";
    };
    setLine("pv-hud-hint", val("t-hud-hint"));
    setLine("pv-notice-title", val("t-notice-title"));
    setLine("pv-notice-text", val("t-notice-text"));
    setLine("pv-notice-sub", val("t-notice-sub"));
  }

  for (const [id] of TEXT_FIELDS) {
    const el = $(id);
    if (el) el.addEventListener("input", syncPreviewTexts);
  }

  $("save-texts").addEventListener("click", async () => {
    setMsg($("texts-msg"), "保存中…");
    const patch = {};
    for (const [id, key] of TEXT_FIELDS) patch[key] = $(id).value;
    patch.legalEnabled = $("t-legal-on").checked;
    patch.legalText = $("t-legal-text").value;
    const result = await SG.STORE.saveRules({ ...rules, ...patch });
    rules = result.rules;
    renderTexts();
    setMsg($("texts-msg"), "已保存，立即生效（拦截页刷新后生效）。", "ok");
  });

  $("reset-texts").addEventListener("click", async () => {
    if (!confirm("把所有提示文案恢复成出厂默认？其他设置不变。")) return;
    const d = SG.SCHEMA.defaultRules();
    const patch = {};
    for (const [, key] of TEXT_FIELDS) patch[key] = d[key];
    patch.legalEnabled = d.legalEnabled;
    patch.legalText = d.legalText;
    const result = await SG.STORE.saveRules({ ...rules, ...patch });
    rules = result.rules;
    renderTexts();
    setMsg($("texts-msg"), "已恢复默认文案。", "ok");
  });

  // ---------- 共享 ----------
  async function loadShared() {
    const data = await chrome.storage.local.get(["sg.bridge"]);
    const b = data["sg.bridge"] || {};
    $("sh-on").checked = b.enabled !== false && Boolean(b.url);
    $("sh-url").value = b.url || "http://127.0.0.1:17866";
    $("sh-token").value = b.token || "";
    $("sh-state").textContent = b.url ? "已配置：" + b.url : "未配置";
  }

  async function testShared() {
    const url = $("sh-url").value.trim().replace(/\/+$/, "");
    const token = $("sh-token").value.trim();
    if (!url) return setMsg($("sh-msg"), "先填账本地址。", "err");
    try {
      const res = await fetch(url + "/sg/status", { headers: token ? { "X-SG-Token": token } : {} });
      if (!res.ok) return setMsg($("sh-msg"), "连接失败：HTTP " + res.status, "err");
      const data = await res.json();
      const left = Math.max(0, Math.round((Number(data.remainingMs) || 0) / 60000));
      $("sh-state").textContent = "已连接 · 模式 " + (data.mode === "weekly" ? "每周" : "每日")
        + " · 剩余 " + left + " 分钟 · 插件" + (data.extensionEnabled === false ? "已被桌面端关闭" : "已启用");
      return setMsg($("sh-msg"), "连接成功。", "ok");
    } catch (e) {
      return setMsg($("sh-msg"), "连接失败：桌面端没开，或地址/配对码不对。", "err");
    }
  }

  $("sh-save").addEventListener("click", async () => {
    const url = $("sh-url").value.trim();
    const token = $("sh-token").value.trim();
    const enabled = $("sh-on").checked && Boolean(url);
    await chrome.storage.local.set({ "sg.bridge": { enabled, url, token } });
    await loadShared();
    setMsg($("sh-msg"), enabled ? "已保存，插件会开始和桌面端共用额度。" : "已关闭共享，插件恢复单独计时。", "ok");
  });

  $("sh-test").addEventListener("click", testShared);

  // ---------- 口令 ----------
  $("pw-save").addEventListener("click", async () => {
    const auth = await SG.STORE.getAuth();
    if (!auth) return;
    const oldPw = $("pw-old").value;
    const next = $("pw-new").value;
    const next2 = $("pw-new2").value;
    setMsg($("pw-msg"), "校验中…");

    const ok = await SG.AUTH.verify(oldPw, auth.password);
    if (!ok) return setMsg($("pw-msg"), "当前口令不正确。", "err");
    if (next.length < 8) return setMsg($("pw-msg"), "新口令至少 8 位。", "err");
    if (next !== next2) return setMsg($("pw-msg"), "两次输入的新口令不一致。", "err");

    await SG.STORE.saveAuth({ ...auth, password: await SG.AUTH.createRecord(next) });
    $("pw-old").value = "";
    $("pw-new").value = "";
    $("pw-new2").value = "";
    $("g-pass").value = "";
    setMsg($("pw-msg"), "口令已修改，下次进设置用新口令。", "ok");
  });

  $("pw-recovery").addEventListener("click", async () => {
    const auth = await SG.STORE.getAuth();
    if (!auth) return;
    const oldPw = $("pw-old").value;
    const ok = await SG.AUTH.verify(oldPw, auth.password);
    if (!ok) return setMsg($("pw-msg"), "先在上面填当前口令，再生成恢复码。", "err");

    const code = SG.AUTH.generateRecoveryCode();
    await SG.STORE.saveAuth({
      ...auth,
      recovery: await SG.AUTH.createRecord(SG.AUTH.normalizeRecovery(code)),
    });
    $("pw-code").textContent = code;
    $("pw-code-box").hidden = false;
    $("pw-copied").checked = false;
    setMsg($("pw-msg"), "旧的恢复码已作废，请抄下新的。", "ok");
  });

  // ---------- 记录 ----------
  async function renderRecords() {
    records = await SG.STORE.getRecords();
    const now = Date.now();
    const view = SG.RECORDS.dayView(records, state, now);
    const hostCount = Object.keys(view.byHost || {}).length;

    $("rec-total").textContent = view.totalMs > 0
      ? "今天共 " + SG.RECORDS.fmtDuration(view.totalMs) + "，涉及 " + hostCount + " 个网页"
      : "今天还没有游戏记录";

    const box = $("rec-hosts");
    box.textContent = "";
    const top = SG.RECORDS.topHosts(view, 8);
    const max = top.length ? Math.max(1, top[0].ms) : 1;
    for (const item of top) {
      const row = document.createElement("div");
      row.className = "bar-row";
      row.innerHTML = '<span class="name"></span><span class="track"><i></i></span><span class="ms"></span>';
      row.querySelector(".name").textContent = item.host;
      row.querySelector("i").style.width = Math.max(3, Math.round((item.ms / max) * 100)) + "%";
      row.querySelector(".ms").textContent = SG.RECORDS.fmtDuration(item.ms);
      box.appendChild(row);
    }

    $("f-hud").checked = rules.hudEnabled !== false;
    $("f-notice").checked = rules.noticeEnabled !== false;
    $("f-notice-sec").value = rules.noticeSeconds || 8;
    $("f-notice-text").value = rules.noticeText
      || "检测到未成年在该网络游玩游戏，已启动健康游戏保护功能";
    $("f-hud-scale").value = Math.round((Number(rules.hudScale) || 1) * 100);
    $("f-notice-scale").value = Math.round((Number(rules.noticeScale) || 1) * 100);
    $("f-notice-pos").value = rules.noticePos || "center";
    previewCorner = rules.hudCorner || "tr";
    previewHudScale = Number(rules.hudScale) || 1;
    previewNoticeScale = Number(rules.noticeScale) || 1;
    layoutHudMock();
    layoutNoticeMock();

    const log = $("rec-log");
    log.textContent = "";
    const rows = SG.RECORDS.recentSessions(records, state, now, 40);
    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "sub";
      empty.textContent = "还没有记录。开始玩游戏时会自动记录。";
      log.appendChild(empty);
    }
    for (const item of rows) {
      const row = document.createElement("div");
      row.className = "log-row" + (item.status === "open" ? " open" : "");
      row.innerHTML = '<span class="t"></span><span class="h"></span><span class="ms"></span>';
      const day = item.day === todayKey() ? "今天" : item.day.slice(5);
      row.querySelector(".t").textContent = day + " " + SG.RECORDS.hhmmss(item.startAt);
      row.querySelector(".h").textContent = item.host + (item.title ? " · " + item.title : "");
      row.querySelector(".ms").textContent = SG.RECORDS.fmtDuration(item.ms);
      log.appendChild(row);
    }
  }

  // ---------- 显示设置：预览 / 拖动 / 缩放 ----------
  const CORNER_LABEL = { tl: "左上角", tr: "右上角", bl: "左下角", br: "右下角" };
  let previewCorner = "tr";
  let previewHudScale = 1;
  let previewNoticeScale = 1;

  function layoutHudMock() {
    const el = $("pv-hud");
    if (!el) return;
    el.style.left = previewCorner.charAt(1) === "l" ? "14px" : "auto";
    el.style.right = previewCorner.charAt(1) === "r" ? "14px" : "auto";
    el.style.top = previewCorner.charAt(0) === "t" ? "14px" : "auto";
    el.style.bottom = previewCorner.charAt(0) === "b" ? "14px" : "auto";
    el.style.transformOrigin =
      (previewCorner.charAt(0) === "t" ? "top" : "bottom") + " " +
      (previewCorner.charAt(1) === "l" ? "left" : "right");
    el.style.transform = "scale(" + previewHudScale + ")";
    el.style.display = $("f-hud").checked ? "block" : "none";
    $("v-hud-corner").textContent = CORNER_LABEL[previewCorner] || "右上角";
    $("v-hud-scale").textContent = Math.round(previewHudScale * 100) + "%";
  }

  function layoutNoticeMock() {
    const el = $("pv-notice");
    if (!el) return;
    const pos = $("f-notice-pos").value;
    el.style.top = pos === "top" ? "9%" : pos === "bottom" ? "auto" : "50%";
    el.style.bottom = pos === "bottom" ? "9%" : "auto";
    el.style.transformOrigin = pos === "top" ? "top center" : pos === "bottom" ? "bottom center" : "center center";
    const dy = pos === "top" ? "0" : pos === "bottom" ? "0" : "-50%";
    el.style.transform = "translate(-50%, " + dy + ") scale(" + previewNoticeScale + ")";
    $("v-notice-scale").textContent = Math.round(previewNoticeScale * 100) + "%";
  }

  // 在预览框里拖动角标，松手吸附到最近的角
  (function enableDrag() {
    const box = $("preview");
    const hud = $("pv-hud");
    if (!box || !hud) return;
    let dragging = false;

    hud.addEventListener("pointerdown", (e) => {
      dragging = true;
      hud.classList.add("dragging");
      hud.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    hud.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      const r = box.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      hud.style.left = Math.max(0, Math.min(r.width - 60, x - 40)) + "px";
      hud.style.top = Math.max(0, Math.min(r.height - 30, y - 16)) + "px";
      hud.style.right = "auto";
      hud.style.bottom = "auto";
    });

    hud.addEventListener("pointerup", (e) => {
      if (!dragging) return;
      dragging = false;
      hud.classList.remove("dragging");
      const r = box.getBoundingClientRect();
      const cx = e.clientX - r.left;
      const cy = e.clientY - r.top;
      previewCorner = (cy < r.height / 2 ? "t" : "b") + (cx < r.width / 2 ? "l" : "r");
      layoutHudMock();
    });
  })();

  $("f-hud").addEventListener("change", layoutHudMock);
  $("f-hud-scale").addEventListener("input", () => {
    previewHudScale = Number($("f-hud-scale").value) / 100;
    layoutHudMock();
  });
  $("f-notice-scale").addEventListener("input", () => {
    previewNoticeScale = Number($("f-notice-scale").value) / 100;
    layoutNoticeMock();
  });
  $("f-notice-pos").addEventListener("change", layoutNoticeMock);
  $("preview-notice").addEventListener("click", () => {
    const el = $("pv-notice");
    el.hidden = false;
    setTimeout(() => { el.hidden = true; }, 3000);
  });

  $("save-hud").addEventListener("click", async () => {
    setMsg($("hud-msg"), "保存中…");
    const result = await SG.STORE.saveRules({
      ...rules,
      hudEnabled: $("f-hud").checked,
      hudCorner: previewCorner,
      hudScale: previewHudScale,
      noticeEnabled: $("f-notice").checked,
      noticePos: $("f-notice-pos").value,
      noticeScale: previewNoticeScale,
      noticeSeconds: Number($("f-notice-sec").value) || 8,
      noticeText: $("f-notice-text").value.trim(),
    });
    rules = result.rules;
    await renderRecords();
    setMsg($("hud-msg"),
      result.errors.length
        ? "已保存，但有修正：" + result.errors.join("；")
        : "已保存：角标在" + (CORNER_LABEL[rules.hudCorner] || "右上角")
          + "，大小 " + Math.round((rules.hudScale || 1) * 100) + "%"
          + (rules.hudEnabled ? "" : "（已关闭）") + "。",
      result.errors.length ? "err" : "ok");
  });

  $("export").addEventListener("click", async () => {
    const all = await SG.STORE.getRecords();
    const csv = "\uFEFF" + SG.RECORDS.toCsv(all);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "游戏记录_" + todayKey() + ".csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    setMsg($("rec-msg"), "已导出 CSV，可用 Excel 打开。", "ok");
  });

  // ---------- 首次设置 ----------
  let pendingCode = "";
  $("s-go").addEventListener("click", async () => {
    const pw = $("s-pass").value;
    const pw2 = $("s-pass2").value;
    if (pw.length < 8) return setMsg($("s-msg"), "口令至少 8 位", "err");
    if (pw !== pw2) return setMsg($("s-msg"), "两次输入不一致", "err");
    pendingCode = SG.AUTH.generateRecoveryCode();
    $("s-code-text").textContent = pendingCode;
    $("s-code").hidden = false;
    $("s-msg").textContent = "";
  });

  $("s-copied").addEventListener("change", () => {
    $("s-save").disabled = !$("s-copied").checked;
  });

  $("s-save").addEventListener("click", async () => {
    const pw = $("s-pass").value;
    const record = {
      password: await SG.AUTH.createRecord(pw),
      recovery: await SG.AUTH.createRecord(SG.AUTH.normalizeRecovery(pendingCode)),
      createdAt: Date.now(),
    };
    await SG.STORE.saveAuth(record);
    await SG.STORE.saveAdmin(SG.AUTH.resetFailures());
    await openSession();
    $("s-pass").value = "";
    $("s-pass2").value = "";
    showPanel();
  });

  // ---------- 登录 ----------
  async function login() {
    const secret = $("g-pass").value.trim();
    if (!secret) return;
    const admin = await SG.STORE.getAdmin();
    if (SG.AUTH.isLocked(admin, Date.now())) {
      return setMsg($("g-msg"),
        `尝试次数过多，请 ${Math.ceil(SG.AUTH.lockRemaining(admin, Date.now()) / 60000)} 分钟后再试`,
        "err");
    }
    const auth = await SG.STORE.getAuth();
    let ok = await SG.AUTH.verify(secret, auth.password);
    if (!ok) ok = await SG.AUTH.verify(SG.AUTH.normalizeRecovery(secret), auth.recovery);

    if (!ok) {
      const next = SG.AUTH.registerFailure(admin, Date.now());
      await SG.STORE.saveAdmin(next);
      setMsg($("g-msg"), "口令不正确", "err");
      return;
    }
    await SG.STORE.saveAdmin(SG.AUTH.resetFailures());
    $("g-pass").value = "";
    await openSession();
    setMsg($("g-msg"), "");
    showPanel();
  }

  $("g-go").addEventListener("click", login);
  $("g-pass").addEventListener("keydown", (e) => { if (e.key === "Enter") login(); });

  // ---------- Tab 切换（Task 13：概览/网页识别/网页显示/记录与诊断/安全） ----------
  async function switchView(name) {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t.dataset.tab === name));
    document.querySelectorAll(".view").forEach((v) => (v.hidden = true));
    const target = $("view-" + name);
    if (target) target.hidden = false;
    if (name === "overview" || name === "records") await reload();
    if (name === "overview") await refreshSharedHeader();
    if (name === "security") {
      if ($("pw-code-box")) $("pw-code-box").hidden = true;
      setMsg($("pw-msg"), "");
    }
  }

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", async () => {
      if (tab.dataset.tab === "logout") {
        await closeSession();
        return showGate();
      }
      await switchView(tab.dataset.tab);
    });
  });

  /** 在线状态只决定控件可写性；所有写入 handler 还会再检查一次，不能只靠 disabled 属性。 */
  async function getSharedContext() {
    const data = await chrome.storage.local.get(["sg.policyCache", "sg.outbox", "sg.desktopLastOkAt"]);
    const policyCache = SG.POLICY_CACHE.deserialize(data["sg.policyCache"]);
    const outbox = data["sg.outbox"];
    const queueCount = outbox && Array.isArray(outbox.events) ? outbox.events.length : 0;
    const now = Date.now();
    const lastOkAt = Number(data["sg.desktopLastOkAt"] || 0);
    const online = Boolean(policyCache.snapshot) && queueCount === 0
      && lastOkAt > 0 && (now - lastOkAt) <= 90000;
    const stateName = online ? "connected" : (policyCache.snapshot ? "offline" : "unpaired");
    return { data, policyCache, queueCount, now, online, stateName };
  }

  async function getControlAccess() {
    const c = await getSharedContext();
    return SG.DASHBOARD_MODEL.controlAccess({ state: c.stateName, snapshot: c.policyCache.snapshot });
  }

  /** 概览顶部：策略来源、桌面 revision、同步时间、离线队列（全部只读） */
  async function refreshSharedHeader() {
    try {
      const context = await getSharedContext();
      const data = context.data;
      const policyCache = context.policyCache;
      const queueCount = context.queueCount;
      const now = context.now;
      const online = context.online;
      const connectionState = context.stateName;
      const M = SG.DASHBOARD_MODEL;
      const info = M.overviewInfo({
        state: connectionState, snapshot: policyCache.snapshot, now,
        savedAt: policyCache.savedAt, queueCount,
      });
      const set = (id, text) => { const el = $(id); if (el) el.textContent = text; };
      set("ov-source", info.source);
      set("ov-revision", info.revisionText);
      set("ov-sync-age", info.syncAge);
      set("ov-queue", info.queueText);
      const terms = M.quotaTerms({ mode: policyCache.snapshot ? policyCache.snapshot.mode : "daily" });
      set("ov-quota-term", terms.quotaLabel);
      const snapshot = policyCache.snapshot;
      const weekly = snapshot ? snapshot.mode === "weekly" : rules.quotaMode === "weekly";
      const usedMs = snapshot ? Number(snapshot.usedMs || 0) : Number(state.usedMs || 0);
      const quotaMs = snapshot ? Number(snapshot.quotaMinutes || 0) * 60000
        : Number((weekly ? rules.weeklyMinutes : rules.dailyMinutes) || 0) * 60000;
      const remainingMs = snapshot ? Number(snapshot.remainingMs || 0) : Math.max(0, quotaMs - usedMs);
      set("ov-usage", fmt(usedMs / 1000) + " / " + fmt(quotaMs / 1000));
      set("ov-left", fmt(remainingMs / 1000));
      const resetAt = new Date(now);
      resetAt.setHours(0, 0, 0, 0);
      if (weekly) {
        resetAt.setDate(resetAt.getDate() + ((8 - resetAt.getDay()) % 7 || 7));
      } else resetAt.setDate(resetAt.getDate() + 1);
      set("ov-reset", resetAt.toLocaleString("zh-CN", { hour12: false }));
      let overviewStatus = "正常";
      if (snapshot && snapshot.emergencyLocked) overviewStatus = "紧急锁定（桌面端）";
      else if (snapshot && snapshot.temporaryAllowUntilUtc && Date.parse(snapshot.temporaryAllowUntilUtc) > now)
        overviewStatus = "临时放行中（仍计时）";
      else if (state.current && state.current.domain) overviewStatus = "正在计时 · " + state.current.domain;
      else if (remainingMs <= 0) overviewStatus = "额度用完";
      else overviewStatus = "当前未检测到游戏标签";
      set("ov-status", overviewStatus);

      const perms = M.fieldPermissions({ state: connectionState, snapshot: policyCache.snapshot });
      const access = M.controlAccess({ state: connectionState, snapshot: policyCache.snapshot });
      const policySlot = $("desktop-policy-slot");
      if (policySlot) {
        policySlot.classList.toggle("readonly", access.desktopPolicyDisabled);
        policySlot.setAttribute("aria-disabled", access.desktopPolicyDisabled ? "true" : "false");
        policySlot.querySelectorAll("input,button,select,textarea").forEach((el) => {
          el.disabled = access.desktopPolicyDisabled;
        });
      }
      document.querySelectorAll(".quota-action").forEach((el) => {
        el.disabled = access.localQuotaActionsDisabled;
      });
      document.querySelectorAll(".local-emergency").forEach((el) => {
        el.disabled = access.localEmergencyDisabled;
      });
      const scopeNote = $("ov-scope-note");
      if (scopeNote) {
        const ro = perms.dailyMinutes === "readonly";
        scopeNote.textContent = ro
          ? "桌面端在线：桌面策略由桌面端统一决定；下方本地规则在线时不生效，仅供断线时本浏览器兜底。网页识别/显示设置仍可修改。"
          : "桌面端离线/未配对：下方开放时段与额度仅对本浏览器生效，桌面端不受影响。";
      }
      const lockScope = $("lock-scope");
      if (lockScope) {
        lockScope.textContent = M.localEmergencyAttempt({ state, snapshot: policyCache.snapshot }).message;
      }
      const diag = $("ov-diagnose");
      if (diag) {
        diag.hidden = true;
        diag.textContent = "";
      }
    } catch (_) {}
  }

  boot();
})();
