"""本机假游戏页：canvas + rAF + 假 Phaser + WebGL，用于端到端验收。"""
from __future__ import annotations

import http.server
import socketserver

PAGE = """<!doctype html><meta charset="utf-8"><title>4399小游戏 - 假页面</title>
<body style="margin:0;background:#111">
<canvas id="c" style="width:100vw;height:100vh;display:block"></canvas>
<script>
window.Phaser = { VERSION: "3.60" };
const c = document.getElementById("c");
c.width = innerWidth; c.height = innerHeight;
try { c.getContext("webgl"); } catch (_) {}
(function loop(){ requestAnimationFrame(loop); })();
</script>
</body>"""


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = PAGE.encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    with socketserver.TCPServer(("127.0.0.1", 8899), Handler) as srv:
        print("假游戏页: http://127.0.0.1:8899/  (Ctrl+C 结束)")
        srv.serve_forever()
