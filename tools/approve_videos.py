"""把当前 videos/ 里的视频写成白名单（防止有人往目录里塞短视频）。

用法：
    python tools/approve_videos.py          # 只看当前清单
    python tools/approve_videos.py --write  # 写入 config.json 的 videoAllowlist
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent.config import load_config, save_config
from agent.main import VIDEO_EXTS

VIDEO_EXTS = tuple(VIDEO_EXTS)


def list_videos(base: Path) -> list[tuple[str, int, float]]:
    folder = base / "videos"
    out = []
    for path in sorted(folder.rglob("*")):
        if path.is_file() and path.suffix.lower() in VIDEO_EXTS:
            vid = path.relative_to(folder).as_posix()
            stat = path.stat()
            out.append((vid, stat.st_size, stat.st_mtime))
    return out


def main(argv=None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    base = Path(__file__).resolve().parents[1]
    cfg = load_config(base)
    meta = json.loads((base / "state" / "state.json").read_text(encoding="utf-8")).get("video_meta", {}) \
        if (base / "state" / "state.json").exists() else {}
    videos = list_videos(base)
    if not videos:
        print("videos/ 里没有视频。")
        return 1
    print(f"共 {len(videos)} 个视频：")
    names = []
    for vid, size, _mtime in videos:
        dur = (meta.get(vid) or {}).get("dur")
        dur_txt = f"{dur:.0f}s" if isinstance(dur, (int, float)) else "未播放过（时长未知）"
        print(f"  - {vid}  ({size} 字节, {dur_txt})")
        names.append(vid)
    min_seconds = float(cfg.get("minVideoSeconds") or 0)
    short = [n for n in names
             if isinstance((meta.get(n) or {}).get("dur"), (int, float))
             and (meta.get(n) or {}).get("dur") < min_seconds]
    if short:
        print(f"\n⚠ 下面这些短于 minVideoSeconds={min_seconds:.0f}，会被跳过：")
        for name in short:
            print("  -", name)
    print("\n将要写入的 videoAllowlist：")
    print(json.dumps(names, ensure_ascii=False, indent=2))
    if "--write" in args:
        cfg["videoAllowlist"] = names
        save_config(base, cfg)
        print(f"\n已写入 config.json（白名单 {len(names)} 条）。之后只有这些文件会被播放。")
    else:
        print("\n未写入。加 --write 才会写进 config.json。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
