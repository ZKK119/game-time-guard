"""生成扩展占位图标：深色圆角方块 + 白色时钟 + 绿色状态点。

用法：python tools/make_icon.py
产物：extension/icons/icon{16,32,48,128}.png（以及一张 512 预览）
"""
from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "extension" / "icons"

BASE = 1024          # 先在大画布上画，再缩，边缘更干净
BG_TOP = (26, 38, 60)
BG_BOTTOM = (10, 16, 26)
INK = (232, 238, 252)
ACCENT = (74, 222, 128)


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def vertical_gradient(size: int, top, bottom) -> Image.Image:
    grad = Image.new("RGB", (1, size))
    for y in range(size):
        t = y / max(1, size - 1)
        grad.putpixel((0, y), tuple(round(top[i] + (bottom[i] - top[i]) * t) for i in range(3)))
    return grad.resize((size, size))


def draw_icon(size: int = BASE) -> Image.Image:
    img = vertical_gradient(size, BG_TOP, BG_BOTTOM).convert("RGBA")
    d = ImageDraw.Draw(img)

    # 时钟外圈
    cx, cy = size * 0.5, size * 0.47
    r = size * 0.255
    ring = size * 0.052
    d.ellipse((cx - r, cy - r, cx + r, cy + r), outline=INK, width=round(ring))

    # 指针：12 点方向 + 3 点方向（小尺寸也能认出来）
    w = size * 0.045
    d.rounded_rectangle(
        (cx - w / 2, cy - r * 0.62, cx + w / 2, cy + r * 0.12),
        radius=round(w / 2), fill=INK,
    )
    d.rounded_rectangle(
        (cx - w / 2, cy - w / 2, cx + r * 0.55, cy + w / 2),
        radius=round(w / 2), fill=INK,
    )

    # 右下角状态点
    br = size * 0.115
    bx, by = size * 0.735, size * 0.735
    d.ellipse((bx - br, by - br, bx + br, by + br), fill=(10, 16, 26, 255))
    d.ellipse((bx - br * 0.72, by - br * 0.72, bx + br * 0.72, by + br * 0.72), fill=ACCENT)

    # 圆角裁切
    img.putalpha(rounded_mask(size, round(size * 0.22)))
    return img


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    big = draw_icon(BASE)
    big.resize((512, 512), Image.LANCZOS).save(ROOT / "dist" / "icon-preview-512.png") \
        if (ROOT / "dist").exists() else None

    sizes = (16, 32, 48, 128)
    for s in sizes:
        icon = big.resize((s, s), Image.LANCZOS)
        path = OUT / f"icon{s}.png"
        icon.save(path)
        print(f"{path.relative_to(ROOT)}  {icon.size}")

    preview = ROOT / "icon-preview-128.png"
    big.resize((128, 128), Image.LANCZOS).save(preview)
    print(f"{preview.name}  (128×128 预览，可以打开看看效果)")


if __name__ == "__main__":
    main()
