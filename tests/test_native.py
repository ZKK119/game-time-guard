import io
import json
import struct

import pytest

from agent.native import MAX_MESSAGE, ProtocolError, read_message, write_message


def frame(payload: bytes) -> bytes:
    return struct.pack("<I", len(payload)) + payload


def test_roundtrip():
    buf = io.BytesIO()
    write_message(buf, {"type": "report", "url": "https://a.b", "n": 1})
    buf.seek(0)
    assert read_message(buf) == {"type": "report", "url": "https://a.b", "n": 1}


def test_eof_returns_none():
    assert read_message(io.BytesIO(b"")) is None


def test_partial_body_raises():
    with pytest.raises(ProtocolError):
        read_message(io.BytesIO(struct.pack("<I", 10) + b"abc"))


def test_invalid_json_raises():
    with pytest.raises(ProtocolError):
        read_message(io.BytesIO(frame(b"not json")))


def test_oversized_message_rejected():
    with pytest.raises(ProtocolError):
        read_message(io.BytesIO(struct.pack("<I", MAX_MESSAGE + 1)))


def test_header_only_missing():
    with pytest.raises(ProtocolError):
        read_message(io.BytesIO(b"\x01\x00"))


def test_write_uses_little_endian_length():
    buf = io.BytesIO()
    write_message(buf, {"a": 1})
    raw = buf.getvalue()
    length = struct.unpack("<I", raw[:4])[0]
    assert length == len(raw) - 4
    assert json.loads(raw[4:].decode("utf-8")) == {"a": 1}
