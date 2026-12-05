// 游戏识别：域名名单 + 标题关键词 + 页面特征打分（纯函数，可测）
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});

  // 与 probe.js 采集的字段一一对应
  const ENGINES = ["Phaser", "PIXI", "Unity", "Cocos", "Emscripten", "Babylon",
                   "Ruffle", "EmulatorJS"];

  function hostOf(url) {
    try {
      return new URL(String(url || "")).hostname.toLowerCase();
    } catch (_) {
      return "";
    }
  }

  function hostMatches(host, pattern) {
    const h = String(host || "").toLowerCase().replace(/^\.+|\.+$/g, "");
    const p = String(pattern || "").toLowerCase().replace(/^\.+|\.+$/g, "");
    if (!h || !p) return false;
    return h === p || h.endsWith("." + p);
  }

  function matchAny(host, list) {
    return (list || []).some((p) => hostMatches(host, p));
  }

  /** 特征打分；返回 {score, hits} */
  function scoreFeatures(features, weights) {
    const w = weights || {};
    let score = 0;
    const hits = [];
    if (Number(features.canvas_ratio || 0) >= 0.35) {
      score += Number(w.canvas_ratio || 0);
      hits.push("canvas_ratio");
    }
    if (Number(features.fps || 0) >= 30) {
      score += Number(w.fps || 0);
      hits.push("fps");
    }
    const engines = (features.engines || []).filter((e) => ENGINES.includes(e));
    if (engines.length) {
      score += Number(w.engine || 0);
      hits.push(...engines.map((e) => "engine:" + e));
    }
    if (features.webgl) {
      score += Number(w.webgl || 0);
      hits.push("webgl");
    }
    if (features.pointer_lock) {
      score += Number(w.pointer_lock || 0);
      hits.push("pointer_lock");
    }
    if (features.no_scroll) {
      score += Number(w.no_scroll || 0);
      hits.push("no_scroll");
    }

    // ---- 云游戏 / 串流：没有 canvas、没有 WebGL，靠「视频流 + 输入」判断 ----
    const inKbps = Number(features.rtc_in_kbps || 0);
    const outVideo = Boolean(features.rtc_out_video);
    const videoRatio = Number(features.video_ratio || 0);
    const inputActive = Number(features.input_key_rate || 0) >= 1.5
      || Number(features.input_touch_rate || 0) >= 2
      || Boolean(features.gamepad)
      || Boolean(features.pointer_lock);
    if (inKbps >= 1000 && !outVideo) {
      score += Number(w.stream_rtc || 0);
      hits.push("stream:rtc");
    } else if (videoRatio >= 0.7 && features.video_playing && inputActive) {
      score += Number(w.stream_video || 0);
      hits.push("stream:video+input");
    }
    if (features.keyboard_lock) {
      score += Number(w.keyboard_lock || 0);
      hits.push("keyboard_lock");
    }
    // WebGPU 游戏：canvas + 帧率只有 20 分，必须靠这条补足
    if (features.webgpu) {
      score += Number(w.webgpu || 0);
      hits.push("webgpu");
    }
    // 页面里嵌了 .swf（Flash 老游戏），Ruffle 还没初始化时的兜底
    if (features.flash_embed) {
      score += Number(w.flash || 0);
      hits.push("flash_embed");
    }
    return { score, hits };
  }

  /**
   * 只靠 URL/标题就能定论的情况（名单、关键词）。
   * 返回 verdict 表示「已定，不用采特征」；返回 null 表示必须采特征。
   * 这是省资源的关键：4399 这类在名单里的站点永远不需要往页面里注入脚本。
   */
  function prejudge({ url, title = "", rules }) {
    const host = hostOf(url);
    const base = { host, score: 0, hits: [] };

    if (matchAny(host, rules.allowDomains)) {
      return { ...base, game: false, reason: "allow" };
    }
    const banned = (rules.blockedDomains || []).find((p) => hostMatches(host, p));
    if (banned) {
      return { ...base, game: true, reason: "blocked-rule", score: 999,
               hits: ["blocked:" + banned] };
    }
    const domain = (rules.gameDomains || []).find((p) => hostMatches(host, p));
    if (domain) {
      return { ...base, game: true, reason: "domain", score: 999,
               hits: ["domain:" + domain] };
    }
    const lowered = String(title || "").toLowerCase();
    const keyword = (rules.titleKeywords || [])
      .find((k) => k && lowered.includes(String(k).toLowerCase()));
    if (keyword) {
      return { ...base, game: true, reason: "title", score: 999,
               hits: ["title:" + keyword] };
    }
    return null;
  }

  /**
   * @returns {{game:boolean, reason:string, score:number, hits:string[], host:string}}
   */
  function judge({ url, title = "", features = null, rules }) {
    const quick = prejudge({ url, title, rules });
    if (quick) return quick;

    const base = { host: hostOf(url), score: 0, hits: [] };
    if (features) {
      const { score, hits } = scoreFeatures(features, rules.weights);
      const threshold = Number(rules.threshold || 40);
      return { ...base, game: score >= threshold,
               reason: score >= threshold ? "score" : "below-threshold",
               score, hits };
    }
    return { ...base, game: false, reason: "no-signal" };
  }

  SG.JUDGE = { ENGINES, hostOf, hostMatches, matchAny, scoreFeatures, prejudge, judge };
})();
