// 注入到页面主世界执行：只有主世界读得到 Phaser/PIXI 这类页面全局量
// 省资源要点：① 没有 canvas 就立刻返回，不空等；② 采样窗口 500ms（不是 1s）；③ 最多看 4 个 canvas
self.studyGuardProbe = async function studyGuardProbe() {
  const SAMPLE_MS = 500;

  function detectEngines() {
    const found = [];
    if (window.Phaser) found.push("Phaser");
    if (window.PIXI) found.push("PIXI");
    if (window.unityInstance || window.UnityLoader) found.push("Unity");
    if (window.cc || window.cocos) found.push("Cocos");
    if (window.Module && window.Module.asm) found.push("Emscripten");
    if (window.BABYLON) found.push("Babylon");
    // Flash 模拟器（Ruffle）与老游戏模拟器（EmulatorJS）：没有这两个全局量就认不出来
    if (window.RufflePlayer) found.push("Ruffle");
    if (window.EmulatorJS || window.EJS_player || window.EJS_emulator) found.push("EmulatorJS");
    return found;
  }

  function noScroll() {
    return document.documentElement.scrollHeight <= window.innerHeight + 8 &&
      (!document.body || document.body.innerText.trim().length < 200);
  }

  function videoInfo() {
    const vids = Array.from(document.querySelectorAll("video")).slice(0, 3);
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    let ratio = 0;
    let playing = false;
    for (const v of vids) {
      const r = v.getBoundingClientRect();
      const area = Math.max(0, (r.width * r.height) / (vw * vh));
      if (area > ratio) ratio = area;
      if (!v.paused && v.readyState >= 2) playing = true;
    }
    return { ratio: Math.min(1, ratio), playing };
  }

  function flashEmbed() {
    try {
      return Boolean(document.querySelector(
        'embed[type*="shockwave"], object[type*="shockwave"], embed[src$=".swf"], iframe[src*=".swf"]'
      ));
    } catch (_) {
      return false;
    }
  }

  function gamepadOn() {
    try {
      const pads = navigator.getGamepads ? navigator.getGamepads() : [];
      return Array.from(pads || []).some((p) => p && p.connected);
    } catch (_) {
      return false;
    }
  }

  const watch = typeof window.__sgWatchSnapshot === "function"
    ? window.__sgWatchSnapshot() : null;
  const video = videoInfo();

  const frameCount = document.querySelectorAll("iframe, frame").length;
  const canvases = Array.from(document.querySelectorAll("canvas")).slice(0, 4);
  const quick = {
    canvas_ratio: 0,
    fps: 0,
    engines: detectEngines(),
    webgl: false,
    pointer_lock: Boolean(document.pointerLockElement),
    no_scroll: noScroll(),
    iframes: frameCount,
    href: String((window.location && window.location.href) || "").slice(0, 140),
    canvases: document.querySelectorAll("canvas").length,
    // 只有页面真的创建了 webgpu 画布才算；光有 navigator.gpu 不算（每个页面都有）
    webgpu: Boolean(watch && watch.canvasGpu === "webgpu"),
    flash_embed: flashEmbed(),
    // ---- 云游戏 / 串流信号 ----
    video_ratio: video.ratio,
    video_playing: video.playing,
    gamepad: gamepadOn(),
    input_key_rate: watch ? watch.keyRate : 0,
    input_touch_rate: watch ? watch.touchRate : 0,
    keyboard_lock: watch ? Boolean(watch.keyboardLock) : false,
    rtc_in_kbps: watch && watch.rtc ? watch.rtc.inKbps : 0,
    rtc_out_kbps: watch && watch.rtc ? watch.rtc.outKbps : 0,
    rtc_out_video: watch && watch.rtc ? Boolean(watch.rtc.outVideo) : false,
  };
  // 没有 canvas 的页面（文档、新闻、后台系统）立刻返回：不耗这 500ms
  if (!canvases.length) return quick;

  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  let ratio = 0;
  let webgl = false;
  for (const c of canvases) {
    const r = c.getBoundingClientRect();
    ratio = Math.max(ratio, (r.width * r.height) / (vw * vh));
    if (!webgl) {
      try {
        if (c.getContext("webgl2") || c.getContext("webgl")) webgl = true;
      } catch (_) {}
    }
  }

  const fps = await new Promise((resolve) => {
    let frames = 0;
    const start = performance.now();
    function step(now) {
      frames += 1;
      if (now - start >= SAMPLE_MS) resolve((frames * 1000) / (now - start));
      else requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  });

  return {
    ...quick,
    canvas_ratio: Math.min(1, ratio),
    fps,
    webgl,
    pointer_lock: Boolean(document.pointerLockElement),
  };
};
