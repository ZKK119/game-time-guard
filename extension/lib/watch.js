// document_start 注入：只装监听器，不轮询、不渲染（云游戏/串流判定用）
// 必须跑在 MAIN world，这样 probe 能直接读到 window.__sgWatchSnapshot()
(() => {
  if (window.__sgWatch) return;

  const KEY_WINDOW_MS = 10000;          // 输入频率按最近 10 秒算
  const W = (window.__sgWatch = {
    keys: [],
    touches: [],
    keyboardLock: false,
    canvasGpu: "",
    rtc: { inKbps: 0, outKbps: 0, outVideo: false, pcs: 0 },
  });

  function mark(list) {
    const now = Date.now();
    list.push(now);
    while (list.length && now - list[0] > KEY_WINDOW_MS) list.shift();
    if (list.length > 400) list.splice(0, list.length - 400);
  }

  // ---- 输入频率（被动监听，不阻止任何默认行为）----
  try {
    window.addEventListener("keydown", () => mark(W.keys), { capture: true, passive: true });
    window.addEventListener("touchstart", () => mark(W.touches), { capture: true, passive: true });
  } catch (_) {}

  // ---- 真实渲染后端：页面实际调用了 getContext("webgpu"/"webgl") 才算 ----
  // 只看 navigator.gpu 是否存在没意义：现代浏览器每个页面都有。
  try {
    const proto = window.HTMLCanvasElement && window.HTMLCanvasElement.prototype;
    if (proto && typeof proto.getContext === "function" && !proto.__sgWrapped) {
      const origGetContext = proto.getContext;
      proto.getContext = function (type, ...rest) {
        try {
          const t = String(type || "").toLowerCase();
          if (t.indexOf("webgpu") === 0) W.canvasGpu = "webgpu";
          else if (t.indexOf("webgl") === 0 && W.canvasGpu !== "webgpu") W.canvasGpu = "webgl";
        } catch (_) {}
        return origGetContext.call(this, type, ...rest);
      };
      proto.__sgWrapped = true;
    }
  } catch (_) {}

  // ---- 键盘锁定：云游戏几乎都会 lock 掉 Esc ----
  try {
    const kb = navigator.keyboard;
    if (kb && typeof kb.lock === "function" && !kb.__sgWrapped) {
      const origLock = kb.lock.bind(kb);
      kb.lock = function (...args) { W.keyboardLock = true; return origLock(...args); };
      if (typeof kb.unlock === "function") {
        const origUnlock = kb.unlock.bind(kb);
        kb.unlock = function (...args) { W.keyboardLock = false; return origUnlock(...args); };
      }
      kb.__sgWrapped = true;
    }
  } catch (_) {}

  // ---- WebRTC：包一层拿到连接实例，才能读 getStats ----
  let timer = null;
  function startPolling() {
    if (timer) return;
    timer = setInterval(poll, 2000);
  }

  async function poll() {
    let pcs = window.__sgPcs || [];
    // Keep only live peer connections. Closed calls should not keep a frame waking
    // every two seconds or retain the entire history of conferencing/game sessions.
    pcs = pcs.filter((pc) => pc.connectionState !== "closed" && pc.signalingState !== "closed");
    window.__sgPcs = pcs;
    if (!pcs.length) {
      if (timer) clearInterval(timer);
      timer = null;
      W.rtc = { inKbps: 0, outKbps: 0, outVideo: false, pcs: 0 };
      return;
    }
    let inKbps = 0;
    let outKbps = 0;
    let outVideo = false;
    for (const pc of pcs.slice(-4)) {
      try {
        const stats = await pc.getStats();
        const prev = pc.__sgPrev || {};
        const next = {};
        stats.forEach((s) => {
          if (s.type !== "inbound-rtp" && s.type !== "outbound-rtp") return;
          if (s.kind !== "video" && s.mediaType !== "video") return;
          const ts = Number(s.timestamp) || 0;
          const bytes = Number(s.bytesReceived || s.bytesSent || 0);
          const before = prev[s.id];
          if (before && ts > before.ts && bytes >= before.bytes) {
            const kbps = ((bytes - before.bytes) * 8) / (ts - before.ts);
            if (s.type === "inbound-rtp") inKbps = Math.max(inKbps, kbps);
            else { outKbps = Math.max(outKbps, kbps); outVideo = true; }
          }
          next[s.id] = { ts, bytes };
        });
        pc.__sgPrev = next;
      } catch (_) {}
    }
    W.rtc = {
      inKbps: Math.round(inKbps),
      outKbps: Math.round(outKbps),
      outVideo,
      pcs: pcs.length,
    };
  }

  try {
    const Orig = window.RTCPeerConnection;
    if (typeof Orig === "function" && !Orig.__sgWrapped) {
      const Wrapped = class extends Orig {
        constructor(...args) {
          super(...args);
          const pcs = (window.__sgPcs = window.__sgPcs || []);
          pcs.push(this);
          startPolling();
        }
      };
      Wrapped.__sgWrapped = true;
      window.RTCPeerConnection = Wrapped;
      if (window.webkitRTCPeerConnection === Orig) window.webkitRTCPeerConnection = Wrapped;
    }
  } catch (_) {}

  const rate = (list, now) => {
    let count = 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (now - list[i] > KEY_WINDOW_MS) break;
      count += 1;
    }
    return count / (KEY_WINDOW_MS / 1000);
  };

  window.__sgWatchSnapshot = function snapshot() {
    const now = Date.now();
    return {
      keyRate: rate(W.keys, now),
      touchRate: rate(W.touches, now),
      keyboardLock: Boolean(W.keyboardLock),
      canvasGpu: W.canvasGpu || "",
      rtc: { ...W.rtc },
    };
  };
})();
