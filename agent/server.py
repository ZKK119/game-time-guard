from __future__ import annotations

import json
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

MAX_BODY = 64 * 1024
RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")

CONTENT_TYPES = {
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".m4v": "video/mp4",
    ".ogg": "video/ogg",
}


def parse_range(header: str, size: int) -> tuple[int, int] | None:
    match = RANGE_RE.match((header or "").strip())
    if not match or size <= 0:
        return None
    start_s, end_s = match.group(1), match.group(2)
    if start_s == "" and end_s == "":
        return None
    if start_s == "":
        length = int(end_s)
        if length <= 0:
            return None
        start = max(0, size - length)
        return start, size - 1
    start = int(start_s)
    if start >= size:
        return None
    if end_s == "":
        return start, size - 1
    end = min(int(end_s), size - 1)
    if end < start:
        return None
    return start, end


class _Handler(BaseHTTPRequestHandler):
    server_version = "StudyGuard/2.0"
    protocol_version = "HTTP/1.1"

    @property
    def ctx(self):
        return self.server.context  # type: ignore[attr-defined]

    def log_message(self, fmt, *args):
        pass

    # ---------- 工具 ----------
    def _authorized(self, query: dict) -> bool:
        return query.get("token", [""])[0] == self.ctx["token"]

    def _send(self, status: int, body: bytes = b"",
              ctype: str = "text/plain; charset=utf-8",
              headers: dict | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if body:
            self.wfile.write(body)

    # ---------- 路由 ----------
    def do_GET(self):
        parts = urlsplit(self.path)
        query = parse_qs(parts.query)
        if parts.path == "/player":
            if not self._authorized(query):
                return self._send(403)
            index = Path(self.ctx["player_dir"]) / "index.html"
            try:
                html = index.read_bytes()
            except OSError:
                return self._send(500)
            return self._send(200, html, "text/html; charset=utf-8")
        if parts.path.startswith("/player/"):
            if not self._authorized(query):
                return self._send(403)
            name = parts.path[len("/player/"):]
            if "/" in name or "\\" in name or name.startswith("."):
                return self._send(404)
            target = Path(self.ctx["player_dir"]) / name
            if not target.is_file():
                return self._send(404)
            ctype = ("text/css; charset=utf-8" if name.endswith(".css")
                     else "text/javascript; charset=utf-8")
            return self._send(200, target.read_bytes(), ctype)
        if parts.path.startswith("/video/"):
            if not self._authorized(query):
                return self._send(403)
            video_id = parts.path[len("/video/"):]
            path = self.ctx["videos"].get(video_id)
            if path is None or not Path(path).is_file():
                return self._send(404)
            return self._serve_file(Path(path))
        return self._send(404)

    def do_POST(self):
        parts = urlsplit(self.path)
        query = parse_qs(parts.query)
        if parts.path != "/progress":
            return self._send(404)
        if not self._authorized(query):
            return self._send(403)
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return self._send(400)
        if length > MAX_BODY:
            # 只排掉有限字节就断开，避免被超大请求拖住
            remaining = min(length, 1024 * 1024)
            while remaining > 0:
                chunk = self.rfile.read(min(64 * 1024, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
            self.close_connection = True
            return self._send(413)
        raw = self.rfile.read(length)
        try:
            payload = json.loads(raw.decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
            return self._send(400)
        self.ctx["on_progress"](payload)
        return self._send(200, b'{"ok":true}', "application/json")

    def _serve_file(self, path: Path):
        size = path.stat().st_size
        ctype = CONTENT_TYPES.get(path.suffix.lower(), "application/octet-stream")
        rng = parse_range(self.headers.get("Range", ""), size)
        if rng is None and self.headers.get("Range"):
            return self._send(416, headers={"Content-Range": f"bytes */{size}"})
        start, end = rng if rng else (0, size - 1)
        length = end - start + 1
        self.send_response(206 if rng else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        if rng:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        with open(path, "rb") as fh:
            fh.seek(start)
            remaining = length
            while remaining > 0:
                chunk = fh.read(min(64 * 1024, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)


class PlayerServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, addr, context):
        self.context = context
        super().__init__(addr, _Handler)

    @property
    def port(self) -> int:
        return self.server_address[1]

    def start(self) -> "PlayerServer":
        threading.Thread(target=self.serve_forever, daemon=True).start()
        return self

    def shutdown(self) -> None:
        super().shutdown()
        self.server_close()


def make_server(*, port: int, token: str, player_dir, videos, on_progress) -> PlayerServer:
    context = {
        "token": token,
        "player_dir": Path(player_dir),
        "videos": {k: Path(v) for k, v in videos.items()},
        "on_progress": on_progress,
    }
    return PlayerServer(("127.0.0.1", port), context)
