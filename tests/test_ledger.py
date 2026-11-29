from agent.ledger import Ledger, accept_sample

CUR = "vid-a"
RATIO = 0.95


def test_accepts_plausible_progress():
    ok, why = accept_sample(prev=0.0, played=1.0, dt=1.0, rate=1.0,
                            seeking=False, video_id=CUR, current_id=CUR,
                            complete_ratio=RATIO)
    assert ok and why == "ok"


def test_rejects_impossible_jump():
    ok, why = accept_sample(prev=0.0, played=30.0, dt=1.0, rate=1.0,
                            seeking=False, video_id=CUR, current_id=CUR,
                            complete_ratio=RATIO)
    assert not ok and why == "delta-too-large"


def test_rejects_negative_or_backwards():
    ok, why = accept_sample(prev=10.0, played=9.0, dt=1.0, rate=1.0,
                            seeking=False, video_id=CUR, current_id=CUR,
                            complete_ratio=RATIO)
    assert not ok and why == "non-monotonic"


def test_rejects_rate_change():
    ok, why = accept_sample(prev=0.0, played=2.0, dt=1.0, rate=2.0,
                            seeking=False, video_id=CUR, current_id=CUR,
                            complete_ratio=RATIO)
    assert not ok and why == "bad-rate"


def test_rejects_seeking():
    ok, why = accept_sample(prev=0.0, played=1.0, dt=2.0, rate=1.0,
                            seeking=True, video_id=CUR, current_id=CUR,
                            complete_ratio=RATIO)
    assert not ok and why == "seeking"


def test_rejects_wrong_video():
    ok, why = accept_sample(prev=0.0, played=1.0, dt=1.0, rate=1.0,
                            seeking=False, video_id="other", current_id=CUR,
                            complete_ratio=RATIO)
    assert not ok and why == "wrong-video"


def test_ledger_completes_at_95_percent(tmp_path):
    clock = {"t": 1000.0}
    led = Ledger(tmp_path / "state.json", now_fn=lambda: clock["t"])
    played = 0.0
    done = False
    for _ in range(95):
        clock["t"] += 1
        played += 1.0
        done = led.record(video_id=CUR, current_id=CUR, duration=100.0,
                          played=played, dt=1.0, rate=1.0, seeking=False)["complete"]
    assert done


def test_ledger_not_complete_at_94_percent(tmp_path):
    clock = {"t": 1000.0}
    led = Ledger(tmp_path / "state.json", now_fn=lambda: clock["t"])
    played = 0.0
    res = None
    for _ in range(94):
        clock["t"] += 1
        played += 1.0
        res = led.record(video_id=CUR, current_id=CUR, duration=100.0,
                         played=played, dt=1.0, rate=1.0, seeking=False)
    assert res is not None and not res["complete"]


def test_ledger_persists_and_resumes(tmp_path):
    path = tmp_path / "state.json"
    clock = {"t": 1000.0}
    led = Ledger(path, now_fn=lambda: clock["t"])
    led.record(video_id=CUR, current_id=CUR, duration=100.0,
               played=10.0, dt=10.0, rate=1.0, seeking=False)
    led2 = Ledger(path, now_fn=lambda: clock["t"])
    assert led2.video_state(CUR)["watched"] == 10.0


def test_pass_window(tmp_path):
    clock = {"t": 1000.0}
    led = Ledger(tmp_path / "state.json", now_fn=lambda: clock["t"])
    led.grant_pass(20)
    assert led.pass_active()
    clock["t"] += 21 * 60
    assert not led.pass_active()


def test_daily_cap_shortens_pass(tmp_path):
    clock = {"t": 1000.0}
    led = Ledger(tmp_path / "state.json", now_fn=lambda: clock["t"],
                 pass_daily_max_minutes=30)
    assert led.grant_pass(20)["minutes"] == 20
    assert led.grant_pass(20)["minutes"] == 5     # 本日已用 40 分钟 > 30


def test_pick_video_prefers_unfinished_then_least_played(tmp_path):
    clock = {"t": 1000.0}
    led = Ledger(tmp_path / "state.json", now_fn=lambda: clock["t"])
    videos = [("a", "/v/a.mp4"), ("b", "/v/b.mp4"), ("c", "/v/c.mp4")]
    led.record(video_id="a", current_id="a", duration=10.0,
               played=10.0, dt=10.0, rate=1.0, seeking=False)
    led.mark_complete("a")
    led.record(video_id="b", current_id="b", duration=10.0,
               played=5.0, dt=5.0, rate=1.0, seeking=False)
    assert led.pick_video(videos) == "c"
    led.mark_complete("c")
    assert led.pick_video(videos) == "b"


def test_custom_complete_ratio(tmp_path):
    clock = {"t": 1000.0}
    led = Ledger(tmp_path / "state.json", now_fn=lambda: clock["t"])
    res = led.record(video_id="a", current_id="a", duration=100.0,
                     played=50.0, dt=50.0, rate=1.0, seeking=False,
                     complete_ratio=0.5)
    assert res["complete"]


def test_ratio_comes_from_accept_sample():
    ok, why = accept_sample(prev=0.0, played=100.0, dt=100.0, rate=1.0,
                            seeking=False, video_id="a", current_id="a",
                            complete_ratio=0.95, duration=100.0)
    assert ok and why == "complete"


def test_default_ratio_still_95(tmp_path):
    clock = {"t": 1000.0}
    led = Ledger(tmp_path / "state.json", now_fn=lambda: clock["t"])
    res = led.record(video_id="a", current_id="a", duration=100.0,
                     played=94.0, dt=94.0, rate=1.0, seeking=False)
    assert not res["complete"]
