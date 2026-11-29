(() => {
  const params = new URLSearchParams(location.search);
  const $ = (id) => document.getElementById(id);

  const REASON_TEXT = {
    domain: "目标域名在游戏名单中",
    title: "页面/窗口标题命中游戏关键词",
    score: "页面特征判定为游戏（画布/帧率/引擎/WebGL）",
    "below-threshold": "页面特征接近游戏",
  };

  function fmtTime(ms) {
    if (!ms) return "—";
    const d = new Date(Number(ms));
    if (Number.isNaN(d.getTime())) return "—";
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
           `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function deviceLabel() {
    const ua = navigator.userAgent;
    let os = "Windows";
    if (/Windows NT 10/.test(ua)) os = "Windows 10/11";
    else if (/Windows NT 6\.1/.test(ua)) os = "Windows 7";
    const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : "浏览器";
    return `${os} · ${browser}`;
  }

  // 直接双击 blocked.html 预览时没有 chrome API，要能降级成纯 URL 参数显示
  const hasChrome = typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;

  async function loadInfo() {
    let info = {
      url: params.get("url") || "",
      host: params.get("host") || "",
      at: params.get("at") || "",
      reason: params.get("reason") || "",
    };
    if (hasChrome) {
      try {
        const { lastBlock } = await chrome.storage.local.get(["lastBlock"]);
        if (lastBlock) info = { ...info, ...lastBlock };
      } catch (_) {}
    }
    return info;
  }

  async function init() {
    const info = await loadInfo();
    $("f-time").textContent = fmtTime(info.at);
    $("f-host").textContent = info.host || "（未记录）";
    $("f-reason").textContent = REASON_TEXT[info.reason] || "命中游戏拦截规则";
    $("f-device").textContent = deviceLabel();
    if (hasChrome) {
      try {
        $("f-ver").textContent = chrome.runtime.getManifest().version;
        const { passMinutes } = await chrome.storage.local.get(["passMinutes"]);
        if (passMinutes) $("f-pass").textContent = passMinutes;
      } catch (_) {}
    } else {
      $("f-ver").textContent = "预览";
    }

    const back = $("back");
    if (info.url && /^https?:/i.test(info.url)) {
      back.hidden = false;
      back.addEventListener("click", () => { location.href = info.url; });
    }

    const input = $("secret");
    const button = $("go");
    const msg = $("msg");

    async function submit() {
      if (!hasChrome) {
        msg.className = "msg err";
        msg.textContent = "预览模式：解锁需要从游戏页面被拦过来时才可用";
        return;
      }
      const secret = input.value.trim();
      if (!secret) {
        msg.className = "msg err";
        msg.textContent = "请输入口令";
        return;
      }
      button.disabled = true;
      msg.className = "msg";
      msg.textContent = "校验中…";
      try {
        const reply = await chrome.runtime.sendMessage({
          type: "unlock-from-page",
          secret,
        });
        if (reply && reply.ok) {
          input.value = "";
          $("done-min").textContent = reply.minutes || 30;
          $("done").hidden = false;
          document.querySelector(".unlock").hidden = true;
          msg.className = "msg ok";
          msg.textContent = "";
        } else {
          const why = reply && reply.reason;
          msg.className = "msg err";
          msg.textContent =
            why === "daemon-down" ? "本机守护未运行，请让家长重新打开浏览器后重试"
            : why === "bad-secret" ? "口令不正确"
            : why === "too-many-attempts" ? "尝试次数过多，请稍后再试"
            : "解锁失败，请让家长检查设置";
        }
      } catch (_) {
        msg.className = "msg err";
        msg.textContent = "无法联系本机守护，请让家长确认程序在运行";
      } finally {
        button.disabled = false;
      }
    }

    button.addEventListener("click", submit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
    });
    input.focus();
  }

  init();
})();
