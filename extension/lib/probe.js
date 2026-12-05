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
    return found;
  }

  function noScroll() {
    return document.documentElement.scrollHeight <= window.innerHeight + 8 &&
      (!document.body || document.body.innerText.trim().length < 200);
  }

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
