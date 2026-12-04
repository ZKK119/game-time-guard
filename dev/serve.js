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

const port = Number(process.argv[2] || 8899);
http.createServer((req, res) => {
  const body = PAGE;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8",
                       "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}).listen(port, "127.0.0.1", () => {
  console.log(`假游戏页: http://127.0.0.1:${port}/  (Ctrl+C 结束)`);
});
