// 注入到页面主世界执行：只有主世界读得到 Phaser/PIXI 这类页面全局量
self.studyGuardProbe = async function studyGuardProbe() {
  function canvasRatio() {
    const canvases = Array.from(document.querySelectorAll("canvas"));
    if (!canvases.length) return 0;
    const vw = window.innerWidth || 1;
    const vh = window.innerHeight || 1;
    let best = 0;
    for (const c of canvases) {
      const r = c.getBoundingClientRect();
      best = Math.max(best, (r.width * r.height) / (vw * vh));
    }
    return Math.min(1, best);
  }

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

  function hasWebGL() {
    for (const c of document.querySelectorAll("canvas")) {
      try {
        if (c.getContext("webgl2") || c.getContext("webgl")) return true;
      } catch (_) {}
    }
    return false;
  }

  function fps() {
    return new Promise((resolve) => {
      let frames = 0;
      const start = performance.now();
      function step(now) {
        frames += 1;
        if (now - start >= 1000) resolve((frames * 1000) / (now - start));
        else requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    });
  }

  const measuredFps = await fps();
  return {
    canvas_ratio: canvasRatio(),
    fps: measuredFps,
    engines: detectEngines(),
    webgl: hasWebGL(),
    pointer_lock: Boolean(document.pointerLockElement),
    no_scroll:
      document.documentElement.scrollHeight <= window.innerHeight + 8 &&
      (!document.body || document.body.innerText.trim().length < 200),
  };
};
