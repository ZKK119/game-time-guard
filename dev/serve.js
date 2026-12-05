// 本地假游戏页：验证识别链路用（node dev/serve.js）
const http = require("http");
const fs = require("fs");
const path = require("path");

const PAGE = `<!doctype html><meta charset="utf-8">
<title>4399小游戏 - 测试页</title>
<body style="margin:0;background:#111">
<canvas id="c" style="width:100vw;height:100vh;display:block"></canvas>
<script>
window.Phaser = { VERSION: "3.60" };
const c = document.getElementById("c");
c.width = innerWidth; c.height = innerHeight;
try { c.getContext("webgl"); } catch (_) {}
(function loop(){ requestAnimationFrame(loop); })();
</script>
</body>`;


// 假云游戏页：用两个 RTCPeerConnection 环回，产生真实的 inbound 视频流，
// 页面里没有 canvas 满足不了的特征（canvas 在被捕获的源里，显示端只有 video）
const CLOUD_PAGE = `<!doctype html><meta charset="utf-8">
<title>SG Stream Test</title>
<body style="margin:0;background:#000">
<video id="v" autoplay muted playsinline style="width:100vw;height:100vh;object-fit:contain"></video>
<canvas id="c" width="1280" height="720" style="display:none"></canvas>
<pre id="log" style="position:fixed;left:8px;bottom:8px;color:#8f9;font:12px monospace;margin:0"></pre>
<script>
const c = document.getElementById('c');
const ctx = c.getContext('2d');
(function draw() {
  for (let i = 0; i < 1500; i++) {
    ctx.fillStyle = 'hsl(' + ((Math.random() * 360) | 0) + ',85%,55%)';
    ctx.fillRect(Math.random() * 1280, Math.random() * 720, 48, 48);
  }
  requestAnimationFrame(draw);
})();

const pc1 = new RTCPeerConnection();
const pc2 = new RTCPeerConnection();
pc1.onicecandidate = (e) => { if (e.candidate) pc2.addIceCandidate(e.candidate).catch(() => {}); };
pc2.onicecandidate = (e) => { if (e.candidate) pc1.addIceCandidate(e.candidate).catch(() => {}); };
const stream = c.captureStream(30);
stream.getTracks().forEach((t) => pc1.addTrack(t, stream));
pc2.ontrack = (e) => {
  document.getElementById('v').srcObject = e.streams[0];
  document.getElementById('log').textContent = 'loopback stream attached';
};

(async () => {
  const offer = await pc1.createOffer();
  await pc1.setLocalDescription(offer);
  await pc2.setRemoteDescription(offer);
  const answer = await pc2.createAnswer();
  await pc2.setLocalDescription(answer);
  await pc1.setRemoteDescription(answer);
})();

setInterval(async () => {
  for (const pc of [pc1, pc2]) {
    const stats = await pc.getStats();
    stats.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'video') {
        document.getElementById('log').textContent =
          'inbound video bytes=' + s.bytesReceived + ' frames=' + s.framesDecoded;
      }
    });
  }
}, 2000);
</script>`;

const port = Number(process.argv[2] || 8899);
http.createServer((req, res) => {
  const body = (req.url || "").startsWith("/cloud") ? CLOUD_PAGE : PAGE;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8",
                       "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}).listen(port, "127.0.0.1", () => {
  console.log(`假游戏页: http://127.0.0.1:${port}/  (Ctrl+C 结束)`);
});
