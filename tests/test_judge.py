from pathlib import Path

from agent.judge import Rules, host_matches, judge, load_rules, match_domain


def rules(**kw) -> Rules:
    base = dict(
        domains=("4399.com", "*.poki.com"),
        allow=("canvas.example.edu",),
        keywords=("4399小游戏",),
        weights={"canvas_ratio": 10, "fps": 10, "engine": 30,
                 "webgl": 20, "pointer_lock": 20, "no_scroll": 10},
        threshold=40,
    )
    base.update(kw)
    return Rules(**base)


def test_host_matches_exact_and_subdomain():
    assert host_matches("4399.com", "4399.com")
    assert host_matches("www.4399.com", "4399.com")
    assert not host_matches("foo4399.com", "4399.com")


def test_host_matches_wildcard():
    assert host_matches("poki.com", "*.poki.com")
    assert host_matches("a.b.poki.com", "*.poki.com")
    assert not host_matches("notpoki.com", "*.poki.com")


def test_match_domain_uses_hostname_only():
    assert match_domain("https://www.4399.com/flash/x.htm", ("4399.com",)) == "4399.com"
    assert match_domain("https://evil.com/?u=4399.com", ("4399.com",)) is None
    assert match_domain("not a url", ("4399.com",)) is None


def test_allow_list_wins_over_blocklist():
    v = judge("https://www.4399.com/x", "", None, rules(allow=("www.4399.com",)))
    assert not v.is_game and v.reason == "allow"


def test_domain_hit_blocks():
    v = judge("https://www.4399.com/x", "随便", None, rules())
    assert v.is_game and v.reason == "domain"


def test_title_keyword_blocks():
    v = judge("https://unknown.example/x", "4399小游戏 - 无敌版", None, rules())
    assert v.is_game and v.reason == "title"


def test_score_below_threshold_does_not_block():
    feats = {"canvas_ratio": 0.9, "fps": 60}
    v = judge("https://unknown.example/x", "", feats, rules())
    assert not v.is_game and v.score == 20 and v.reason == "below-threshold"


def test_score_at_threshold_blocks():
    feats = {"canvas_ratio": 0.9, "fps": 60, "engines": ["Phaser"]}
    v = judge("https://unknown.example/x", "", feats, rules())
    assert v.is_game and v.score == 50 and "engine:Phaser" in v.hits


def test_no_signal_is_not_game():
    v = judge("https://unknown.example/x", "文档", None, rules())
    assert not v.is_game and v.reason == "no-signal"


def test_load_rules_reads_files(tmp_path: Path):
    (tmp_path / "rules").mkdir()
    (tmp_path / "rules" / "game-domains.txt").write_text(
        "#4399小游戏\n4399.com\n*.poki.com\n// 这是注释\n", encoding="utf-8"
    )
    (tmp_path / "rules" / "allow-domains.txt").write_text("canvas.example.edu\n", encoding="utf-8")
    (tmp_path / "rules" / "heuristics.json").write_text(
        '{"canvas_ratio": 10, "fps": 10, "engine": 30, "webgl": 20, '
        '"pointer_lock": 20, "no_scroll": 10}', encoding="utf-8"
    )
    r = load_rules(tmp_path, threshold=45)
    assert r.domains == ("4399.com", "*.poki.com")
    assert r.keywords == ("4399小游戏",)
    assert r.allow == ("canvas.example.edu",)
    assert r.threshold == 45
    assert r.weights["engine"] == 30


def test_load_rules_tolerates_missing_files(tmp_path: Path):
    r = load_rules(tmp_path, threshold=40)
    assert r.domains == () and r.allow == () and r.weights["engine"] == 30
