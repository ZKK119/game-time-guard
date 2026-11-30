from agent.settings import (apply_settings, normalize_domain,
                            play_today_bonus, play_today_seconds)


def base():
    return {"mode": "enforce", "blockMode": "page", "dailyGameMinutes": 60,
            "passMinutes": 30, "scoreThreshold": 40}


def test_valid_settings_are_applied():
    out, errors = apply_settings(base(), daily_game_minutes=90,
                                 block_mode="blank", pass_minutes=15,
                                 score_threshold=30, mode="observe")
    assert errors == []
    assert out["dailyGameMinutes"] == 90
    assert out["blockMode"] == "blank"
    assert out["passMinutes"] == 15
    assert out["scoreThreshold"] == 30
    assert out["mode"] == "observe"


def test_invalid_settings_are_rejected_and_not_applied():
    out, errors = apply_settings(base(), daily_game_minutes=9999,
                                 block_mode="die", pass_minutes=1,
                                 score_threshold=-1, mode="x")
    assert len(errors) == 5
    assert out == base()          # 一个都没写进去


def test_zero_minutes_is_allowed_but_negative_is_not():
    out, errors = apply_settings(base(), daily_game_minutes=0)
    assert errors == [] and out["dailyGameMinutes"] == 0
    out, errors = apply_settings(base(), daily_game_minutes=-1)
    assert errors and out["dailyGameMinutes"] == 60


def test_domain_normalization():
    assert normalize_domain("https://WWW.4399.com:8080/x") == "www.4399.com"
    assert normalize_domain("  4399.com  ") == "4399.com"
    assert normalize_domain("bad domain") is None
    assert normalize_domain("localhost") is None      # 必须有小数点
    assert normalize_domain("") is None


def test_play_today_seconds_respects_date():
    state = {"play": {"date": "2026-11-30", "seconds": 120.0, "bonusSeconds": 600.0}}
    assert play_today_seconds(state, "2026-11-30") == 120.0
    assert play_today_seconds(state, "2026-12-01") == 0.0
    assert play_today_bonus(state, "2026-11-30") == 600.0
