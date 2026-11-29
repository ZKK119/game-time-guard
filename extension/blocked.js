(() => {
  const params = new URLSearchParams(location.search);
  const $ = (id) => document.getElementById(id);
  const hasChrome = typeof chrome !== "undefined" && chrome.storage && chrome.storage.local;


  const REASON_TEXT = {
    domain: "请求域名命中受限名单（策略组 GAME-RESTRICT）",
    title: "页面标识命中受限关键词（策略组 GAME-RESTRICT）",
    score: "页面运行特征判定为游戏内容（策略组 GAME-RESTRICT）",
  };

  // ---- 稳定伪编号：看起来像审计记录，同一目标同一天一致 ----
  function fnv1a(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h >>> 0;
  }

  function base36(n, pad) {
    return n.toString(36).toUpperCase().padStart(pad, "0");
  }

  function pad2(n) { return String(n).padStart(2, "0"); }

  function fmtTime(ms) {
    const d = new Date(Number(ms));
    if (!ms || Number.isNaN(d.getTime())) return "—";
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
           `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function policyId(host, at) {
    const d = new Date(Number(at) || Date.now());
    const day = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
    return `SG-${day}-${base36(fnv1a(`${host}|${day}`), 6)}-` +
           `${base36(fnv1a(`${day}|${host}|GAME-RESTRICT`), 6)}`;
  }

  function deviceId() {
    const seed = (hasChrome && chrome.runtime && chrome.runtime.id)
      ? chrome.runtime.id : "preview-device";
    return `DEV-${base36(fnv1a(seed), 8)}`;
  }

  async function loadInfo() {
    let info = {
      url: params.get("url") || "",
      host: params.get("host") || "",
      at: params.get("at") || "",
      reason: params.get("reason") || "",
      count: params.get("count") || "",
    };
    if (hasChrome) {
      try {
        const { lastBlock } = await chrome.storage.local.get(["lastBlock"]);
        if (lastBlock) info = { ...info, ...lastBlock };
      } catch (_) {}
    }
    // 直接打开 file:// 预览时 Windows 会丢掉 ?query —— 用示例数据保证预览真实
    if (!hasChrome) {
      if (!info.host) info.host = "www.4399.com";
      if (!info.reason) info.reason = "domain";
      if (!info.at) info.at = "1764556800000";
      if (!info.count) info.count = "3";
    }
    return info;
  }

  async function init() {
    const info = await loadInfo();
    const at = info.at || Date.now();
    const host = info.host || "（未记录）";

    $("m-policy").textContent = policyId(host, at);
    $("m-time").textContent = fmtTime(at);
    $("m-host").textContent = host;
    $("m-reason").textContent = REASON_TEXT[info.reason] ||
      "命中本机受限策略（策略组 GAME-RESTRICT）";
    $("m-count").textContent = info.count || "1";
    $("m-device").textContent = deviceId();

    if (hasChrome) {
      try {
        const ver = `v${chrome.runtime.getManifest().version}`;
        $("m-ver").textContent = ver;
        $("m-ver2").textContent = ver;
        const { passMinutes } = await chrome.storage.local.get(["passMinutes"]);
        if (passMinutes) {
          $("m-pass").textContent = passMinutes;
          $("m-min").textContent = passMinutes;
        }
      } catch (_) {}
    } else {
      $("m-ver").textContent = "预览";
      $("m-ver2").textContent = "预览";
    }

    const back = $("back");
    if (info.url && /^https?:/i.test(info.url)) {
      back.hidden = false;
      back.addEventListener("click", () => { location.href = info.url; });
    }

    // ---- 隐藏的管理员验证：默认不渲染，按 Ctrl+Alt+Shift+U 才出现 ----
    const form = $("form");
    const input = $("secret");
    const button = $("go");
    const msg = $("msg");

    function reveal() {
      if (!form.hidden) {
        input.focus();
        input.select();
        return;
      }
      form.hidden = false;
      input.focus();
    }

    document.addEventListener("keydown", (event) => {
      if (self.studyGuardIsUnlockCombo(event)) {
        event.preventDefault();
        reveal();
      }
    }, true);

    async function submit(event) {
      if (event) event.preventDefault();
      if (!hasChrome) {
        msg.className = "msg err";
        msg.textContent = "预览模式：实际拦截时才能验证";
        return;
      }
      const secret = input.value.trim();
      if (!secret) {
        msg.className = "msg err";
        msg.textContent = "请输入管理口令";
        return;
      }
      button.disabled = true;
      msg.className = "msg";
      msg.textContent = "验证中…";
      try {
        const reply = await chrome.runtime.sendMessage({
          type: "unlock-from-page",
          secret,
        });
        if (reply && reply.ok) {
          input.value = "";
          $("m-min").textContent = reply.minutes || 30;
          $("done").hidden = false;
          form.hidden = true;
          msg.textContent = "";
        } else {
          const why = reply && reply.reason;
          msg.className = "msg err";
          msg.textContent =
            why === "daemon-down" ? "本机策略服务未运行，请重新打开浏览器后重试"
            : why === "bad-secret" ? "口令不正确"
            : why === "too-many-attempts" ? "尝试次数过多，请稍后再试"
            : "验证失败";
        }
      } catch (_) {
        msg.className = "msg err";
        msg.textContent = "无法连接本机策略服务";
      } finally {
        button.disabled = false;
      }
    }

    form.addEventListener("submit", submit);
  }

  init();
})();
