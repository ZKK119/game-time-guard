import json

from agent.config import load_config, save_config


def test_creates_defaults_when_missing(tmp_path):
    cfg = load_config(tmp_path)
    assert cfg["mode"] == "observe"
    assert cfg["passMinutes"] == 20
    assert (tmp_path / "config.json").exists()
    assert (tmp_path / "videos").is_dir()
    assert (tmp_path / "logs").is_dir()
    assert (tmp_path / "state").is_dir()


def test_partial_config_is_deep_merged(tmp_path):
    (tmp_path / "config.json").write_text(
        json.dumps({"mode": "enforce", "panic": {"holdMs": 3000}}), encoding="utf-8"
    )
    cfg = load_config(tmp_path)
    assert cfg["mode"] == "enforce"
    assert cfg["panic"]["holdMs"] == 3000
    assert cfg["panic"]["hotkey"] == "CTRL+ALT+SHIFT+Q"
    assert cfg["passMinutes"] == 20


def test_broken_config_is_backed_up_and_defaults_used(tmp_path):
    (tmp_path / "config.json").write_text("{not json", encoding="utf-8")
    cfg = load_config(tmp_path)
    assert cfg["mode"] == "observe"
    assert list(tmp_path.glob("config.json.bad"))


def test_save_then_load_roundtrip(tmp_path):
    cfg = load_config(tmp_path)
    cfg["mode"] = "enforce"
    save_config(tmp_path, cfg)
    assert load_config(tmp_path)["mode"] == "enforce"
    assert not list(tmp_path.glob("*.tmp"))
