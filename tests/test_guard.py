import json
from pathlib import Path

from agent.auth import hash_secret
from agent.judge import Rules
from agent.ledger import Ledger
from agent.main import Guard


class FakeChannel:
    def __init__(self):
        self.sent = []

    def send(self, obj):
        self.sent.append(obj)


class FakePlayer:
    instances = []
    durations = {}

    def __init__(self, video, snapshot):
        self.video = video
        self.snapshot = snapshot
        self.pos = 0.0
        self.started = False
        self.stopped = False
        self.ensure_calls = 0
        FakePlayer.instances.append(self)

    def ensure(self):
        self.ensure_calls += 1
        self.started = True
        return True

    def read_snapshot(self):
        if not self.started or self.stopped:
            return None
        dur = FakePlayer.durations.get(Path(self.video).name, 100.0)
        return {"pos": self.pos, "dur": dur, "speed": 1.0,
                "pause": False, "eof": False, "loaded": True}

    def alive(self):
        return self.started and not self.stopped

    def stop(self):
        self.stopped = True


class FakeHotkeys:
    def __init__(self, names):
        self.names = names
        self.installed = False
        self.panic = False

    def install(self, timeout=2.0):
        self.installed = True
        return True

    def uninstall(self):
        self.installed = False

    def panic_pressed(self):
        return self.panic


GAME_RULES = Rules(
    domains=("game.test",), allow=(), keywords=("4399小游戏",),
    weights={"canvas_ratio": 10, "fps": 10, "engine": 30,
             "webgl": 20, "pointer_lock": 20, "no_scroll": 10},
    threshold=40,
)


def build(tmp_path: Path, mode="enforce", setup_fn=None, with_password=True,
          min_video_seconds=0, allowlist=None, block_mode="video"):
    base = tmp_path
    (base / "videos").mkdir(exist_ok=True)
    (base / "videos" / "a.mp4").write_bytes(b"x")
    cfg = {
        "mode": mode, "blockMode": block_mode,
        "completeRatio": 0.95, "passMinutes": 20,
        "minVideoSeconds": min_video_seconds,
        "videoAllowlist": allowlist or [],
        "passDailyMaxMinutes": 120, "blockedHotkeys": ["ALT+F4"],
        "password_hash": hash_secret("hunter22") if with_password else "",
        "recovery_hash": hash_secret("AAAABBBBCCCCDDDD") if with_password else "",
    }
    (base / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
    clock = {"t": 1000.0}
    channel = FakeChannel()
    holder = {}

    guard = Guard(
        base=base, channel=channel, now_fn=lambda: clock["t"],
        rules=GAME_RULES,
        ledger=Ledger(base / "state" / "state.json", now_fn=lambda: clock["t"]),
        player_factory=lambda video, snapshot: FakePlayer(video, snapshot),
        hotkey_factory=FakeHotkeys,
        setup_fn=setup_fn,
    )
    holder["guard"] = guard
    return guard, channel, clock


def report(url="https://game.test/x", title="", features=None):
    return {"type": "report", "url": url, "title": title,
            "tabId": 7, "features": features}


def watch(guard, clock, seconds, player=None):
    """推进假时钟并 tick，模拟真实播放（每秒 +1.0s 进度）。

    返回 tick() 产出的出站消息（Guard 只在 run() 里真正发送）。
    """
    out = []
    for _ in range(seconds):
        clock["t"] += 1
        if player is not None:
            player.pos += 1.0
        out.extend(guard.tick())
    return out


def test_observe_mode_never_blocks(tmp_path):
    guard, channel, _ = build(tmp_path, mode="observe")
    assert guard.handle(report()) == []
    assert guard.state == "idle"
    assert not FakePlayer.instances or not FakePlayer.instances[-1].started


def test_game_in_enforce_mode_blocks_and_starts_player(tmp_path):
    guard, channel, _ = build(tmp_path)
    out = guard.handle(report())
    assert {"type": "block", "tabId": 7} in out
    assert guard.state == "lock"
    assert FakePlayer.instances[-1].started
    assert guard.hotkeys.installed


def test_non_game_does_not_block(tmp_path):
    guard, _, _ = build(tmp_path)
    assert guard.handle(report(url="https://docs.python.org/")) == []
    assert guard.state == "idle"


def test_progress_to_completion_grants_pass_and_stops_player(tmp_path):
    guard, channel, clock = build(tmp_path)
    guard.handle(report())
    player = FakePlayer.instances[-1]
    sent = watch(guard, clock, 96, player)
    assert guard.state == "pass"
    assert player.stopped
    assert guard.hotkeys is None
    assert any(m.get("type") == "unblock" for m in sent)
    assert any(m.get("type") == "pass" for m in sent)


def test_pass_expiry_returns_to_idle(tmp_path):
    guard, _, clock = build(tmp_path)
    guard.handle(report())
    player = FakePlayer.instances[-1]
    watch(guard, clock, 96, player)
    assert guard.state == "pass"
    clock["t"] += 21 * 60
    guard.tick()
    assert guard.state == "idle"


def test_no_videos_means_error_not_lock(tmp_path):
    guard, channel, _ = build(tmp_path)
    for path in (tmp_path / "videos").iterdir():
        path.unlink()
    out = guard.handle(report())
    assert out == []
    assert guard.state == "error"


def test_unlock_with_password_releases_lock(tmp_path):
    guard, channel, _ = build(tmp_path)
    guard.handle(report())
    assert guard.state == "lock"
    out = guard.handle({"type": "unlock", "secret": "hunter22",
                        "action": "release"})
    assert out[0]["type"] == "unlocked"
    assert guard.state == "idle"


def test_unlock_with_wrong_password_stays_locked(tmp_path):
    guard, channel, _ = build(tmp_path)
    guard.handle(report())
    out = guard.handle({"type": "unlock", "secret": "nope",
                        "action": "release"})
    assert out[0]["type"] == "unlock-failed"
    assert guard.state == "lock"


def test_first_lock_requires_setup(tmp_path):
    guard, _, _ = build(tmp_path, with_password=False,
                        setup_fn=lambda: {"password": "hunter22",
                                          "recovery_code": "AAAA-BBBB-CCCC-DDDD"})
    guard.handle(report())
    assert guard.cfg["password_hash"]
    assert guard.cfg["recovery_hash"]
    assert guard.state == "lock"


def test_setup_abort_prevents_lock(tmp_path):
    guard, _, _ = build(tmp_path, with_password=False, setup_fn=lambda: None)
    assert guard.handle(report()) == []
    assert guard.state == "setup"


def test_speed_change_is_logged_as_violation(tmp_path):
    guard, _, clock = build(tmp_path)
    guard.handle(report())
    player = FakePlayer.instances[-1]

    def fast_snapshot():
        return {"pos": player.pos, "dur": 100.0, "speed": 2.0,
                "pause": False, "eof": False, "loaded": True}

    player.read_snapshot = fast_snapshot
    for _ in range(3):
        clock["t"] += 1
        guard.tick()
    assert guard.state == "idle"


def test_run_polls_without_incoming_messages(tmp_path):
    """回归：主循环不能阻塞在 recv() 上，否则播放期间永远不轮询进度。"""
    clock = {"t": 1000.0}

    def now():
        clock["t"] += 6.0
        return clock["t"]

    (tmp_path / "videos").mkdir(exist_ok=True)
    (tmp_path / "videos" / "a.mp4").write_bytes(b"x")
    (tmp_path / "config.json").write_text(json.dumps({
        "mode": "enforce", "passMinutes": 20, "passDailyMaxMinutes": 120,
        "completeRatio": 0.95, "minVideoSeconds": 0, "blockMode": "video",
        "videoAllowlist": [], "blockedHotkeys": ["ALT+F4"],
        "password_hash": hash_secret("hunter22"),
        "recovery_hash": hash_secret("AAAABBBBCCCCDDDD"),
    }), encoding="utf-8")

    class AutoPlayer(FakePlayer):
        def read_snapshot(self):
            if not self.started or self.stopped:
                return None
            self.pos += 1.0
            return {"pos": self.pos, "dur": 100.0, "speed": 1.0,
                    "pause": False, "eof": False, "loaded": True}

    class OneShotChannel:
        def __init__(self):
            self.sent = []
            self.queue = [
                {"type": "report", "url": "https://game.test/x", "tabId": 3},
                None,        # 端口关闭，但此时处于 lock → ORPHAN_LOCK
            ]

        def recv(self):
            return self.queue.pop(0) if self.queue else None

        def send(self, obj):
            self.sent.append(obj)

    channel = OneShotChannel()
    guard = Guard(
        base=tmp_path, channel=channel, now_fn=now,
        rules=GAME_RULES,
        ledger=Ledger(tmp_path / "state" / "state.json", now_fn=now),
        player_factory=lambda video, snapshot: AutoPlayer(video, snapshot),
        hotkey_factory=FakeHotkeys,
        poll_interval=0.0,
    )
    assert guard.run() == 0
    assert any(m.get("type") == "pass" for m in channel.sent)


def test_eof_completes_even_if_last_sample_is_below_ratio(tmp_path):
    """短视频在最后一次采样前播完：EOF 且只差 <2s 时补足到片长。"""
    guard, _, clock = build(tmp_path)
    guard.handle(report())
    player = FakePlayer.instances[-1]

    def snapshot(dur=10.0, eof=False):
        return {"pos": player.pos, "dur": dur, "speed": 1.0,
                "pause": False, "eof": eof, "loaded": True}

    player.read_snapshot = snapshot
    out = []
    for _ in range(9):                       # 1.0 → 9.0，每秒 +1.0（合法）
        clock["t"] += 1
        player.pos += 1.0
        out.extend(guard.tick())
    clock["t"] += 1
    player.pos = 9.4                         # 9.4 < 9.5（95%），还没过关
    out.extend(guard.tick())
    assert guard.state == "lock"
    clock["t"] += 1
    player.pos = 9.9                         # 离结尾 0.1s，标记 EOF
    player.read_snapshot = lambda: snapshot(eof=True)
    out.extend(guard.tick())
    assert guard.state == "pass"
    assert any(m.get("type") == "pass" for m in out)


def test_eof_far_from_end_is_still_rejected(tmp_path):
    guard, _, clock = build(tmp_path)
    guard.handle(report())
    player = FakePlayer.instances[-1]

    def lying_snapshot():
        return {"pos": 10.0, "dur": 100.0, "speed": 1.0,
                "pause": False, "eof": True, "loaded": True}

    player.read_snapshot = lying_snapshot
    for _ in range(4):
        clock["t"] += 1
        guard.tick()
    assert guard.state == "idle"          # 3 次违规 → 解锁，没拿到通行证


def test_pause_at_eof_is_not_a_violation(tmp_path):
    """回归：mpv --keep-open 播完会自动 pause，这不能被当成 seeking/违规。"""
    guard, _, clock = build(tmp_path)
    guard.handle(report())
    player = FakePlayer.instances[-1]

    def snapshot():
        return {"pos": player.pos, "dur": 10.0, "speed": 1.0,
                "pause": player.pos >= 9.9, "eof": player.pos >= 9.9,
                "loaded": True}

    player.read_snapshot = snapshot
    out = []
    for _ in range(10):
        clock["t"] += 1
        player.pos = min(9.9, player.pos + 1.0)
        out.extend(guard.tick())
    assert guard.state == "pass"
    assert any(m.get("type") == "pass" for m in out)


def test_panic_hold_unlocks_with_password(tmp_path):
    guard, _, clock = build(tmp_path)
    guard.handle(report())
    guard.hotkeys.panic = True
    guard._unlock_prompt = lambda: {"secret": "hunter22", "action": "release"}
    for _ in range(6):
        clock["t"] += 1
        guard.tick()
    assert guard.state == "idle"


def test_panic_with_wrong_password_keeps_lock(tmp_path):
    guard, _, clock = build(tmp_path)
    guard.handle(report())
    guard.hotkeys.panic = True
    guard._unlock_prompt = lambda: {"secret": "nope", "action": "release"}
    for _ in range(6):
        clock["t"] += 1
        guard.tick()
    assert guard.state == "lock"


def test_degraded_mode_blocks_browser_by_title(tmp_path):
    """扩展掉线时，靠前台窗口标题关键词兜底。"""
    from agent.winapi import ForegroundInfo

    guard, _, clock = build(tmp_path)
    clock["t"] += 31
    guard.on_foreground(ForegroundInfo(1, 2, "4399小游戏 - 无敌版", "firefox.exe"))
    out = guard.tick()
    assert guard.state == "lock"
    assert out == []          # 降级路径没有 tabId，不下 block 指令


def test_degraded_mode_ignores_recent_reports(tmp_path):
    from agent.winapi import ForegroundInfo

    guard, _, _ = build(tmp_path)
    guard.handle(report(url="https://docs.python.org/"))
    guard.on_foreground(ForegroundInfo(1, 2, "4399小游戏 - 无敌版", "firefox.exe"))
    guard.tick()
    assert guard.state == "idle"


def test_degraded_mode_ignores_non_browser(tmp_path):
    from agent.winapi import ForegroundInfo

    guard, _, clock = build(tmp_path)
    clock["t"] += 31
    guard.on_foreground(ForegroundInfo(1, 2, "4399小游戏", "code.exe"))
    guard.tick()
    assert guard.state == "idle"


def test_start_watcher_uses_injected_factory(tmp_path):
    started = {}

    class FakeWatcher:
        def __init__(self, cb):
            self.cb = cb

        def start(self):
            started["yes"] = True

    guard, _, _ = build(tmp_path)
    guard._watcher_factory = FakeWatcher
    guard.start_watcher()
    assert started.get("yes") is True
    assert guard.watcher is not None


def test_observe_mode_auto_promotes_after_n_days(tmp_path):
    guard, _, clock = build(tmp_path, mode="observe")
    assert guard.cfg["mode"] == "observe"
    assert guard.ledger.state.get("observe_started_at") == clock["t"]
    clock["t"] += 3 * 86400 + 1
    guard.tick()
    assert guard.cfg["mode"] == "enforce"
    assert json.loads((tmp_path / "config.json").read_text(encoding="utf-8"))["mode"] == "enforce"


def test_observe_mode_does_not_promote_early(tmp_path):
    guard, _, clock = build(tmp_path, mode="observe")
    clock["t"] += 2 * 86400
    guard.tick()
    assert guard.cfg["mode"] == "observe"


def test_short_video_is_skipped_and_next_is_used(tmp_path):
    (tmp_path / "videos").mkdir(exist_ok=True)
    (tmp_path / "videos" / "a_short.mp4").write_bytes(b"x")
    (tmp_path / "videos" / "b_long.mp4").write_bytes(b"x")
    FakePlayer.durations = {"a_short.mp4": 10.0, "b_long.mp4": 600.0}
    guard, _, _ = build(tmp_path, min_video_seconds=300)
    guard.handle(report())
    assert guard.state == "lock"
    assert guard.current_video == "b_long.mp4"
    assert guard.ledger.state["video_meta"]["a_short.mp4"]["dur"] == 10.0


def test_all_videos_too_short_means_error(tmp_path):
    (tmp_path / "videos").mkdir(exist_ok=True)
    (tmp_path / "videos" / "tiny.mp4").write_bytes(b"x")
    FakePlayer.durations = {"tiny.mp4": 8.0}
    guard, _, _ = build(tmp_path, min_video_seconds=300)
    assert guard.handle(report()) == []
    assert guard.state == "error"


def test_allowlist_blocks_unlisted_videos(tmp_path):
    (tmp_path / "videos").mkdir(exist_ok=True)
    (tmp_path / "videos" / "approved.mp4").write_bytes(b"x")
    (tmp_path / "videos" / "sneaky.mp4").write_bytes(b"x")
    FakePlayer.durations = {"approved.mp4": 600.0, "sneaky.mp4": 600.0}
    guard, _, _ = build(tmp_path, allowlist=["approved.mp4"])
    guard.handle(report())
    assert guard.current_video == "approved.mp4"


def test_allowlist_with_nothing_matching_errors(tmp_path):
    guard, _, _ = build(tmp_path, allowlist=["does-not-exist.mp4"])
    assert guard.handle(report()) == []
    assert guard.state == "error"


# ---------------- 页面模式 + 游戏时长额度 ----------------

def use_quota(guard, seconds, bonus=0.0):
    guard.ledger.state["play"] = {"date": guard._today(),
                                  "seconds": float(seconds),
                                  "bonusSeconds": float(bonus)}
    guard.ledger.save()


def test_quota_available_allows_game_and_tells_extension(tmp_path):
    FakePlayer.instances.clear()
    guard, _, _ = build(tmp_path, block_mode="page")
    out = guard.handle(report())
    assert out and out[0]["type"] == "verdict"
    assert out[0]["decision"] == "allow"
    assert out[0]["remainingSeconds"] == 60 * 60
    assert guard.state == "idle"              # 没锁定，不需要播放器
    assert FakePlayer.instances == []


def test_quota_used_blocks_with_action(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    use_quota(guard, 60 * 60)                  # 60 分钟用完
    out = guard.handle(report())
    assert out[0]["type"] == "block"
    assert out[0]["action"] == "page"
    assert out[0]["reason"] == "domain"


def test_page_mode_block_needs_no_videos(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    for path in (tmp_path / "videos").iterdir():
        path.unlink()
    use_quota(guard, 60 * 60)
    assert guard.handle(report())[0]["type"] == "block"


def test_play_tick_accumulates_with_clamp(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    guard.handle({"type": "playTick", "seconds": 30})
    guard.handle({"type": "playTick", "seconds": 30})
    assert guard._play_seconds() == 60
    guard.handle({"type": "playTick", "seconds": 9999})    # 伪造超长上报
    assert guard._play_seconds() == 150                      # 9999 被截成 90


def test_play_tick_never_exceeds_quota(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    use_quota(guard, 60 * 60 - 10)             # 只剩 10 秒
    guard.handle({"type": "playTick", "seconds": 30})
    assert guard._play_seconds() == 60 * 60    # 不许超额度


def test_play_tick_resets_on_new_day(tmp_path):
    guard, _, clock = build(tmp_path, block_mode="page")
    guard.handle({"type": "playTick", "seconds": 30})
    clock["t"] += 86400
    assert guard._play_seconds() == 0


def test_unlock_adds_bonus_quota(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    use_quota(guard, 60 * 60)
    assert guard.handle(report())[0]["type"] == "block"
    guard.handle(report())                      # 进入 lock
    out = guard.handle({"type": "unlock", "secret": "hunter22",
                        "action": "release"})
    assert out[0]["type"] == "unlocked"
    assert out[0]["minutes"] == 20
    # 额度被追加，游戏重新放行
    assert guard.handle(report())[0]["decision"] == "allow"


def test_unlock_with_wrong_password_stays_locked(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    use_quota(guard, 60 * 60)
    guard.handle(report())
    out = guard.handle({"type": "unlock", "secret": "nope", "action": "release"})
    assert out[0]["type"] == "unlock-failed"


def test_block_action_blank(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="blank")
    use_quota(guard, 60 * 60)
    assert guard.handle(report())[0]["action"] == "blank"


def test_block_action_close(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="close")
    use_quota(guard, 60 * 60)
    assert guard.handle(report())[0]["action"] == "close"


def test_hello_reports_play_state(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    guard.handle({"type": "playTick", "seconds": 60})
    hello = guard.handle({"type": "hello"})[0]
    assert hello["playSeconds"] == 60
    assert hello["dailyGameMinutes"] == 60
    assert hello["quotaMet"] is False
    assert hello["blockMode"] == "page"


def test_page_mode_counts_hits_per_day(tmp_path):
    guard, _, clock = build(tmp_path, block_mode="page")
    use_quota(guard, 60 * 60)
    first = guard.handle(report())
    second = guard.handle(report())
    assert first[0]["count"] == 1
    assert second[0]["count"] == 2
    clock["t"] += 86400
    use_quota(guard, 60 * 60)          # 新的一天：额度重置，再玩完才会拦
    third = guard.handle(report())
    assert third[0]["count"] == 1


def test_page_mode_daemon_exits_when_browser_closes(tmp_path):
    """页面模式下没有播放器要守护，端口关闭应立刻退出（不能变僵尸进程）。"""
    class CloseChannel:
        def __init__(self):
            self.sent = []
            self.queue = [{"type": "report", "url": "https://game.test/x", "tabId": 1},
                          None]

        def recv(self):
            return self.queue.pop(0) if self.queue else None

        def send(self, obj):
            self.sent.append(obj)

    guard, _, _ = build(tmp_path, block_mode="page")
    use_quota(guard, 60 * 60)
    channel = CloseChannel()
    guard.channel = channel
    assert guard.run() == 0
    assert any(m.get("type") == "block" for m in channel.sent)


def test_zero_daily_quota_blocks_everything(tmp_path):
    """额度 0 = 全天禁止（不是不限制）。"""
    guard, _, _ = build(tmp_path, block_mode="page")
    guard.cfg["dailyGameMinutes"] = 0
    out = guard.handle(report())
    assert out[0]["type"] == "block"
    assert guard._play_quota_met() is True


def test_zero_quota_can_be_extended_by_unlock(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    guard.cfg["dailyGameMinutes"] = 0
    guard.handle(report())
    guard.handle({"type": "unlock", "secret": "hunter22", "action": "release"})
    assert guard.handle(report())[0]["decision"] == "allow"


# ---------------- 家长后台（native 通道） ----------------

def test_get_config_payload(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    out = guard.handle({"type": "getConfig", "reqId": "r1"})[0]
    assert out["type"] == "config" and out["reqId"] == "r1"
    assert out["blockMode"] == "page"
    assert out["dailyGameMinutes"] == 60
    assert "games" in out and "allow" in out


def test_set_config_applies_and_persists(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    out = guard.handle({"type": "setConfig", "reqId": "r2",
                        "patch": {"dailyGameMinutes": 90,
                                  "blockMode": "blank"}})[0]
    assert out["type"] == "config"
    assert out["dailyGameMinutes"] == 90 and out["blockMode"] == "blank"
    saved = json.loads((tmp_path / "config.json").read_text(encoding="utf-8"))
    assert saved["dailyGameMinutes"] == 90


def test_set_config_rejects_bad_values(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    out = guard.handle({"type": "setConfig", "reqId": "r3",
                        "patch": {"dailyGameMinutes": 9999}})[0]
    assert out["type"] == "config-error"
    assert out["errors"]
    assert guard.cfg["dailyGameMinutes"] == 60          # 未改动


def test_set_domains_writes_file_and_reloads(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    out = guard.handle({"type": "setDomains", "reqId": "r4", "kind": "game",
                        "domains": ["https://WWW.NewGame.com/x", "bad domain"]})[0]
    assert out["type"] == "config"
    assert "www.newgame.com" in out["games"]
    assert out["ignored"] == ["bad domain"]
    text = (tmp_path / "rules" / "game-domains.txt").read_text(encoding="utf-8")
    assert "www.newgame.com" in text
    assert "www.newgame.com" in guard.rules.domains      # 已热加载


def test_set_domains_rejects_unknown_kind(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    out = guard.handle({"type": "setDomains", "kind": "oops", "domains": []})[0]
    assert out["type"] == "config-error"


def test_reset_today_clears_play_seconds(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    guard.handle({"type": "playTick", "seconds": 90})
    assert guard._play_seconds() == 90
    out = guard.handle({"type": "resetToday", "reqId": "r5"})[0]
    assert out["playSeconds"] == 0


def test_verify_secret_does_not_grant_quota(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    before = guard._play_quota_seconds()
    out = guard.handle({"type": "verifySecret", "secret": "hunter22"})[0]
    assert out["ok"] is True
    assert guard._play_quota_seconds() == before          # 没加额度


def test_verify_secret_wrong(tmp_path):
    guard, _, _ = build(tmp_path, block_mode="page")
    out = guard.handle({"type": "verifySecret", "secret": "nope"})[0]
    assert out["ok"] is False and out["reason"] == "bad-secret"
