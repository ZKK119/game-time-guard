import json
from pathlib import Path

from tools.install import render_host_manifest, write_host_manifest


def test_host_manifest_contains_path_and_origin(tmp_path: Path):
    data = render_host_manifest(
        host_script=tmp_path / "run_host.bat",
        ext_id="abcdefghijklmnopabcdefghijklmnop",
    )
    assert data["name"] == "com.studyguard.host"
    assert data["type"] == "stdio"
    assert data["path"].endswith("run_host.bat")
    assert data["allowed_origins"] == [
        "chrome-extension://abcdefghijklmnopabcdefghijklmnop/"
    ]
    json.dumps(data)


def test_launcher_bat_calls_pythonw_and_agent(tmp_path: Path):
    (tmp_path / "native_host").mkdir()
    path = write_host_manifest(tmp_path, "abcdefghijklmnopabcdefghijklmnop")
    data = json.loads(path.read_text(encoding="utf-8"))
    assert data["path"].endswith("run_host.bat")
    (bat_path,) = (tmp_path / "native_host").glob("run_host.bat")
    raw = bat_path.read_bytes()
    bat = raw.decode("mbcs")
    assert bat.startswith("@echo off")
    assert "pythonw.exe" in bat and "run_agent.pyw" in bat
    assert "%~dp0" in bat          # 不能写死仓库绝对路径（中文路径会被 cmd 按 GBK 解坏）
    # 必须是 CRLF，不能有裸 LF（cmd 对换行敏感）
    assert raw.count(b"\r\n") == 2
    assert b"\n" not in raw.replace(b"\r\n", b"")


def test_pythonw_path_exists():
    from tools.install import pythonw_path

    assert pythonw_path().is_file()
