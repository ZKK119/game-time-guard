(() => {
  const $ = (id) => document.getElementById(id);
  const SESSION_KEY = "adminSession";
  const SESSION_MS = 10 * 60000;

  const gateEl = $("gate");
  const panelEl = $("panel");
  const hintEl = $("hint");
  const msgEl = $("msg");
  const gateMsg = $("gate-msg");

  function setMsg(el, text, kind) {
    el.textContent = text || "";
    el.className = "msg" + (kind ? " " + kind : "");
  }

  // ---------- 会话（内存态，10 分钟） ----------
  async function getSession() {
    try {
      const data = await chrome.storage.session.get([SESSION_KEY]);
      const s = data[SESSION_KEY];
      if (s && s.exp && Date.now() < s.exp) return s;
    } catch (_) {}
    return null;
  }

  async function openSession() {
    const s = { exp: Date.now() + SESSION_MS };
    try { await chrome.storage.session.set({ [SESSION_KEY]: s }); } catch (_) {}
    return s;
  }

  async function closeSession() {
    try { await chrome.storage.session.remove([SESSION_KEY]); } catch (_) {}
  }

  // ---------- 与守护通信 ----------
  function ask(payload) {
    return chrome.runtime.sendMessage(payload).then(
      (r) => r || { ok: false, reason: "no-reply" },
      () => ({ ok: false, reason: "no-reply" }),
    );
  }

  async function login(secret) {
    const r = await ask({ type: "admin-login", secret });
    if (r.ok) return { ok: true };
    return { ok: false, reason: r.reason || "bad-secret" };
  }

  async function adminRequest(op, payload) {
    const r = await ask({ type: "admin-request", op, payload: payload || {} });
    if (!r.ok) {
      const why = r.reason || (r.data && r.data.errors && r.data.errors.join("；"));
      return { ok: false, error: why || "操作失败" };
    }
    return { ok: true, data: r.data };
  }

  // ---------- 渲染 ----------
  function minutes(seconds) {
    return (Math.round(Number(seconds || 0) / 6) / 10).toFixed(1);
  }

  function render(cfg) {
    $("s-used").textContent = minutes(cfg.playSeconds) + " 分钟";
    $("s-quota").textContent = minutes(cfg.quotaSeconds) + " 分钟";
    const left = Math.max(0, Number(cfg.quotaSeconds || 0) - Number(cfg.playSeconds || 0));
    $("s-left").textContent = minutes(left) + " 分钟";

    $("f-mode").value = cfg.mode || "enforce";
    $("f-blockMode").value = cfg.blockMode || "page";
    $("f-daily").value = cfg.dailyGameMinutes ?? 60;
    $("f-pass").value = cfg.passMinutes ?? 30;
    $("f-score").value = cfg.scoreThreshold ?? 40;
    $("f-games").value = (cfg.games || []).join("\n");
    $("f-allow").value = (cfg.allow || []).join("\n");
  }

  async function refresh() {
    const r = await adminRequest("getConfig");
    if (!r.ok) {
      setMsg(msgEl, "读取设置失败：" + r.error, "err");
      return null;
    }
    render(r.data);
    return r.data;
  }

  function showPanel() {
    gateEl.hidden = true;
    panelEl.hidden = false;
    hintEl.textContent = "已登录 · 10 分钟";
    hintEl.className = "state ok";
  }

  function showGate() {
    gateEl.hidden = false;
    panelEl.hidden = true;
    hintEl.textContent = "未登录";
    hintEl.className = "state";
    $("secret").value = "";
    $("secret").focus();
  }

  // ---------- 事件 ----------
  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const secret = $("secret").value.trim();
    if (!secret) return;
    setMsg(gateMsg, "验证中…");
    $("login-btn").disabled = true;
    try {
      const r = await login(secret);
      if (!r.ok) {
        setMsg(gateMsg,
          r.reason === "daemon-down" ? "本机守护没运行，请先打开浏览器/扩展"
          : r.reason === "too-many-attempts" ? "尝试次数过多，稍后再试"
          : "口令不正确", "err");
        return;
      }
      setMsg(gateMsg, "");
      await openSession();
      showPanel();
      await refresh();
    } finally {
      $("login-btn").disabled = false;
    }
  });

  $("save-settings").addEventListener("click", async () => {
    const patch = {
      mode: $("f-mode").value,
      blockMode: $("f-blockMode").value,
      dailyGameMinutes: Number($("f-daily").value),
      passMinutes: Number($("f-pass").value),
      scoreThreshold: Number($("f-score").value),
    };
    setMsg(msgEl, "保存中…");
    const r = await adminRequest("setConfig", { patch });
    if (!r.ok) return setMsg(msgEl, "保存失败：" + r.error, "err");
    render(r.data);
    setMsg(msgEl, "设置已保存并生效（守护已热加载）。", "ok");
  });

  async function saveDomains(kind, textareaId) {
    const list = $(textareaId).value.split("\n").map((s) => s.trim()).filter(Boolean);
    setMsg(msgEl, "保存名单中…");
    const r = await adminRequest("setDomains", { kind, domains: list });
    if (!r.ok) return setMsg(msgEl, "保存失败：" + r.error, "err");
    render(r.data);
    const ignored = r.data.ignored || [];
    setMsg(msgEl,
      ignored.length
        ? `已保存。以下格式无效被忽略：${ignored.join("、")}`
        : "名单已保存并生效。",
      ignored.length ? "err" : "ok");
  }

  $("save-games").addEventListener("click", () => saveDomains("game", "f-games"));
  $("save-allow").addEventListener("click", () => saveDomains("allow", "f-allow"));

  $("reset").addEventListener("click", async () => {
    if (!confirm("清空今天已用的游戏时长？额度会恢复到设置值。")) return;
    setMsg(msgEl, "处理中…");
    const r = await adminRequest("resetToday");
    if (!r.ok) return setMsg(msgEl, "失败：" + r.error, "err");
    render(r.data);
    setMsg(msgEl, "今日已用时长已清零。", "ok");
  });

  $("logout").addEventListener("click", async () => {
    await closeSession();
    showGate();
  });

  // ---------- 启动 ----------
  (async () => {
    const session = await getSession();
    if (session) {
      showPanel();
      const cfg = await refresh();
      if (!cfg) showGate();
    } else {
      showGate();
    }
  })();
})();
