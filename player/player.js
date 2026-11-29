(() => {
  const params = new URLSearchParams(location.search);
  const token = params.get("token") || "";
  const videoId = params.get("id") || "";
  const video = document.getElementById("v");
  const playBtn = document.getElementById("play");
  const status = document.getElementById("status");

  let maxSeen = 0;
  let lastSent = 0;

  video.src = `/video/${encodeURIComponent(videoId)}?token=${encodeURIComponent(token)}`;
  video.autoplay = false;

  document.addEventListener("contextmenu", (e) => e.preventDefault());

  video.addEventListener("ratechange", () => {
    if (Math.abs(video.playbackRate - 1) > 1e-6) video.playbackRate = 1;
  });

  video.addEventListener("seeking", () => {
    if (video.currentTime > maxSeen + 0.5) video.currentTime = maxSeen;
  });

  video.addEventListener("timeupdate", () => {
    if (video.currentTime > maxSeen) maxSeen = video.currentTime;
  });

  video.addEventListener("ended", () => send(true));

  async function send(seeking) {
    const now = Date.now();
    if (!seeking && now - lastSent < 1000) return;
    lastSent = now;
    const body = {
      videoId,
      playedSum: maxSeen,
      rate: video.playbackRate,
      seeking: Boolean(seeking),
      duration: Number.isFinite(video.duration) ? video.duration : 0,
    };
    try {
      const r = await fetch(`/progress?token=${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await r.json();
      if (data && data.complete) status.textContent = "已完成，正在解锁…";
      else status.textContent = `已看 ${Math.round(maxSeen)} / ${Math.round(video.duration || 0)} 秒`;
    } catch (_) {
      status.textContent = "进度上报失败";
    }
  }

  setInterval(() => send(false), 1000);

  playBtn.addEventListener("click", async () => {
    playBtn.hidden = true;
    try {
      await video.play();
    } catch (_) {
      playBtn.hidden = false;
      status.textContent = "无法播放，请检查视频格式（建议 mp4）";
    }
  });
})();
