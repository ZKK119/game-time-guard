from __future__ import annotations

import base64
import hashlib


def ext_id_from_key(key_b64: str) -> str:
    """Chrome 扩展 ID = sha256(DER 公钥) 前 16 字节，每半字节映射到 a-p。"""
    der = base64.b64decode(key_b64)
    digest = hashlib.sha256(der).hexdigest()[:32]
    return "".join(chr(ord("a") + int(ch, 16)) for ch in digest)


if __name__ == "__main__":
    import json
    import sys
    from pathlib import Path

    manifest = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    print(ext_id_from_key(manifest["key"]))
