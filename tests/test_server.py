import http.client
import json
from pathlib import Path

import pytest

from agent.server import make_server, parse_range


@pytest.fixture()
def env(tmp_path: Path):
    player_dir = tmp_path / "player"
    player_dir.mkdir()
    (player_dir / "index.html").write_text("<html>PLAYER</html>", encoding="utf-8")
    videos = tmp_path / "videos"
    videos.mkdir()
    (videos / "a.mp4").write_bytes(b"0123456789")
    received = []
    srv = make_server(
        port=0, token="tok", player_dir=player_dir,
        videos={"a": videos / "a.mp4"},
        on_progress=lambda payload: received.append(payload),
    )
    srv.start()
    yield srv, received
    srv.shutdown()


def request(srv, method, path, body=None, headers=None):
    conn = http.client.HTTPConnection("127.0.0.1", srv.port, timeout=5)
    conn.request(method, path, body=body, headers=headers or {})
    resp = conn.getresponse()
    data = resp.read()
    conn.close()
    return resp, data


def test_player_page_requires_token(env):
    srv, _ = env
    resp, _ = request(srv, "GET", "/player")
    assert resp.status == 403
    resp, data = request(srv, "GET", "/player?token=tok")
    assert resp.status == 200 and b"PLAYER" in data


def test_video_served_with_content_type(env):
    srv, _ = env
    resp, data = request(srv, "GET", "/video/a?token=tok")
    assert resp.status == 200
    assert data == b"0123456789"
    assert resp.getheader("Accept-Ranges") == "bytes"


def test_video_range_request(env):
    srv, _ = env
    resp, data = request(srv, "GET", "/video/a?token=tok",
                         headers={"Range": "bytes=2-5"})
    assert resp.status == 206
    assert data == b"2345"
    assert resp.getheader("Content-Range") == "bytes 2-5/10"


def test_video_rejects_unknown_id_and_traversal(env):
    srv, _ = env
    assert request(srv, "GET", "/video/nope?token=tok")[0].status == 404
    assert request(srv, "GET", "/video/..%2fconfig.json?token=tok")[0].status == 404


def test_progress_requires_token_and_calls_back(env):
    srv, received = env
    body = json.dumps({"videoId": "a", "playedSum": 1.5, "rate": 1.0,
                       "seeking": False})
    resp, _ = request(srv, "POST", "/progress", body=body,
                      headers={"Content-Type": "application/json"})
    assert resp.status == 403
    resp, _ = request(srv, "POST", "/progress?token=tok", body=body,
                      headers={"Content-Type": "application/json"})
    assert resp.status == 200
    assert received == [{"videoId": "a", "playedSum": 1.5, "rate": 1.0, "seeking": False}]


def test_progress_rejects_oversized_body(env):
    srv, _ = env
    body = "x" * (256 * 1024)
    resp, _ = request(srv, "POST", "/progress?token=tok", body=body,
                      headers={"Content-Type": "application/json"})
    assert resp.status == 413


def test_parse_range_edges():
    assert parse_range("bytes=0-3", 10) == (0, 3)
    assert parse_range("bytes=5-", 10) == (5, 9)
    assert parse_range("bytes=-4", 10) == (6, 9)
    assert parse_range("bytes=9-100", 10) == (9, 9)
    assert parse_range("bytes=10-", 10) is None
