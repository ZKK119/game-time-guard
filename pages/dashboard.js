(() => {
  const $ = (id) => document.getElementById(id);
  const DAYS = [["mon", "周一"], ["tue", "周二"], ["wed", "周三"], ["thu", "周四"],
                ["fri", "周五"], ["sat", "周六"], ["sun", "周日"]];
  const SESSION_KEY = "adminSession";
  const SESSION_MS = 10 * 60000;

  let rules = null;
  let state = null;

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
    renderRules();
    renderToday();
    renderLists();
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

  // ---------- 今日 ----------
  function renderToday() {
    const quotaMs = Math.max(0, Number(rules.dailyMinutes || 0) * 60000
                              + Number(state.bonusMs || 0));
    const usedMs = Number(state.usedMs || 0);
    $("t-used").textContent = fmt(usedMs / 1000);
    $("t-quota").textContent = fmt(quotaMs / 1000);
    $("t-left").textContent = fmt((quotaMs - usedMs) / 1000);
    $("pause").textContent = state.emergencyPaused
      ? "解除紧急暂停" : "立即暂停所有游戏";
  }

  async function addBonus(minutes) {
    state.bonusMs = Number(state.bonusMs || 0) + minutes * 60000;
    await SG.STORE.saveState(state);
    renderToday();
    setMsg($("today-msg"), `已追加 ${minutes} 分钟额度。`, "ok");
  }

  $("add15").addEventListener("click", () => addBonus(15));
  $("add30").addEventListener("click", () => addBonus(30));

  $("reset").addEventListener("click", async () => {
    state.usedMs = 0;
    state.bonusMs = 0;
    await SG.STORE.saveState(state);
    renderToday();
    setMsg($("today-msg"), "今日已用时长已清零。", "ok");
  });

  $("pause").addEventListener("click", async () => {
    state.emergencyPaused = !state.emergencyPaused;
    await SG.STORE.saveState(state);
    renderToday();
    setMsg($("today-msg"),
      state.emergencyPaused ? "已暂停所有游戏。" : "已解除紧急暂停。", "ok");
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

  // ---------- Tab 切换 ----------
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", async () => {
      if (tab.dataset.tab === "logout") {
        await closeSession();
        return showGate();
      }
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("on"));
      tab.classList.add("on");
      document.querySelectorAll(".view").forEach((v) => (v.hidden = true));
      $("view-" + tab.dataset.tab).hidden = false;
      if (tab.dataset.tab === "today") await reload();
    });
  });

  boot();
})();
