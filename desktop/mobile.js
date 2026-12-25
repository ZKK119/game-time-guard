(function (global) {
  "use strict";

  var SG = global.SG = global.SG || {};

  var DAYS = [
    { key: "mon", label: "周一" },
    { key: "tue", label: "周二" },
    { key: "wed", label: "周三" },
    { key: "thu", label: "周四" },
    { key: "fri", label: "周五" },
    { key: "sat", label: "周六" },
    { key: "sun", label: "周日" }
  ];

  var POLL_VISIBLE_MS = 5000;
  var POLL_HIDDEN_MS = 30000;
  var COMMAND_POLL_MS = 1500;
  var COMMAND_DEADLINE_MS = 45000;

  function pad2(n) { return String(n).padStart(2, "0"); }

  function nonEmptyText(value) {
    return typeof value === "string" && value.trim().length > 0 ? value : null;
  }

  function textOrDash(value) {
    if (value === null || value === undefined) return "—";
    if (typeof value === "number") return isFinite(value) ? String(value) : "—";
    if (typeof value !== "string") return "—";
    return value.trim().length > 0 ? value : "—";
  }

  function isFiniteNumber(value) {
    return typeof value === "number" && isFinite(value);
  }

  function formatDuration(ms) {
    if (!isFiniteNumber(ms) || ms < 0) return "—";
    var totalSeconds = Math.floor(ms / 1000);
    if (totalSeconds < 60) return totalSeconds + " 秒";
    var totalMinutes = Math.floor(totalSeconds / 60);
    var seconds = totalSeconds % 60;
    if (totalMinutes < 60) {
      return seconds > 0 ? totalMinutes + " 分钟 " + seconds + " 秒" : totalMinutes + " 分钟";
    }
    var hours = Math.floor(totalMinutes / 60);
    var minutes = totalMinutes % 60;
    return minutes > 0 ? hours + " 小时 " + minutes + " 分钟" : hours + " 小时";
  }

  function formatMinutes(minutes) {
    if (!isFiniteNumber(minutes) || minutes < 0) return "—";
    return minutes + " 分钟";
  }

  function parseDate(iso) {
    if (typeof iso !== "string" || iso.trim().length === 0) return null;
    var date = new Date(iso);
    return isFinite(date.getTime()) ? date : null;
  }

  function formatClock(iso) {
    var date = parseDate(iso);
    if (!date) return "—";
    return pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  }

  function formatLocalDateTime(iso) {
    var date = parseDate(iso);
    if (!date) return "—";
    return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate()) +
      " " + pad2(date.getHours()) + ":" + pad2(date.getMinutes());
  }

  function relativeAge(iso, nowMs) {
    var date = parseDate(iso);
    if (!date) return "—";
    var diff = Math.max(0, Number(nowMs) - date.getTime());
    if (!isFinite(diff)) return "—";
    var seconds = Math.floor(diff / 1000);
    if (seconds < 60) return seconds + " 秒前";
    var minutes = Math.floor(seconds / 60);
    if (minutes < 60) return minutes + " 分钟前";
    var hours = Math.floor(minutes / 60);
    return hours + " 小时前";
  }

  function parseWindowTime(text) {
    if (typeof text !== "string") return null;
    var m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
    if (!m) return null;
    var h = Number(m[1]);
    var min = Number(m[2]);
    if (min > 59) return null;
    if (h > 24) return null;
    if (h === 24 && min !== 0) return null;
    var total = h * 60 + min;
    return total >= 0 && total <= 1440 ? total : null;
  }

  function formatWindowTime(minutes) {
    if (!isFiniteNumber(minutes) || minutes < 0 || minutes > 1440 || Math.floor(minutes) !== minutes) return "—";
    var h = Math.floor(minutes / 60);
    var m = minutes % 60;
    return pad2(h) + ":" + pad2(m);
  }

  function parseStrictInt(value) {
    if (typeof value === "number") {
      return isFinite(value) && Math.floor(value) === value ? value : null;
    }
    if (typeof value === "string") {
      var s = value.trim();
      if (!/^\d+$/.test(s)) return null;
      return Number(s);
    }
    return null;
  }

  function buildPolicyPayload(input) {
    var source = input || {};
    var revision = parseStrictInt(source.revision);
    if (revision === null || revision < 0) return { ok: false, error: "策略版本无效，请刷新后重试。" };
    var mode = source.mode;
    if (mode !== "daily" && mode !== "weekly") return { ok: false, error: "额度模式无效，请选择每日或每周。" };
    var daily = parseStrictInt(source.dailyMinutes);
    if (daily === null || daily < 0 || daily > 720) return { ok: false, error: "每日额度无效，请填写 0–720 的整数分钟。" };
    var weekly = parseStrictInt(source.weeklyMinutes);
    if (weekly === null || weekly < 0 || weekly > 10080) return { ok: false, error: "每周额度无效，请填写 0–10080 的整数分钟。" };

    var rows = source.rows;
    if (!Array.isArray(rows)) return { ok: false, error: "开放时段数据无效。" };
    var byDay = {};
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      if (row && typeof row.day === "string") byDay[row.day] = row;
    }
    var windows = {};
    for (var d = 0; d < DAYS.length; d++) {
      var day = DAYS[d];
      var item = byDay[day.key];
      if (!item) return { ok: false, error: day.label + "的开放时段缺失。" };
      if (!item.enabled) {
        windows[day.key] = null;
        continue;
      }
      var start = parseWindowTime(String(item.start === undefined || item.start === null ? "" : item.start));
      var end = parseWindowTime(String(item.end === undefined || item.end === null ? "" : item.end));
      if (start === null || end === null) {
        return { ok: false, error: day.label + "的时间格式应为 HH:MM（例如 08:00，结束可填 24:00）。" };
      }
      if (start > 1439) return { ok: false, error: day.label + "的开始时间必须在 00:00–23:59 之间。" };
      if (end < 1) return { ok: false, error: day.label + "的结束时间必须晚于开始时间。" };
      if (end <= start) return { ok: false, error: day.label + "的结束时间必须晚于开始时间。" };
      windows[day.key] = { start: start, end: end };
    }
    return {
      ok: true,
      payload: {
        revision: revision,
        mode: mode,
        dailyMinutes: daily,
        weeklyMinutes: weekly,
        windows: windows
      }
    };
  }

  function pollDelay(hidden) {
    return hidden ? POLL_HIDDEN_MS : POLL_VISIBLE_MS;
  }

  function commandErrorText(code) {
    if (code === "extension-offline") return "浏览器扩展未连接";
    if (code === "tab-not-found" || code === "tab-closed") return "网页标签已关闭或不存在";
    if (code === "page-changed" || code === "url-changed" || code === "target-changed" || code === "identity-mismatch") {
      return "网页页面已变化";
    }
    if (code === "permission-denied" || code === "access-denied") return "权限不足";
    if (code === "command-not-found") return "关闭请求不存在或已过期";
    return errorMessage(code, 0);
  }

  function commandResult(res) {
    var data = res || {};
    var state = data.state;
    if (state === "completed") {
      return { done: true, ok: true, text: "已关闭网页游戏标签" };
    }
    if (state === "failed") {
      return { done: true, ok: false, text: "关闭失败：" + commandErrorText(data.error) };
    }
    if (state === "expired") {
      return { done: true, ok: false, text: "关闭请求已过期：浏览器扩展未在有效期内响应，标签可能已关闭或页面已变化。" };
    }
    if (state === "pending" || state === undefined || state === null) {
      return { done: false, ok: false, text: "正在等待浏览器扩展执行关闭…" };
    }
    return { done: true, ok: false, text: "关闭失败：桌面端返回了未知结果（" + textOrDash(state) + "）。" };
  }

  function errorMessage(code, status) {
    switch (code) {
      case "network":
        return "网络连接失败：请确认手机与电脑仍在同一局域网，且桌面端服务正在运行。";
      case "session-required":
        return "登录已过期或尚未登录，请重新输入家长口令。";
      case "bad-password-or-rate-limited":
        return "家长口令错误或尝试次数过多，请稍后重试。";
      case "revision-conflict":
        return "策略已被其他设备更新，请刷新后重试。";
      case "confirmation-expired":
        return "确认已过期，请重新发起操作。";
      case "confirmation-required":
        return "需要明确确认后才能操作。";
      case "target-not-found":
        return "目标已退出或不存在，已刷新当前状态。";
      case "process-close-unavailable":
        return "无法结束该程序：权限不足或进程已退出。";
      case "permission-denied":
      case "access-denied":
        return "权限不足，无法完成操作。";
      case "invalid-mode":
      case "invalid-window":
      case "invalid-windows":
      case "invalid-day":
      case "invalid-body":
        return "策略数据无效，请检查额度与开放时段。";
      case "missing-command":
      case "bad-login-response":
      case "invalid-response":
        return "桌面端响应异常，请刷新后重试。";
      case "extension-offline":
        return "浏览器扩展未连接，未能关闭网页标签。";
      case "tab-not-found":
      case "tab-closed":
        return "网页标签已关闭或不存在。";
      case "page-changed":
      case "url-changed":
      case "target-changed":
      case "identity-mismatch":
        return "网页页面已变化，未关闭标签。";
      case "command-not-found":
        return "关闭请求不存在或已过期。";
      default:
        if (status === 401) return "登录已过期或尚未登录，请重新输入家长口令。";
        if (status >= 500) return "桌面端暂时无法处理请求，请稍后重试。";
        return "操作失败（" + textOrDash(code || (status ? String(status) : null)) + "）。";
    }
  }

  function todayView(today) {
    var data = today || {};
    var usedText = formatDuration(data.usedMs);
    var dateText = textOrDash(data.date);
    var rows = [];
    var byTarget = data.byTarget;
    if (byTarget && typeof byTarget === "object" && !Array.isArray(byTarget)) {
      var keys = Object.keys(byTarget);
      keys.sort(function (a, b) {
        var av = byTarget[a], bv = byTarget[b];
        var an = isFiniteNumber(av) ? av : -1;
        var bn = isFiniteNumber(bv) ? bv : -1;
        if (an === bn) return a < b ? -1 : (a > b ? 1 : 0);
        return bn - an;
      });
      for (var i = 0; i < keys.length; i++) {
        rows.push({ source: keys[i], ms: byTarget[keys[i]], text: formatDuration(byTarget[keys[i]]) });
      }
    }
    return { usedText: usedText, dateText: dateText, rows: rows };
  }

  function targetView(target) {
    var t = target || {};
    var isDesktop = t.type === "desktop";
    var isWeb = t.type === "web";
    var kindLabel = isDesktop ? "桌面程序" : (isWeb ? "网页标签" : "目标");
    var title = nonEmptyText(t.name);
    if (!title && isWeb) title = nonEmptyText(t.host);
    if (!title) title = "—";
    var lines = [];
    if (isDesktop) {
      lines.push("详情：" + textOrDash(t.detail));
    } else if (isWeb) {
      lines.push("浏览器：" + textOrDash(t.browser));
      lines.push("站点：" + textOrDash(t.host));
    } else {
      lines.push("详情：" + textOrDash(t.detail));
    }
    var usedText = formatDuration(t.usedMs);
    var closeLabel = isDesktop ? "关闭此程序" : (isWeb ? "关闭此网页标签" : "关闭");
    return {
      id: t.id,
      type: t.type,
      isDesktop: isDesktop,
      isWeb: isWeb,
      kindLabel: kindLabel,
      title: title,
      lines: lines,
      usedText: usedText,
      hasUsed: isFiniteNumber(t.usedMs) && t.usedMs >= 0,
      lastSeenUtc: t.lastSeenUtc,
      closeLabel: closeLabel
    };
  }

  function makeError(status, code) {
    var c = code || ("http-" + status);
    var err = new Error(c);
    err.status = status;
    err.code = c;
    err.userMessage = errorMessage(c, status);
    return err;
  }

  function createApp(options) {
    var opts = options || {};
    var doc = opts.document || (typeof document !== "undefined" ? document : null);
    if (!doc) throw new Error("mobile page requires document");
    var fetchImpl = opts.fetch || (typeof global.fetch === "function" ? global.fetch.bind(global) : null);
    var setT = opts.setTimeout || (typeof setTimeout === "function" ? setTimeout : null);
    var clearT = opts.clearTimeout || (typeof clearTimeout === "function" ? clearTimeout : null);
    var nowFn = opts.now || function () { return Date.now(); };
    var pollVisibleMs = isFiniteNumber(opts.pollVisibleMs) ? opts.pollVisibleMs : POLL_VISIBLE_MS;
    var pollHiddenMs = isFiniteNumber(opts.pollHiddenMs) ? opts.pollHiddenMs : POLL_HIDDEN_MS;
    var commandPollMs = isFiniteNumber(opts.commandPollMs) ? opts.commandPollMs : COMMAND_POLL_MS;
    var commandDeadlineMs = isFiniteNumber(opts.commandDeadlineMs) ? opts.commandDeadlineMs : COMMAND_DEADLINE_MS;

    function byId(id) { return doc.getElementById(id); }
    var els = {
      loginView: byId("login-view"),
      loginForm: byId("login-form"),
      password: byId("password"),
      loginBtn: byId("login-btn"),
      loginMsg: byId("login-msg"),
      dashboard: byId("dashboard-view"),
      logoutBtn: byId("logout-btn"),
      connStatus: byId("conn-status"),
      revisionBadge: byId("revision-badge"),
      globalMsg: byId("global-msg"),
      lockBanner: byId("lock-banner"),
      stateMode: byId("state-mode"),
      stateUsed: byId("state-used"),
      stateQuota: byId("state-quota"),
      stateRemaining: byId("state-remaining"),
      allowInfo: byId("allow-info"),
      targetsList: byId("targets-list"),
      emptyTargets: byId("empty-targets"),
      targetsCount: byId("targets-count"),
      todayUsed: byId("today-used"),
      todayDate: byId("today-date"),
      todayByTarget: byId("today-by-target"),
      allowBtn: byId("allow-btn"),
      lockBtn: byId("lock-btn"),
      policyForm: byId("policy-form"),
      policyMode: byId("policy-mode"),
      policyDaily: byId("policy-daily"),
      policyWeekly: byId("policy-weekly"),
      policySave: byId("policy-save"),
      policyMsg: byId("policy-msg"),
      backdrop: byId("confirm-backdrop"),
      confirmTitle: byId("confirm-title"),
      confirmBody: byId("confirm-body"),
      confirmWarning: byId("confirm-warning"),
      confirmStatus: byId("confirm-status"),
      confirmOk: byId("confirm-ok"),
      confirmCancel: byId("confirm-cancel")
    };

    function on(el, type, fn) {
      if (el && typeof el.addEventListener === "function") el.addEventListener(type, fn);
    }
    function setText(el, text) {
      if (el) el.textContent = text === undefined || text === null ? "" : String(text);
    }
    function createEl(tag, className, text) {
      var node = doc.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    }

    var csrf = "";
    var loggedIn = false;
    var state = null;
    var today = null;
    var epoch = 0;
    var timer = null;
    var inFlight = false;
    var policyDirty = false;
    var loginBusy = false;
    var logoutBusy = false;
    var allowBusy = false;
    var policyBusy = false;
    var preparing = false;
    var modal = null;
    var modalToken = 0;

    function isHidden() {
      return !!doc.hidden;
    }

    function currentPollDelay() {
      return isHidden() ? pollHiddenMs : pollVisibleMs;
    }

    function delay(ms) {
      return new Promise(function (resolve) { setT(resolve, ms); });
    }

    function setConnection(text, kind) {
      setText(els.connStatus, text);
      if (els.connStatus) els.connStatus.className = "conn" + (kind ? " " + kind : "");
    }

    function setLoginMsg(text, kind) {
      setText(els.loginMsg, text);
      if (els.loginMsg) els.loginMsg.className = "msg" + (kind ? " " + kind : "");
    }

    function setGlobal(text, kind) {
      if (!els.globalMsg) return;
      if (!text) {
        els.globalMsg.hidden = true;
        els.globalMsg.textContent = "";
        return;
      }
      els.globalMsg.hidden = false;
      els.globalMsg.textContent = text;
      els.globalMsg.className = "msg global-msg" + (kind ? " " + kind : "");
    }

    function showGlobal(text, kind) { setGlobal(text, kind); }

    function setPolicyMsg(text, kind) {
      setText(els.policyMsg, text);
      if (els.policyMsg) els.policyMsg.className = "msg" + (kind ? " " + kind : "");
    }

    function setModalStatus(text, kind) {
      setText(els.confirmStatus, text);
      if (els.confirmStatus) els.confirmStatus.className = "msg" + (kind ? " " + kind : "");
    }

    function showLoginView() {
      if (els.loginView) els.loginView.hidden = false;
      if (els.dashboard) els.dashboard.hidden = true;
      if (els.logoutBtn) els.logoutBtn.hidden = true;
      if (els.revisionBadge) els.revisionBadge.hidden = true;
    }

    function showDashboardView() {
      if (els.loginView) els.loginView.hidden = true;
      if (els.dashboard) els.dashboard.hidden = false;
      if (els.logoutBtn) els.logoutBtn.hidden = false;
    }

    function stopPolling() {
      if (timer !== null && clearT) {
        clearT(timer);
        timer = null;
      } else if (timer !== null) {
        timer = null;
      }
    }

    function schedule(ms) {
      stopPolling();
      timer = setT(function () {
        timer = null;
        pollOnce();
      }, ms);
    }

    async function api(path, requestOptions) {
      var o = requestOptions || {};
      var method = o.method || "GET";
      var headers = {};
      var body;
      if (method !== "GET") {
        headers["Content-Type"] = "application/json";
        if (!o.noCsrf) {
          if (!csrf) {
            expireSession(errorMessage("session-required", 401));
            throw makeError(401, "session-required");
          }
          headers["X-SG-CSRF"] = csrf;
        }
        body = JSON.stringify(o.body === undefined ? {} : o.body);
      }
      if (!fetchImpl) throw makeError(0, "network");
      var res;
      try {
        res = await fetchImpl(path, {
          method: method,
          headers: headers,
          body: body,
          credentials: "same-origin",
          cache: "no-store"
        });
      } catch (networkError) {
        throw makeError(0, "network");
      }
      var text = res && res.status === 204 ? "" : await res.text();
      var data = null;
      if (text) {
        try { data = JSON.parse(text); } catch (parseError) { data = null; }
      }
      if (res.status === 401) {
        var code401 = (data && data.error) || "session-required";
        if (path !== "/mobile/login") expireSession(errorMessage("session-required", 401));
        throw makeError(401, code401);
      }
      if (!res.ok) {
        throw makeError(res.status, (data && data.error) || ("http-" + res.status));
      }
      return data === null || data === undefined ? {} : data;
    }

    function expireSession(message) {
      epoch++;
      csrf = "";
      loggedIn = false;
      stopPolling();
      modalToken++;
      modal = null;
      if (els.backdrop) els.backdrop.hidden = true;
      state = null;
      today = null;
      policyDirty = false;
      if (els.password) els.password.value = "";
      showLoginView();
      setConnection("未登录", "");
      setLoginMsg(message || errorMessage("session-required", 401), "err");
      setGlobal("", "");
    }

    function fillPolicyForm(s) {
      if (!s) return;
      if (els.policyMode) {
        els.policyMode.value = s.mode === "daily" || s.mode === "weekly" ? s.mode : "";
      }
      if (els.policyDaily) {
        els.policyDaily.value = isFiniteNumber(s.dailyMinutes) ? String(s.dailyMinutes) : "";
      }
      if (els.policyWeekly) {
        els.policyWeekly.value = isFiniteNumber(s.weeklyMinutes) ? String(s.weeklyMinutes) : "";
      }
      if (s.windows && typeof s.windows === "object") {
        for (var i = 0; i < DAYS.length; i++) {
          var day = DAYS[i];
          var on = byId("win-" + day.key + "-on");
          var start = byId("win-" + day.key + "-start");
          var end = byId("win-" + day.key + "-end");
          var w = s.windows[day.key];
          var valid = !!(w && typeof w === "object" && isFiniteNumber(w.start) && isFiniteNumber(w.end));
          if (on) on.checked = valid;
          if (valid) {
            if (start) start.value = formatWindowTime(w.start);
            if (end) end.value = formatWindowTime(w.end);
          } else {
            if (start && !start.value) start.value = "08:00";
            if (end && !end.value) end.value = "21:00";
          }
        }
        syncWindowDisabled();
      }
    }

    function syncWindowDisabled() {
      for (var i = 0; i < DAYS.length; i++) {
        var key = DAYS[i].key;
        var on = byId("win-" + key + "-on");
        var start = byId("win-" + key + "-start");
        var end = byId("win-" + key + "-end");
        var enabled = !!(on && on.checked);
        if (start) start.disabled = !enabled;
        if (end) end.disabled = !enabled;
      }
    }

    function readPolicyRows() {
      var rows = [];
      for (var i = 0; i < DAYS.length; i++) {
        var key = DAYS[i].key;
        var on = byId("win-" + key + "-on");
        var start = byId("win-" + key + "-start");
        var end = byId("win-" + key + "-end");
        rows.push({
          day: key,
          enabled: !!(on && on.checked),
          start: start ? start.value : "",
          end: end ? end.value : ""
        });
      }
      return rows;
    }

    function renderState() {
      if (!state) return;
      if (els.revisionBadge) {
        els.revisionBadge.hidden = false;
        els.revisionBadge.textContent = "策略版本 " + (isFiniteNumber(state.revision) ? String(state.revision) : "—");
      }
      if (els.stateMode) {
        els.stateMode.textContent = state.mode === "weekly" ? "每周额度" : (state.mode === "daily" ? "每日额度" : "—");
      }
      setText(els.stateUsed, formatDuration(state.usedMs));
      setText(els.stateQuota, formatMinutes(state.quotaMinutes));
      setText(els.stateRemaining, formatDuration(state.remainingMs));

      var allowText = "临时放行：未开启";
      if (state.temporaryAllowUntilUtc !== null && state.temporaryAllowUntilUtc !== undefined && state.temporaryAllowUntilUtc !== "") {
        var untilText = formatLocalDateTime(state.temporaryAllowUntilUtc);
        if (untilText === "—") allowText = "临时放行：—";
        else {
          var untilDate = parseDate(state.temporaryAllowUntilUtc);
          var expired = untilDate && untilDate.getTime() <= nowFn();
          allowText = "临时放行至 " + untilText + (expired ? "（已结束）" : "");
        }
      }
      setText(els.allowInfo, allowText);

      var locked = !!state.emergencyLocked;
      if (els.lockBanner) els.lockBanner.hidden = !locked;
      if (els.lockBtn) {
        els.lockBtn.textContent = locked ? "解除紧急锁定" : "紧急锁定";
        els.lockBtn.className = locked ? "btn danger" : "btn danger-outline";
      }
      renderTargets();
      if (!policyDirty) fillPolicyForm(state);
    }

    function renderTargets() {
      if (!els.targetsList) return;
      var rawTargets = state && Array.isArray(state.targets) ? state.targets.filter(function (t) { return t && typeof t === "object"; }) : [];
      els.targetsList.replaceChildren();
      if (els.emptyTargets) els.emptyTargets.hidden = rawTargets.length > 0;
      if (els.targetsCount) els.targetsCount.textContent = rawTargets.length > 0 ? rawTargets.length + " 个目标" : "";
      for (var i = 0; i < rawTargets.length; i++) {
        var raw = rawTargets[i];
        var view = targetView(raw);
        var card = createEl("article", "target-card" + (view.isWeb ? " web" : ""));
        card.appendChild(createEl("h3", "target-name", view.title));
        card.appendChild(createEl("span", "target-kind", view.kindLabel));
        for (var j = 0; j < view.lines.length; j++) {
          card.appendChild(createEl("div", "target-meta-line", view.lines[j]));
        }
        card.appendChild(createEl("div", "target-used", "已玩 " + view.usedText));
        if (parseDate(view.lastSeenUtc)) {
          card.appendChild(createEl("div", "target-last", "最近刷新 " + relativeAge(view.lastSeenUtc, nowFn())));
        }
        if (view.isDesktop || view.isWeb) {
          var btn = createEl("button", "btn small close-btn", view.closeLabel);
          btn.type = "button";
          (function (targetRef, buttonRef) {
            btn.addEventListener("click", function () {
              prepareTarget(targetRef, buttonRef);
            });
          })(raw, btn);
          card.appendChild(btn);
        }
        els.targetsList.appendChild(card);
      }
    }

    function renderToday() {
      if (!els.todayByTarget) return;
      var view = todayView(today);
      setText(els.todayUsed, view.usedText);
      setText(els.todayDate, view.dateText);
      els.todayByTarget.replaceChildren();
      if (!view.rows.length) {
        els.todayByTarget.appendChild(createEl("div", "today-empty", "暂无来源归因记录"));
        return;
      }
      for (var i = 0; i < view.rows.length; i++) {
        var item = view.rows[i];
        var row = createEl("div", "today-row");
        row.appendChild(createEl("span", "name", item.source));
        row.appendChild(createEl("span", "value", item.text));
        els.todayByTarget.appendChild(row);
      }
    }

    async function pollOnce() {
      if (!loggedIn) return;
      if (inFlight) return;
      inFlight = true;
      var myEpoch = epoch;
      try {
        var results = await Promise.all([api("/mobile/state"), api("/mobile/today")]);
        if (myEpoch !== epoch || !loggedIn) return;
        var stateRes = results[0];
        var todayRes = results[1];
        if (stateRes && stateRes.ok !== false) {
          state = stateRes;
          renderState();
        }
        if (todayRes && todayRes.ok !== false) {
          today = todayRes;
          renderToday();
        }
        if (els.connStatus && els.connStatus.className.indexOf("err") !== -1) setGlobal("", "");
        setConnection("已连接 · 刚刚更新", "ok");
      } catch (err) {
        if (myEpoch !== epoch || !loggedIn) return;
        if (err && err.status !== 401) {
          if (err.code === "network") {
            setConnection("网络连接中断", "err");
            setGlobal(err.userMessage, "err");
          } else {
            setConnection("刷新失败", "err");
            setGlobal(err.userMessage || errorMessage(err.code, err.status), "err");
          }
        }
      } finally {
        inFlight = false;
        if (loggedIn && myEpoch === epoch && timer === null) {
          schedule(currentPollDelay());
        }
      }
    }

    function onVisibilityChange() {
      if (isHidden() && els.password) els.password.value = "";
      if (!loggedIn) return;
      if (isHidden()) {
        schedule(pollHiddenMs);
      } else {
        stopPolling();
        if (!inFlight) pollOnce();
      }
    }

    async function login(rawPassword) {
      if (loginBusy) return false;
      var password = typeof rawPassword === "string" ? rawPassword : "";
      if (els.password) els.password.value = "";
      if (!password) {
        setLoginMsg("请输入家长口令。", "err");
        if (els.password) els.password.focus();
        return false;
      }
      loginBusy = true;
      if (els.loginBtn) {
        els.loginBtn.disabled = true;
        els.loginBtn.textContent = "登录中…";
      }
      setLoginMsg("正在验证…", "");
      try {
        var res = await api("/mobile/login", { method: "POST", body: { password: password }, noCsrf: true });
        if (!res || res.ok !== true || typeof res.csrf !== "string" || !res.csrf) {
          throw makeError(502, "bad-login-response");
        }
        csrf = res.csrf;
        loggedIn = true;
        epoch++;
        policyDirty = false;
        state = null;
        today = null;
        showDashboardView();
        setLoginMsg("", "");
        setGlobal("", "");
        setConnection("已连接", "ok");
        if (els.password) els.password.value = "";
        await pollOnce();
        return loggedIn;
      } catch (err) {
        csrf = "";
        loggedIn = false;
        showLoginView();
        setConnection("未登录", "");
        var msg = (err && (err.status === 401 || err.code === "bad-password-or-rate-limited"))
          ? errorMessage("bad-password-or-rate-limited", 401)
          : (err && err.userMessage) || errorMessage(err && err.code, err && err.status);
        setLoginMsg(msg, "err");
        if (els.password) els.password.focus();
        return false;
      } finally {
        loginBusy = false;
        if (els.loginBtn) {
          els.loginBtn.disabled = false;
          els.loginBtn.textContent = "登录";
        }
        if (els.password) els.password.value = "";
      }
    }

    async function logout() {
      if (logoutBusy) return;
      logoutBusy = true;
      if (els.logoutBtn) els.logoutBtn.disabled = true;
      stopPolling();
      epoch++;
      modalToken++;
      modal = null;
      if (els.backdrop) els.backdrop.hidden = true;
      var oldCsrf = csrf;
      var networkFailed = false;
      if (oldCsrf) {
        try {
          await api("/mobile/logout", { method: "POST", body: {} });
        } catch (err) {
          if (err && err.code === "network") networkFailed = true;
        }
      }
      csrf = "";
      loggedIn = false;
      state = null;
      today = null;
      policyDirty = false;
      if (els.password) els.password.value = "";
      showLoginView();
      setConnection("未登录", "");
      setGlobal("", "");
      setLoginMsg(networkFailed ? "网络异常，已清除本页登录状态。" : "已退出登录。", networkFailed ? "err" : "ok");
      if (els.logoutBtn) els.logoutBtn.disabled = false;
      logoutBusy = false;
    }

    function openModal(config) {
      if (modal !== null) closeModal();
      modalToken++;
      modal = {
        mode: "confirm",
        kind: config.kind,
        targetId: config.targetId,
        ticket: config.ticket,
        locked: config.locked,
        targetName: config.targetName,
        title: config.title,
        bodyLines: config.bodyLines || [],
        warning: config.warning || "",
        confirmLabel: config.confirmLabel || "确认",
        danger: !!config.danger,
        busy: false
      };
      modalToken++;
      if (els.backdrop) els.backdrop.hidden = false;
      setText(els.confirmTitle, modal.title);
      setText(els.confirmBody, modal.bodyLines.join("\n"));
      setText(els.confirmWarning, modal.warning);
      setModalStatus("", "");
      if (els.confirmCancel) {
        els.confirmCancel.disabled = false;
        els.confirmCancel.textContent = "取消";
      }
      if (els.confirmOk) {
        els.confirmOk.hidden = false;
        els.confirmOk.disabled = false;
        els.confirmOk.textContent = modal.confirmLabel;
        els.confirmOk.className = "btn " + (modal.danger ? "danger" : "primary");
      }
    }

    function closeModal() {
      modalToken++;
      modal = null;
      if (els.backdrop) els.backdrop.hidden = true;
      setText(els.confirmTitle, "");
      setText(els.confirmBody, "");
      setText(els.confirmWarning, "");
      setModalStatus("", "");
      if (els.confirmOk) {
        els.confirmOk.hidden = false;
        els.confirmOk.disabled = false;
        els.confirmOk.textContent = "确认";
      }
      if (els.confirmCancel) {
        els.confirmCancel.disabled = false;
        els.confirmCancel.textContent = "取消";
      }
    }

    function restoreModalButtons(m) {
      if (els.confirmOk) {
        els.confirmOk.hidden = false;
        els.confirmOk.disabled = false;
        els.confirmOk.textContent = m.confirmLabel;
        els.confirmOk.className = "btn " + (m.danger ? "danger" : "primary");
      }
      if (els.confirmCancel) {
        els.confirmCancel.disabled = false;
        els.confirmCancel.textContent = "取消";
      }
    }

    function requireWarning(serverWarning, fallback, keyword) {
      var text = typeof serverWarning === "string" && serverWarning.trim().length > 0 ? serverWarning.trim() : fallback;
      if (keyword && text.indexOf(keyword) === -1) text += " " + fallback;
      return text;
    }

    async function prepareTarget(target, button) {
      if (!loggedIn || !target || typeof target.id !== "string" || !target.id) return;
      if (preparing) return;
      if (target.type !== "desktop" && target.type !== "web") {
        setGlobal("无法识别的目标类型。", "err");
        return;
      }
      preparing = true;
      if (button) button.disabled = true;
      try {
        if (target.type === "desktop") {
          var res = await api("/mobile/process/prepare", { method: "POST", body: { targetId: target.id } });
          if (!res || typeof res.ticket !== "string" || !res.ticket) throw makeError(502, "invalid-response");
          if (!loggedIn) return;
          var name = textOrDash(res.target || target.name);
          var detail = textOrDash(res.detail || target.detail);
          openModal({
            kind: "process",
            targetId: target.id,
            ticket: res.ticket,
            targetName: name,
            title: "关闭桌面程序",
            bodyLines: ["程序：" + name, "详情：" + detail],
            warning: requireWarning(res.warning, "强制结束可能丢失未保存内容。", "未保存"),
            confirmLabel: "强制结束程序",
            danger: true
          });
        } else {
          var tabRes = await api("/mobile/tab/prepare", { method: "POST", body: { targetId: target.id } });
          if (!tabRes || typeof tabRes.ticket !== "string" || !tabRes.ticket) throw makeError(502, "invalid-response");
          if (!loggedIn) return;
          openModal({
            kind: "tab",
            targetId: target.id,
            ticket: tabRes.ticket,
            targetName: textOrDash(target.name || tabRes.host),
            title: "关闭网页游戏标签",
            bodyLines: [
              "站点：" + textOrDash(tabRes.host || target.host),
              "浏览器：" + textOrDash(tabRes.browser || target.browser)
            ],
            warning: requireWarning(tabRes.warning, "只关闭这个游戏标签，不会关闭整个浏览器窗口。", "只关闭"),
            confirmLabel: "关闭此网页标签",
            danger: true
          });
        }
      } catch (err) {
        if (err && err.status === 401) return;
        if (err && (err.code === "target-not-found" || err.status === 404)) {
          closeModal();
          showGlobal(err.userMessage || errorMessage("target-not-found", 404), "err");
          await pollOnce();
        } else {
          showGlobal((err && err.userMessage) || errorMessage(err && err.code, err && err.status), "err");
        }
      } finally {
        preparing = false;
        if (button) button.disabled = false;
      }
    }

    function openEmergencyConfirm() {
      if (!loggedIn || !state) return;
      var locking = !state.emergencyLocked;
      openModal({
        kind: "emergency",
        locked: locking,
        targetName: "",
        title: locking ? "确认紧急锁定" : "确认解除紧急锁定",
        bodyLines: [locking ? "将立即阻止所有受控游戏。" : "解除后恢复按额度与开放时段管控。"],
        warning: locking ? "确认后孩子当前正在玩的游戏会被阻止。" : "解除前请确认孩子已知晓规则。",
        confirmLabel: locking ? "确认锁定" : "确认解除",
        danger: true
      });
    }

    async function submitEmergency(m) {
      if (m.busy) return;
      m.busy = true;
      if (els.confirmOk) { els.confirmOk.disabled = true; els.confirmOk.textContent = "处理中…"; }
      if (els.confirmCancel) els.confirmCancel.disabled = true;
      try {
        if (!state) throw makeError(400, "invalid-body");
        var payload = { locked: !!m.locked, confirm: true, revision: state.revision };
        var res = await api("/mobile/emergency-lock", { method: "POST", body: payload });
        if (modal !== m) return;
        if (!res || res.ok === false) throw makeError(500, "invalid-response");
        closeModal();
        showGlobal(m.locked ? "已开启紧急锁定。" : "已解除紧急锁定。", "ok");
        await pollOnce();
      } catch (err) {
        if (modal !== m) return;
        if (err && err.status === 401) return;
        if (err && (err.status === 409 || err.code === "revision-conflict")) {
          closeModal();
          showGlobal(errorMessage("revision-conflict", 409), "err");
          await pollOnce();
          return;
        }
        if (err && (err.status === 404 || err.code === "target-not-found")) {
          closeModal();
          showGlobal(err.userMessage || errorMessage("target-not-found", 404), "err");
          await pollOnce();
          return;
        }
        restoreModalButtons(m);
        setModalStatus((err && err.userMessage) || errorMessage(err && err.code, err && err.status), "err");
      } finally {
        m.busy = false;
      }
    }

    async function submitProcess(m) {
      if (m.busy) return;
      m.busy = true;
      if (els.confirmOk) { els.confirmOk.disabled = true; els.confirmOk.textContent = "处理中…"; }
      if (els.confirmCancel) els.confirmCancel.disabled = true;
      try {
        var res = await api("/mobile/process/confirm", {
          method: "POST",
          body: { targetId: m.targetId, ticket: m.ticket }
        });
        if (modal !== m) return;
        if (!res || res.ok === false) throw makeError(500, "invalid-response");
        closeModal();
        showGlobal("已结束程序：" + textOrDash(m.targetName), "ok");
        await pollOnce();
      } catch (err) {
        if (modal !== m) return;
        if (err && err.status === 401) return;
        if (err && (err.status === 404 || err.code === "target-not-found" ||
          err.code === "confirmation-expired" || err.code === "process-close-unavailable")) {
          closeModal();
          showGlobal((err && err.userMessage) || errorMessage(err && err.code, err && err.status), "err");
          await pollOnce();
          return;
        }
        restoreModalButtons(m);
        setModalStatus((err && err.userMessage) || errorMessage(err && err.code, err && err.status), "err");
      } finally {
        m.busy = false;
      }
    }

    async function submitTab(m) {
      if (m.busy) return;
      m.busy = true;
      if (els.confirmOk) { els.confirmOk.disabled = true; els.confirmOk.textContent = "处理中…"; }
      if (els.confirmCancel) els.confirmCancel.disabled = true;
      try {
        var res = await api("/mobile/tab/confirm", {
          method: "POST",
          body: { targetId: m.targetId, ticket: m.ticket }
        });
        if (modal !== m) return;
        if (!res || typeof res.commandId !== "string" || !res.commandId) {
          throw makeError(502, "invalid-response");
        }
        m.mode = "command";
        m.busy = false;
        m.commandId = res.commandId;
        if (els.confirmOk) { els.confirmOk.hidden = true; els.confirmOk.disabled = true; }
        if (els.confirmCancel) {
          els.confirmCancel.disabled = true;
          els.confirmCancel.textContent = "等待浏览器扩展…";
        }
        setModalStatus("已发送关闭请求，正在等待浏览器扩展执行结果…", "");
        await pollCommand(res.commandId, modalToken, m);
      } catch (err) {
        if (modal !== m) return;
        if (err && err.status === 401) return;
        if (err && (err.status === 404 || err.code === "target-not-found" || err.code === "confirmation-expired")) {
          closeModal();
          showGlobal((err && err.userMessage) || errorMessage(err && err.code, err && err.status), "err");
          await pollOnce();
          return;
        }
        restoreModalButtons(m);
        setModalStatus((err && err.userMessage) || errorMessage(err && err.code, err && err.status), "err");
      } finally {
        m.busy = false;
      }
    }

    function finishCommand(m, token, result) {
      if (token !== modalToken || modal !== m) return;
      m.mode = "result";
      m.busy = false;
      if (els.confirmOk) { els.confirmOk.hidden = true; els.confirmOk.disabled = true; }
      if (els.confirmCancel) {
        els.confirmCancel.disabled = false;
        els.confirmCancel.textContent = "关闭";
      }
      setModalStatus(result.text, result.ok ? "ok" : "err");
      showGlobal(result.text, result.ok ? "ok" : "err");
      pollOnce();
    }

    async function pollCommand(commandId, token, m) {
      var deadline = nowFn() + commandDeadlineMs;
      while (token === modalToken && modal === m && nowFn() < deadline) {
        var res;
        try {
          res = await api("/mobile/commands/" + encodeURIComponent(commandId));
        } catch (err) {
          if (token !== modalToken || modal !== m) return;
          if (err && err.status === 401) return;
          if (err && err.code === "network") {
            setModalStatus("网络波动，正在重试获取关闭结果…", "");
            await delay(commandPollMs);
            continue;
          }
          var failedResult = (err && err.status === 404)
            ? commandResult({ state: "expired", error: "command-not-found" })
            : commandResult({ state: "failed", error: err && err.code });
          finishCommand(m, token, failedResult);
          return;
        }
        if (token !== modalToken || modal !== m) return;
        var result = commandResult(res);
        if (result.done) {
          finishCommand(m, token, result);
          return;
        }
        setModalStatus(result.text, "");
        await delay(commandPollMs);
      }
      if (token === modalToken && modal === m) {
        finishCommand(m, token, commandResult({ state: "expired" }));
      }
    }

    function onConfirmOk() {
      if (!modal) return;
      if (modal.mode === "result") { closeModal(); return; }
      if (modal.mode === "command") return;
      if (modal.kind === "emergency") { submitEmergency(modal); return; }
      if (modal.kind === "process") { submitProcess(modal); return; }
      if (modal.kind === "tab") { submitTab(modal); return; }
    }

    function onConfirmCancel() {
      if (!modal) return;
      if (modal.mode === "command") return;
      closeModal();
    }

    async function requestAllow() {
      if (!loggedIn || !state || allowBusy) return;
      allowBusy = true;
      if (els.allowBtn) {
        els.allowBtn.disabled = true;
        els.allowBtn.textContent = "处理中…";
      }
      try {
        var res = await api("/mobile/allow", { method: "POST", body: {} });
        if (!res || res.ok === false) throw makeError(500, "invalid-response");
        var untilText = res.temporaryAllowUntilUtc ? formatLocalDateTime(res.temporaryAllowUntilUtc) : "";
        showGlobal(untilText && untilText !== "—"
          ? "已临时放行 1 小时，至 " + untilText + "。"
          : "已临时放行 1 小时。", "ok");
        await pollOnce();
      } catch (err) {
        if (!err || err.status !== 401) {
          showGlobal((err && err.userMessage) || errorMessage(err && err.code, err && err.status), "err");
        }
      } finally {
        allowBusy = false;
        if (els.allowBtn) {
          els.allowBtn.disabled = false;
          els.allowBtn.textContent = "临时放行 1 小时";
        }
      }
    }

    async function savePolicy() {
      if (!loggedIn || !state || policyBusy) return;
      policyBusy = true;
      if (els.policySave) els.policySave.disabled = true;
      var built = buildPolicyPayload({
        revision: state.revision,
        mode: els.policyMode ? els.policyMode.value : "",
        dailyMinutes: els.policyDaily ? els.policyDaily.value : "",
        weeklyMinutes: els.policyWeekly ? els.policyWeekly.value : "",
        rows: readPolicyRows()
      });
      if (!built.ok) {
        policyBusy = false;
        if (els.policySave) els.policySave.disabled = false;
        setPolicyMsg(built.error, "err");
        return;
      }
      try {
        var res = await api("/mobile/policy", { method: "POST", body: built.payload });
        policyDirty = false;
        if (res && res.policy && res.policy.ok !== false) {
          state = res.policy;
          renderState();
        } else {
          if (res && isFiniteNumber(res.revision) && state) state.revision = res.revision;
          await pollOnce();
        }
        var rev = res && res.revision !== undefined ? res.revision : (state ? state.revision : undefined);
        setPolicyMsg("策略已保存（版本 " + (isFiniteNumber(rev) ? String(rev) : "—") + "）。", "ok");
      } catch (err) {
        if (err && err.status === 401) return;
        if (err && (err.status === 409 || err.code === "revision-conflict")) {
          policyDirty = false;
          await pollOnce();
          setPolicyMsg(errorMessage("revision-conflict", 409), "err");
          return;
        }
        setPolicyMsg((err && err.userMessage) || errorMessage(err && err.code, err && err.status), "err");
      } finally {
        policyBusy = false;
        if (els.policySave) els.policySave.disabled = false;
      }
    }

    // ---------- 事件绑定 ----------
    on(els.loginForm, "submit", function (ev) {
      ev.preventDefault();
      var pw = els.password ? els.password.value : "";
      if (els.password) els.password.value = "";
      login(pw);
    });
    on(els.logoutBtn, "click", function () { logout(); });
    on(els.allowBtn, "click", function () { requestAllow(); });
    on(els.lockBtn, "click", function () { openEmergencyConfirm(); });
    on(els.policyForm, "submit", function (ev) {
      ev.preventDefault();
      savePolicy();
    });
    on(els.policyForm, "input", function () { policyDirty = true; });
    on(els.policyForm, "change", function () { policyDirty = true; syncWindowDisabled(); });
    for (var di = 0; di < DAYS.length; di++) {
      (function (key) {
        var onBox = byId("win-" + key + "-on");
        on(onBox, "change", function () {
          policyDirty = true;
          syncWindowDisabled();
        });
      })(DAYS[di].key);
    }
    on(els.confirmOk, "click", onConfirmOk);
    on(els.confirmCancel, "click", onConfirmCancel);
    on(doc, "visibilitychange", onVisibilityChange);

    // 初始状态：必须重新输入家长口令（内存中的 CSRF 重新加载后不存在）。
    showLoginView();
    setConnection("未登录", "");
    setPolicyMsg("", "");
    setLoginMsg("", "");

    return {
      login: login,
      logout: logout,
      pollOnce: pollOnce,
      requestAllow: requestAllow,
      savePolicy: savePolicy,
      prepareTarget: prepareTarget,
      openEmergencyConfirm: openEmergencyConfirm,
      onConfirmOk: onConfirmOk,
      onConfirmCancel: onConfirmCancel,
      closeModal: closeModal,
      getCsrf: function () { return csrf; },
      isLoggedIn: function () { return loggedIn; },
      getState: function () { return state; },
      getToday: function () { return today; },
      getModal: function () { return modal; }
    };
  }

  SG.MOBILE_PAGE = {
    DAYS: DAYS,
    POLL_VISIBLE_MS: POLL_VISIBLE_MS,
    POLL_HIDDEN_MS: POLL_HIDDEN_MS,
    COMMAND_POLL_MS: COMMAND_POLL_MS,
    formatDuration: formatDuration,
    formatMinutes: formatMinutes,
    formatClock: formatClock,
    formatLocalDateTime: formatLocalDateTime,
    relativeAge: relativeAge,
    parseWindowTime: parseWindowTime,
    formatWindowTime: formatWindowTime,
    buildPolicyPayload: buildPolicyPayload,
    pollDelay: pollDelay,
    errorMessage: errorMessage,
    commandResult: commandResult,
    todayView: todayView,
    targetView: targetView,
    createApp: createApp
  };

  // 真实浏览器自动启动；测试环境（readyState=loading 且不触发 DOMContentLoaded）可手动 createApp。
  if (typeof document !== "undefined" && document && typeof document.getElementById === "function") {
    var autoBoot = function () {
      if (global.__SG_MOBILE_APP__) return;
      global.__SG_MOBILE_APP__ = SG.MOBILE_PAGE.createApp({
        document: document,
        window: typeof window !== "undefined" ? window : undefined
      });
    };
    if (document.readyState === "loading" && typeof document.addEventListener === "function") {
      document.addEventListener("DOMContentLoaded", autoBoot);
    } else {
      autoBoot();
    }
  }
})(typeof globalThis !== "undefined" ? globalThis : this);
