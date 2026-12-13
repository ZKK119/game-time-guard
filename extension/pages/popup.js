(() => {
  const $ = (id) => document.getElementById(id);
  const setText = (id, text) => { const el = $(id); if (el) el.textContent = text; };

  function fmt(ms) {
    const s = Math.max(0, Math.round(Number(ms || 0) / 1000));
    if (s < 60) return `${s} 秒`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} 分 ${s % 60} 秒`;
    const h = Math.floor(m / 60);
    return `${h} 小时 ${m % 60} 分`;
  }

  /** 周一 0 点（自然周），与桌面端 Quota.WeekStart 同口径 */
  function weekStart(now) {
    const d = new Date(now);
    const delta = (d.getDay() + 6) % 7;
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - delta);
    return start;
  }

  function resetText(weekly, now) {
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, "0");
    if (weekly) {
      const next = weekStart(now);
      next.setDate(next.getDate() + 7);
      return `周一 ${next.getMonth() + 1}月${next.getDate()}日 00:00 重置本周额度`;
    }
    return `明天 ${pad(d.getMonth() + 1)}月${pad(d.getDate() + 1)}日 00:00 重置今日额度`;
  }

  function showVersion() {
    try { setText("ver", "v" + chrome.runtime.getManifest().version); } catch (_) {}
  }

  function todayKey(now) {
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /** 策略来源文案：在线=桌面权威；离线=缓存快照；无缓存=本地规则。均不得含糊成"已连接" */
  function sourceView(cache, online) {
    const effective = SG.POLICY_CACHE.effective(cache, online ? cache.snapshot : null);
    if (effective.source === "desktop") {
      return { text: "策略来源：桌面端（唯一权威）", cls: "" };
    }
    if (effective.source === "desktop-cached") {
      return { text: "本浏览器离线模式 · 使用桌面端最后策略快照（仅本浏览器生效）", cls: "offline" };
    }
    return { text: "本浏览器离线模式 · 未连过桌面端，仅用本地规则（仅本浏览器生效）", cls: "offline" };
  }

  async function init() {
    showVersion();
    const store = chrome.storage.local;
    const data = await store.get([
      "sg.rules", "sg.state", "sg.records", "sg.policyCache",
      "sg.outbox", "sg.workSessions", "swStartedAt", "swTickAt", "sg.desktopLastOkAt",
    ]);
    const rules = data["sg.rules"] || {};
    const now = Date.now();
    let state = data["sg.state"] || {};
    if (state.date !== todayKey(now)) {
      state = { usedMs: 0, bonusMs: 0, current: null };
    }
    const cache = SG.POLICY_CACHE.deserialize(data["sg.policyCache"]);
    const snapshot = cache.snapshot;
    const outbox = data["sg.outbox"];
    const queueCount = outbox && Array.isArray(outbox.events) ? outbox.events.length : 0;

    // 在线判定必须依据后台真实联系结果，不能靠"有缓存"（缓存恰恰是离线兜底用的）。
    // 后台每 tick 拉到桌面策略就写 sg.desktopLastOkAt；超过 90 秒未更新即视为离线。
    const lastOkAt = Number(data["sg.desktopLastOkAt"] || 0);
    const FRESH_MS = 90000;
    const online = Boolean(snapshot) && queueCount === 0
      && lastOkAt > 0 && (now - lastOkAt) <= FRESH_MS;
    const src = sourceView(cache, online);
    const srcEl = $("source");
    if (srcEl) { srcEl.textContent = src.text; srcEl.className = "source " + src.cls; }

    // ---- 额度口径：有桌面快照就用桌面，否则本地规则 ----
    let weekly, quotaMs, usedMs, remainingMs;
    if (snapshot) {
      weekly = snapshot.mode === "weekly";
      quotaMs = Math.max(0, Number(snapshot.quotaMinutes || 0) * 60000);
      usedMs = Math.max(0, Number(snapshot.usedMs || 0));
      remainingMs = Math.max(0, Number(snapshot.remainingMs || 0));
    } else {
      weekly = rules.quotaMode === "weekly";
      const localUsed = Math.max(0, Number(state.usedMs || 0));
      quotaMs = Math.max(0, (weekly ? Number(rules.weeklyMinutes || 0) : Number(rules.dailyMinutes || 0)) * 60000)
        + Number(state.bonusMs || 0);
      usedMs = localUsed;
      remainingMs = Math.max(0, quotaMs - localUsed);
    }

    setText("period", weekly ? "本周已用" : "今日已用");
    setText("used", fmt(usedMs));
    setText("quota", fmt(quotaMs));
    setText("left", fmt(remainingMs));
    setText("reset", resetText(weekly, now));

    const fill = $("fill");
    if (fill) {
      const usedRatio = quotaMs > 0 ? Math.min(100, (usedMs / quotaMs) * 100) : (
        usedMs > 0 ? 100 : 0
      );
      fill.style.width = `${usedRatio}%`;
      fill.className = remainingMs <= 0 ? "danger" : (usedRatio >= 80 ? "warn" : "");
    }

    // ---- 当前页面状态 ----
    let pageText = "非游戏页面（不在计时）";
    if (state.current && state.current.domain) {
      pageText = `正在计时 · ${state.current.domain}`;
    }
    setText("page", pageText);

    // ---- 状态：紧急锁定 / 临时放行 / 额度 ----
    let status = "正常";
    let statusCls = "";
    if (snapshot && snapshot.emergencyLocked) {
      status = "紧急锁定（需家长在桌面端解除）";
      statusCls = "locked";
    } else if (snapshot && snapshot.temporaryAllowUntilUtc) {
      const until = Date.parse(snapshot.temporaryAllowUntilUtc);
      if (Number.isFinite(until) && until > now) {
        const mins = Math.max(0, Math.ceil((until - now) / 60000));
        status = `临时放行中（剩余 ${mins} 分钟，仍在计时）`;
      } else {
        status = remainingMs <= 0 ? "额度用完" : "正常";
      }
    } else if (!snapshot && state.emergencyPaused) {
      status = "本浏览器已暂停（仅本浏览器）";
      statusCls = "locked";
    } else if (remainingMs <= 0) {
      status = "额度用完";
    }
    const statusEl = $("status");
    if (statusEl) {
      statusEl.textContent = status;
      statusEl.className = "v";
    }
    if (statusCls && srcEl) srcEl.classList.add(statusCls);

    // ---- 今日记录 / 诊断 ----
    const hostsEl = $("hosts");
    if (hostsEl && SG.RECORDS) {
      const view = SG.RECORDS.dayView(data["sg.records"] || {}, state, now);
      const top = SG.RECORDS.topHosts(view, 3);
      hostsEl.textContent = top.length
        ? "主要网页：" + top.map((t) => t.host + " " + SG.RECORDS.fmtDuration(t.ms)).join("、")
        : "今天还没有游戏记录";
    }
    const beatEl = $("beat");
    if (beatEl) {
      const tick = Number(state.lastTickAt || 0);
      let text = tick ? "后台心跳：" + new Date(tick).toLocaleTimeString() : "后台心跳：从未运行";
      if (queueCount > 0) text += ` · 离线待同步 ${queueCount} 条`;
      beatEl.textContent = text;
    }
    const swEl = $("sw");
    if (swEl) {
      const boot = Number(data.swStartedAt || 0);
      const lastTick = Number(data.swTickAt || 0);
      swEl.textContent = boot
        ? `后台启动 ${new Date(boot).toLocaleTimeString()} · 最近判定 ${lastTick ? new Date(lastTick).toLocaleTimeString() : "无"}`
        : "后台启动：从未";
    }
  }

  const openBtn = $("open");
  if (openBtn) {
    openBtn.addEventListener("click", () => {
      chrome.tabs.create({ url: chrome.runtime.getURL("pages/dashboard.html") });
      window.close();
    });
  }

  init().catch(() => {
    setText("source", "读取状态失败，请打开家长设置查看");
  });
})();
