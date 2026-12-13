"""打包成「加载解压缩的扩展」用的 zip：只含运行必需文件，附安装说明。

用法：python tools/package.py
产物：dist/game-time-<版本>.zip
"""
from __future__ import annotations

import hashlib
import json
import shutil
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "extension"
DIST = ROOT / "dist"

READ_ME = """家庭游戏时间管理 —— 安装说明
================================

这是一个浏览器扩展（Manifest V3），不需要安装任何后台程序，
所有数据只存在浏览器本地。


一、安装（Edge 或 Chrome 都行，任选一个用）
------------------------------------------
1. 解压本压缩包，得到一个文件夹 game-time-<版本号>（里面有 manifest.json）。
   注意：解压后不要删、不要移动这个文件夹，浏览器每次启动都从这里读。
2. 打开浏览器，地址栏输入：
     Edge  : edge://extensions
     Chrome: chrome://extensions
3. 打开右下角（或右上角）的「开发人员模式 / 开发者模式」开关。
4. 点「加载解压缩的扩展」→ 选择第 1 步那个文件夹（含 manifest.json 的那一层）。
5. 工具栏出现扩展图标即安装成功。建议点拼图图标把它「固定」到工具栏。


二、首次设置（只有第一次需要）
------------------------------
1. 点扩展图标 → 「家长设置…」。
2. 输入家长口令（至少 8 位），再输一次 → 点「生成恢复码」。
3. 把显示的 16 位恢复码抄下来（口令忘了只能靠它），勾选「已抄写」→「完成设置」。
4. 在「概要」里展开「开放时段与额度」填好，点「保存规则」。
5. 如果家里装了桌面端 SoftwareGuard：在 家长设置 → 概要 里能看到「桌面端（唯一权威）」，
   说明已配对；此时额度与时段以桌面端为准，这里改不动（会显示为只读）。


三、默认规则（装好就是这套，可以改）
------------------------------------
周一至周四：全天禁止
周五：18:00–21:00
周六：09:00–21:00
周日：09:00–20:00
每日额度：60 分钟
计时口径：被管控的程序 / 游戏标签只要存在就计时（切后台、最小化也算）
页面显示：玩游戏时在角落常驻「已玩 00:12:34 · 剩 00:47:26」（每秒跳动）
           位置和大小可在 家长设置 → 记录 里拖动预览调整
开始提示：每次开始玩会在屏幕中间显示 8 秒保护提示


四、日常使用
------------
- 孩子打开被判定为游戏的网页时：不在时段 / 额度用完 → 自动跳到拦截页。
- 在玩的游戏页右上角会一直显示「已玩 X 分 · 剩 Y 分」。
- 家长看今天玩了多久：点扩展图标，或进「家长设置 → 记录与诊断」。
- 桌面端离线时，扩展会明确显示「本浏览器离线模式」，期间的用时会在重连后自动补交。
- 记录可按网页看时长、看日志、导出 CSV。


五、常见问题
------------
Q: 扩展 ID 会不会变？
A: 不会。包里带了固定的 key，任何电脑上都是
   oleeahioopcbodemmdikcipldhchiggc

Q: 换电脑后原来的数据还在吗？
A: 不在。计时和记录存在本机浏览器里，需要在新电脑重新设口令。

Q: 我改了代码想让它生效？
A: 浏览器会缓存后台脚本。打开
   chrome-extension://oleeahioopcbodemmdikcipldhchiggc/pages/reload.html
   或到扩展页点一次「重新加载」。

Q: 某个游戏网站没被拦住？
A: 家长设置 → 名单 → 游戏名单，一行加一个域名（如 17yy.com）；
   或「时间规则」里把识别阈值从 40 往下调（会更严格，也可能误伤）。

Q: 不想显示角落那块「已玩 / 剩余」？
A: 家长设置 → 记录 → 取消「显示」。
   也可以把位置从右上角换成左上角。
"""


def main() -> None:
    manifest = json.loads((SRC / "manifest.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    folder = f"game-time-{version}"
    zip_path = DIST / f"{folder}.zip"

    required = ["manifest.json", "background.js", "lib", "pages"]
    for name in required:
        if not (SRC / name).exists():
            raise SystemExit(f"缺少必需文件：extension/{name}")

    files: list[Path] = []
    for path in sorted(SRC.rglob("*")):
        if path.is_dir():
            continue
        if path.name.startswith("_") or path.suffix == ".pyc":
            continue
        files.append(path)

    DIST.mkdir(exist_ok=True)
    tmp = DIST / "_tmp" / folder
    if (DIST / "_tmp").exists():
        shutil.rmtree(DIST / "_tmp")
    for path in files:
        target = tmp / path.relative_to(SRC)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target)

    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("安装说明.txt", READ_ME)
        for path in sorted(tmp.rglob("*")):
            if path.is_file():
                zf.write(path, f"{folder}/{path.relative_to(tmp).as_posix()}")

    shutil.rmtree(DIST / "_tmp")

    data = zip_path.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    print(f"产物: {zip_path}")
    print(f"版本: {version}")
    print(f"文件数: {len(files)} + 安装说明.txt")
    print(f"大小: {len(data) / 1024:.1f} KB")
    print(f"SHA256: {digest}")
    print("\n包含：")
    for path in files:
        print(f"  {folder}/{path.relative_to(SRC).as_posix()}")


if __name__ == "__main__":
    main()
