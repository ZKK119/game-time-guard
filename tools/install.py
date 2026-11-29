from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent.config import write_json
from tools.ext_id import ext_id_from_key

HOST_NAME = "com.studyguard.host"
REG_ROOTS = (
    r"Software\Microsoft\Edge\NativeMessagingHosts",
    r"Software\Google\Chrome\NativeMessagingHosts",
)
MPV_CANDIDATES = (
    r"C:\Program Files\MPV Player\mpv.exe",
    r"C:\Program Files\mpv\mpv.exe",
)


def pythonw_path() -> Path:
    import sysconfig

    return Path(sysconfig.get_paths()["scripts"]).parent / "pythonw.exe"


def render_host_manifest(*, host_script: Path, ext_id: str) -> dict:
    return {
        "name": HOST_NAME,
        "description": "StudyGuard local agent",
        "path": str(Path(host_script).resolve()),
        "type": "stdio",
        "allowed_origins": [f"chrome-extension://{ext_id}/"],
    }


def write_launcher(base: Path) -> Path:
    """生成 run_host.bat。

    两个坑（都已踩过）：
    1. 必须 @echo off：cmd 不能往 stdout 写任何字节，否则 native messaging 协议被污染。
    2. .bat 会被 cmd 按**系统 ANSI 代码页**解析，不是 UTF-8。仓库路径含中文时，
       直接写绝对路径会变成乱码 → 改成 %~dp0 相对路径，并按 mbcs（ANSI）编码写入。
    另：不要 start（会脱离管道）、不要 chcp（会写转义序列）、不要 python.exe（会闪黑窗）。
    """
    base = Path(base)
    target = base / "native_host" / "run_host.bat"
    target.parent.mkdir(parents=True, exist_ok=True)
    content = (
        "@echo off\r\n"
        f'"{pythonw_path()}" "%~dp0..\\run_agent.pyw"\r\n'
    )
    target.write_text(content, encoding="mbcs", newline="")
    return target


def write_host_manifest(base: Path, ext_id: str) -> Path:
    base = Path(base)
    launcher = write_launcher(base)
    target = base / "native_host" / f"{HOST_NAME}.json"
    data = render_host_manifest(host_script=launcher, ext_id=ext_id)
    write_json(target, data)
    return target


def register(manifest_path: Path) -> list[str]:
    import winreg

    written = []
    for root in REG_ROOTS:
        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, rf"{root}\{HOST_NAME}",
                                0, winreg.KEY_WRITE) as key:
            winreg.SetValueEx(key, "", 0, winreg.REG_SZ,
                              str(Path(manifest_path).resolve()))
            written.append(root)
    return written


def unregister() -> list[str]:
    import winreg

    removed = []
    for root in REG_ROOTS:
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, rf"{root}\{HOST_NAME}")
            removed.append(root)
        except FileNotFoundError:
            pass
    return removed


def find_mpv() -> Path | None:
    for raw in MPV_CANDIDATES:
        path = Path(raw)
        if path.is_file():
            return path
    return None


def main() -> int:
    base = Path(__file__).resolve().parents[1]
    if not pythonw_path().is_file():
        print(f"[错误] 找不到 pythonw.exe：{pythonw_path()}")
        return 1
    mpv = find_mpv()
    if mpv is None:
        print("[缺少依赖] 未找到 mpv。请先运行：")
        print("    winget install --id shinchiro.mpv -e")
        print("  装完后重新运行本脚本。")
        return 2
    manifest = json.loads((base / "extension" / "manifest.json").read_text(encoding="utf-8"))
    ext_id = ext_id_from_key(manifest["key"])
    path = write_host_manifest(base, ext_id)
    register(path)
    print(f"mpv        : {mpv}")
    print(f"扩展 ID    : {ext_id}")
    print(f"host 清单  : {path}")
    print("已写入 HKCU 注册表（Edge + Chrome）")
    print()
    print("下一步：")
    print("  1. Edge 打开 edge://extensions")
    print("  2. 打开「开发者模式」")
    print("  3. 「加载解压缩的扩展」→ 选择 extension 文件夹")
    print(f"  4. 确认扩展 ID 是 {ext_id}")
    print("  5. 把学习视频放进 videos 文件夹")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
