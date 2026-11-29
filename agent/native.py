from __future__ import annotations

import json
import struct
from typing import BinaryIO

MAX_MESSAGE = 1024 * 1024          # Chrome 上限是 4 GiB，我们用更小的值自保
MAX_WRITE = 1024 * 1024


class ProtocolError(Exception):
    pass


def read_message(stream: BinaryIO) -> dict | None:
    header = stream.read(4)
    if not header:
        return None
    if len(header) < 4:
        raise ProtocolError("truncated header")
    (length,) = struct.unpack("<I", header)
    if length > MAX_MESSAGE:
        raise ProtocolError(f"message too large: {length}")
    body = stream.read(length)
    if len(body) < length:
        raise ProtocolError("truncated body")
    try:
        msg = json.loads(body.decode("utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise ProtocolError(f"invalid json: {exc}") from exc
    if not isinstance(msg, dict):
        raise ProtocolError("message must be an object")
    return msg


def write_message(stream: BinaryIO, obj: dict) -> None:
    body = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(body) > MAX_WRITE:
        raise ProtocolError(f"outgoing message too large: {len(body)}")
    stream.write(struct.pack("<I", len(body)))
    stream.write(body)
    stream.flush()


class Duplex:
    """把 stdin/stdout 包成收发通道，便于测试时替换为内存流。"""

    def __init__(self, inp: BinaryIO, outp: BinaryIO):
        self._in = inp
        self._out = outp
        self.closed = False

    def recv(self) -> dict | None:
        try:
            msg = read_message(self._in)
        except ProtocolError:
            self.closed = True
            return None
        if msg is None:
            self.closed = True
        return msg

    def send(self, obj: dict) -> None:
        if self.closed:
            return
        try:
            write_message(self._out, obj)
        except (ProtocolError, BrokenPipeError, ValueError, OSError):
            self.closed = True
