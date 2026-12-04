from __future__ import annotations

import argparse
import os
import queue
import sys
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path

from agent import judge as judge_mod
from agent.auth import AttemptLimiter, normalize_recovery, verify_secret
from agent.config import load_config, save_config
from agent.domain_files import read_domains, sanitize_domains, write_domains
from agent.settings import apply_settings
from agent.hold import HoldTracker
from agent.hotkeys import KeyboardBlocker
from agent.ledger import Ledger
from agent.mpv_player import MpvPlayer
from agent.native import Duplex
from agent.setup_ui import apply_setup

VIDEO_EXTS = (".mp4", ".webm", ".m4v", ".mkv", ".avi", ".rmvb", ".wmv", ".flv", ".mov")
MAX_VIOLATIONS = 3
MAX_RELAUNCH = 10


class Guard:
    def __init__(self, *, base: Path, channel, now_fn=time.time, rules=None,
                 ledger=None, player_factory=None, hotkey_factory=KeyboardBlocker,
                 setup_fn=None, unlock_prompt=None, watcher_factory=None,
                 mpv_path=None, poll_interval: float = 0.25):
        self.base = Path(base)
        self.channel = channel
        self._now = now_fn
        self.cfg = load_config(self.base)
        self.rules = rules if rules is not None else judge_mod.load_rules(
            self.base, threshold=int(self.cfg["scoreThreshold"]))
        self.ledger = ledger if ledger is not None else Ledger(
            self.base / "state" / "state.json", now_fn=now_fn,
            pass_daily_max_minutes=int(self.cfg["passDailyMaxMinutes"]),
        )
        self._player_factory = player_factory or (
            lambda video, snapshot: MpvPlayer(video=video, snapshot=snapshot,
                                              mpv=mpv_path))
        self._hotkey_factory = hotkey_factory
        self._setup_fn = setup_fn
        self._unlock_prompt = unlock_prompt
        self._watcher_factory = watcher_factory
        self.watcher = None
        self.player = None
        self.hotkeys = None
        self.state = "idle"
        self.current_video = None
        self.current_path = None
        self.exit_requested = False
        self.last_report_at = 0.0
        self._snapshot = self.base / "state" / "mpv-snapshot.json"
        self._events: queue.Queue = queue.Queue()
        self.limiter = AttemptLimiter(now_fn=now_fn)
        self._last_poll = 0.0
        self._last_sample_at = 0.0
        self._violations = 0
        self._relaunch = 0
        self._last_snapshot_at = 0.0
        self._poll_interval = poll_interval
        self._hold = HoldTracker(
            hold_seconds=float(self.cfg["panic"]["holdMs"]) / 1000.0)
        self._videos = self._scan_videos()
        self._maybe_promote()

    # ---------- 视频 ----------
    def _scan_videos(self) -> list[tuple[str, str]]:
        folder = self.base / "videos"
        folder.mkdir(parents=True, exist_ok=True)
        out = []
        for path in sorted(folder.rglob("*")):
            if path.is_file() and path.suffix.lower() in VIDEO_EXTS:
                vid = path.relative_to(folder).as_posix()
                out.append((vid, str(path)))
        return out

    # ---------- 消息 ----------
    def handle(self, msg: dict) -> list[dict]:
        kind = msg.get("type")
        if kind == "hello":
            return [{"type": "hello", "mode": self.cfg["mode"],
                     "state": self.state,
                     "blockMode": self.cfg.get("blockMode", "page"),
                     "dailyGameMinutes": int(self.cfg.get("dailyGameMinutes") or 0),
                     "playSeconds": self._play_seconds(),
                     "quotaMet": self._play_quota_met()}]
        if kind == "report":
            return self._on_report(msg)
        if kind == "unlock":
            return self._on_unlock(msg)
        if kind == "playTick":
            return self._on_play_tick(msg)
        if kind == "getConfig":
            return [{"type": "config", "reqId": msg.get("reqId"),
                     **self._config_payload()}]
        if kind == "setConfig":
            return self._on_set_config(msg)
        if kind == "setDomains":
            return self._on_set_domains(msg)
        if kind == "resetToday":
            return self._on_reset_today(msg)
        if kind == "verifySecret":
            return self._on_verify_secret(msg)
        if kind == "status":
            return [{"type": "status", "state": self.state,
                     "passRemaining": self.ledger.pass_remaining()}]
        return []

    def _on_report(self, msg: dict) -> list[dict]:
        self.last_report_at = self._now()
        url = str(msg.get("url", ""))
        title = str(msg.get("title", ""))
        features = msg.get("features") or None
        verdict = judge_mod.judge(url, title, features, self.rules)
        self._log(f"report {url} verdict={verdict.reason} "
                  f"score={verdict.score} hits={verdict.hits}")
        if self.state == "pass" and self.ledger.pass_active():
            return []
        if self.cfg["mode"] != "enforce":
            return []
        if not verdict.is_game:
            return []
        # 今日游戏时长还有剩余 -> 放行，并告诉扩展"可以开始计时"
        # （视频模式不走这套额度，仍按看视频判定）
        if self.cfg.get("blockMode", "page") != "video" and not self._play_quota_met():
            return [{"type": "verdict", "tabId": msg.get("tabId"),
                     "decision": "allow", "reason": verdict.reason,
                     "remainingSeconds": int(max(0, self._play_remaining()) // 1000)}]
        return self._lock(msg.get("tabId"), verdict)

    # ---------- 锁定 ----------
    def _available_videos(self) -> list[tuple[str, str]]:
        """按白名单与已知时长过滤候选视频。"""
        allow = set(self.cfg.get("videoAllowlist") or [])
        min_seconds = float(self.cfg.get("minVideoSeconds") or 0)
        meta = self.ledger.state.get("video_meta", {})
        out = []
        for vid, path in self._videos:
            if allow and vid not in allow:
                continue
            known = (meta.get(vid) or {}).get("dur")
            if min_seconds and known is not None and 0 < known < min_seconds:
                continue
            out.append((vid, path))
        return out

    def _remember_duration(self, video_id: str, dur: float) -> None:
        if not dur or dur <= 0:
            return
        meta = self.ledger.state.setdefault("video_meta", {})
        meta[video_id] = {"dur": round(float(dur), 3)}
        self.ledger.save()

    def _ensure_setup(self) -> bool:
        if self.cfg.get("password_hash"):
            return True
        if self._setup_fn is None:
            self.state = "setup"
            self._log("setup required: 未设置口令，拒绝锁定（fail-open）")
            return False
        result = self._setup_fn()
        if not result:
            self.state = "setup"
            self._log("setup aborted")
            return False
        apply_setup(self.cfg, result)
        save_config(self.base, self.cfg)
        self._log("setup completed")
        return True

    def _lock(self, tab_id, verdict) -> list[dict]:
        if self.cfg.get("blockMode", "page") != "video":
            return self._block_with_page(tab_id, verdict)
        # 每次锁定都重新扫目录：用户可能在运行中新增/删除视频
        self._videos = self._scan_videos()
        self._maybe_promote()
        if not self._videos:
            self.state = "error"
            self._log("error: videos 为空，拒绝锁定")
            return []
        if not self._ensure_setup():
            return []
        candidates = self._available_videos()
        if not candidates:
            self.state = "error"
            self._log("error: 没有可用视频（被白名单或最短时长过滤后为空）")
            return []

        min_seconds = float(self.cfg.get("minVideoSeconds") or 0)
        # 用户可能刚删过 state/；Lua 脚本不会建目录，必须这里建
        self._snapshot.parent.mkdir(parents=True, exist_ok=True)

        chosen = None
        remaining = list(candidates)
        while remaining:
            video_id = self.ledger.pick_video(remaining)
            if video_id is None:
                break
            path = dict(remaining)[video_id]
            player = self._player_factory(Path(path), self._snapshot)
            if not player.ensure():
                player.stop()
                self._log(f"player failed for {video_id}, trying next")
                remaining = [c for c in remaining if c[0] != video_id]
                continue
            snap = player.read_snapshot() or {}
            dur = float(snap.get("dur") or 0)
            self._remember_duration(video_id, dur)
            if min_seconds and 0 < dur < min_seconds:
                player.stop()
                self._log(f"skip short video {video_id} dur={dur:.1f}s < {min_seconds:.0f}s")
                remaining = [c for c in remaining if c[0] != video_id]
                continue
            chosen = (video_id, path, player, snap)
            break

        if chosen is None:
            self.state = "error"
            self._log("error: 所有候选视频都不可用，已解锁（宁可放过不可锁死）")
            return []

        video_id, path, player, snap = chosen
        self.player = player
        self.current_video = video_id
        self.current_path = path
        self._violations = 0
        self._relaunch = 0
        self._last_poll = 0.0
        self._last_sample_at = 0.0
        self._last_snapshot_at = self._now()
        # ensure() 期间视频已经在播（首帧加载约 1-2 秒）。这段真实播放进度必须计入基线，
        # 否则第一次采样会表现为「从 0 跳到 2.x」，被防作弊逻辑误判为跳变。
        baseline = 0.0
        if snap.get("pos", -1) >= 0:
            baseline = float(snap["pos"])
            state = self.ledger.video_state(video_id)
            state["watched"] = baseline
            self.ledger.save()
        self._last_sample_at = self._now()
        self.hotkeys = self._hotkey_factory(set(self.cfg["blockedHotkeys"]))
        self.hotkeys.install()
        self.state = "lock"
        self._log(f"lock video={video_id} reason={verdict.reason} "
                  f"dur={float(snap.get('dur') or 0):.1f} baseline={baseline:.2f}")
        out: list[dict] = []
        if tab_id is not None:
            out.append({"type": "block", "tabId": tab_id})
        return out

    # ---------- 每日学习时长 ----------
    def _today(self) -> str:
        return time.strftime("%Y-%m-%d", time.localtime(self._now()))

    def _play_seconds(self) -> float:
        st = self.ledger.state.get("play") or {}
        if st.get("date") != self._today():
            return 0.0
        return float(st.get("seconds", 0.0))

    def _play_bonus_seconds(self) -> float:
        st = self.ledger.state.get("play") or {}
        if st.get("date") != self._today():
            return 0.0
        return float(st.get("bonusSeconds", 0.0))

    def _play_quota_seconds(self) -> float:
        base = max(0, int(self.cfg.get("dailyGameMinutes") or 0)) * 60.0
        return max(0.0, base + self._play_bonus_seconds())

    def _play_remaining(self) -> float:
        return max(0.0, (self._play_quota_seconds() - self._play_seconds()) * 1000.0)

    def _play_quota_met(self) -> bool:
        """额度为 0 表示"全天禁止，只能家长手动追加"，不是"不限制"。"""
        return self._play_seconds() >= self._play_quota_seconds()

    def _on_play_tick(self, msg: dict) -> list[dict]:
        """扩展每 30 秒上报一次实际游戏时长。单次上限 90 秒，防伪造。"""
        seconds = float(msg.get("seconds") or 0)
        seconds = max(0.0, min(seconds, 90.0))
        today = self._today()
        st = self.ledger.state.setdefault("play", {"date": today,
                                                   "seconds": 0.0,
                                                   "bonusSeconds": 0.0})
        if st.get("date") != today:
            st["date"] = today
            st["seconds"] = 0.0
            st["bonusSeconds"] = 0.0
        # 不允许超出当日额度，记录要精确
        st["seconds"] = min(self._play_quota_seconds(),
                            float(st.get("seconds", 0.0)) + seconds)
        self.ledger.save()
        met = self._play_quota_met()
        return [{"type": "play", "seconds": st["seconds"],
                 "goalSeconds": self._play_quota_seconds(),
                 "quotaMet": met,
                 "remainingSeconds": int(self._play_remaining() // 1000)}]

    # ---------- 家长后台 ----------
    def _rules_files(self) -> tuple[Path, Path]:
        return (self.base / "rules" / "game-domains.txt",
                self.base / "rules" / "allow-domains.txt")

    def _config_payload(self) -> dict:
        game_file, allow_file = self._rules_files()
        games, _ = read_domains(game_file)
        allow, _ = read_domains(allow_file)
        return {
            "mode": self.cfg.get("mode"),
            "blockMode": self.cfg.get("blockMode", "page"),
            "dailyGameMinutes": int(self.cfg.get("dailyGameMinutes") or 0),
            "passMinutes": int(self.cfg.get("passMinutes") or 0),
            "scoreThreshold": int(self.cfg.get("scoreThreshold") or 0),
            "playSeconds": self._play_seconds(),
            "bonusSeconds": self._play_bonus_seconds(),
            "quotaSeconds": self._play_quota_seconds(),
            "games": games,
            "allow": allow,
        }

    def _reload_rules(self) -> None:
        self.rules = judge_mod.load_rules(
            self.base, threshold=int(self.cfg["scoreThreshold"]))

    def _on_verify_secret(self, msg: dict) -> list[dict]:
        """只校验口令，不改额度（后台登录用，和页面解锁不是一回事）。"""
        req = msg.get("reqId")
        if self.limiter.is_locked():
            return [{"type": "verify", "reqId": req, "ok": False,
                     "reason": "too-many-attempts"}]
        secret = str(msg.get("secret", ""))
        ok = (verify_secret(secret, self.cfg.get("password_hash", ""))
              or verify_secret(normalize_recovery(secret),
                               self.cfg.get("recovery_hash", "")))
        if not ok:
            self.limiter.register_failure()
            return [{"type": "verify", "reqId": req, "ok": False,
                     "reason": "bad-secret"}]
        self.limiter.reset()
        self._log("admin login ok")
        return [{"type": "verify", "reqId": req, "ok": True}]

    def _on_set_config(self, msg: dict) -> list[dict]:
        patch = msg.get("patch") or {}
        out, errors = apply_settings(
            self.cfg,
            daily_game_minutes=patch.get("dailyGameMinutes"),
            block_mode=patch.get("blockMode"),
            pass_minutes=patch.get("passMinutes"),
            score_threshold=patch.get("scoreThreshold"),
            mode=patch.get("mode"),
        )
        if errors:
            return [{"type": "config-error", "reqId": msg.get("reqId"),
                     "errors": errors}]
        save_config(self.base, out)
        self.cfg = out
        self._reload_rules()
        self._log(f"config updated: {sorted(patch.keys())}")
        return [{"type": "config", "reqId": msg.get("reqId"),
                 **self._config_payload()}]

    def _on_set_domains(self, msg: dict) -> list[dict]:
        kind = msg.get("kind")
        if kind not in ("game", "allow"):
            return [{"type": "config-error", "reqId": msg.get("reqId"),
                     "errors": ["kind 只能是 game 或 allow"]}]
        game_file, allow_file = self._rules_files()
        path = game_file if kind == "game" else allow_file
        good, bad = sanitize_domains(msg.get("domains") or [])
        _, others = read_domains(path)
        write_domains(path, good, others)
        self._reload_rules()
        self._log(f"domains({kind}) updated: {len(good)} 条, 忽略 {len(bad)} 条")
        payload = self._config_payload()
        if bad:
            payload["ignored"] = bad
        return [{"type": "config", "reqId": msg.get("reqId"), **payload}]

    def _on_reset_today(self, msg: dict) -> list[dict]:
        today = self._today()
        self.ledger.state["play"] = {"date": today, "seconds": 0.0,
                                     "bonusSeconds": 0.0}
        self.ledger.save()
        self._log("reset today's play time")
        return [{"type": "config", "reqId": msg.get("reqId"),
                 **self._config_payload()}]

    def _bump_hits(self) -> int:
        """按天累计命中次数，供页面显示（数字必须是真的）。"""
        today = time.strftime("%Y-%m-%d", time.localtime(self._now()))
        hits = self.ledger.state.setdefault("hits", {"date": today, "count": 0})
        if hits.get("date") != today:
            hits["date"] = today
            hits["count"] = 0
        hits["count"] = int(hits.get("count", 0)) + 1
        self.ledger.save()
        return int(hits["count"])

    BLOCK_ACTIONS = ("page", "blank", "close")

    def _block_with_page(self, tab_id, verdict) -> list[dict]:
        """非视频模式：把动作下发给扩展（警示页 / 空白 / 学习站 / 关闭标签）。"""
        # 只有拦截页模式存在"管理员验证"，其它模式不需要口令
        if self.cfg.get("blockMode", "page") == "page" and not self._ensure_setup():
            return []
        self.state = "lock"
        self.current_video = None
        self.current_path = None
        count = self._bump_hits()
        self._log(f"block(page) reason={verdict.reason} score={verdict.score} "
                  f"hits={count}")
        mode = self.cfg.get("blockMode", "page")
        action = mode if mode in self.BLOCK_ACTIONS else "page"
        out: list[dict] = []
        if tab_id is not None:
            out.append({"type": "block", "tabId": tab_id,
                        "action": action,

                        "reason": verdict.reason, "score": verdict.score,
                        "count": count,
                        "minutes": int(self.cfg["passMinutes"])})
        return out

    def _on_unlock(self, msg: dict) -> list[dict]:
        if self.limiter.is_locked():
            return [{"type": "unlock-failed", "reason": "too-many-attempts",
                     "wait": self.limiter.remaining()}]
        secret = str(msg.get("secret", ""))
        ok = (verify_secret(secret, self.cfg.get("password_hash", ""))
              or verify_secret(normalize_recovery(secret),
                               self.cfg.get("recovery_hash", "")))
        if not ok:
            self.limiter.register_failure()
            return [{"type": "unlock-failed", "reason": "bad-secret"}]
        self.limiter.reset()
        action = msg.get("action", "release")
        self._release_lock()
        if action == "quit":
            self.exit_requested = True
            return [{"type": "unlocked", "action": action}]
        # 口令解锁 = 给今天追加游戏额度（而不是开一个时间窗）
        minutes = int(self.cfg["passMinutes"])
        today = self._today()
        st = self.ledger.state.setdefault("play", {"date": today,
                                                   "seconds": 0.0,
                                                   "bonusSeconds": 0.0})
        st.setdefault("bonusSeconds", 0.0)
        if st.get("date") != today:
            st["date"] = today
            st["seconds"] = 0.0
            st["bonusSeconds"] = 0.0
        st["bonusSeconds"] = float(st["bonusSeconds"]) + minutes * 60.0
        self.ledger.save()
        self.state = "idle"
        self._log(f"unlock: +{minutes}min quota, "
                  f"remaining={int(self._play_remaining() // 1000)}s")
        return [{"type": "unlocked", "action": action,
                 "minutes": minutes,
                 "remainingSeconds": int(self._play_remaining() // 1000)}]

    # ---------- 进度 ----------
    def on_foreground(self, info) -> None:
        self._events.put(("foreground", info))

    def drain(self) -> list[dict]:
        out: list[dict] = []
        while True:
            try:
                kind, payload = self._events.get_nowait()
            except queue.Empty:
                break
            if kind == "foreground":
                out.extend(self._handle_foreground(payload))
        return out

    def _handle_foreground(self, info) -> list[dict]:
        from agent.winapi import is_browser
        if not is_browser(getattr(info, "exe", "")):
            return []
        if self._now() - self.last_report_at < 30:
            return []
        if self.cfg["mode"] != "enforce":
            return []
        verdict = judge_mod.judge("", getattr(info, "title", ""), None, self.rules)
        if not verdict.is_game:
            return []
        self._log(f"degraded foreground={info.exe} verdict={verdict.reason}")
        return self._lock(None, verdict)

    def _poll_player(self) -> list[dict]:
        now = self._now()
        if now - self._last_poll < 1.0:
            return []
        self._last_poll = now
        if self.player is None or self.current_video is None:
            return []
        snap = self.player.read_snapshot()
        if snap is None:
            if not self.player.alive():
                return self._handle_player_death()
            # 进程活着但快照长时间不更新（Lua 挂了/路径不可写）也算死亡，防止无限干等
            if now - self._last_snapshot_at > 15.0:
                self._log("snapshot stale, treating as dead")
                return self._handle_player_death()
            return []
        self._last_snapshot_at = now
        if os.environ.get("SG_DEBUG_POLL"):
            self._log(f"poll snap={snap} last_sample={self._last_sample_at:.3f} now={now:.3f}")
        if snap.get("speed", 1.0) != 1.0:
            self._violations += 1
            self._log(f"violation: speed={snap.get('speed')}")
        now2 = self._now()
        dt = 1.0 if self._last_sample_at <= 0 else max(0.2, now2 - self._last_sample_at)
        self._last_sample_at = now2
        dur = float(snap["dur"])
        played = float(snap["pos"])
        if snap.get("eof") and dur > 0 and 0 <= (dur - played) <= 2.0:
            # 播完了且只差最后不到 2 秒的采样误差：补足到片长。
            # 差得远就说明快照在撒谎，仍交给下面按违规拒绝。
            played = dur
        # 注意：mpv 在 EOF 且 --keep-open 时会自动 pause，这不是「跳转」。
        # 跳转由 delta 校验（played 增量 > dt*1.15）拦截；暂停只是进度不增长。
        res = self.ledger.record(
            video_id=self.current_video, current_id=self.current_video,
            duration=dur, played=played,
            dt=dt, rate=float(snap["speed"]), seeking=False,
            complete_ratio=float(self.cfg["completeRatio"]),
        )
        if os.environ.get("SG_DEBUG_POLL"):
            self._log(f"record reason={res['reason']} played={played:.2f} dt={dt:.2f} "
                      f"accepted={res['accepted']} complete={res['complete']}")
        if res["reason"] in ("delta-too-large", "bad-rate", "non-monotonic"):
            self._violations += 1
            self._log(f"violation: {res['reason']} played={snap['pos']}")
        if self._violations >= MAX_VIOLATIONS:
            self._log("too many violations, releasing lock")
            self._release_lock()
            return [{"type": "unblock"},
                    {"type": "notice", "reason": "violation-limit"}]
        if not res["complete"]:
            return []
        return self._complete()

    def _handle_player_death(self) -> list[dict]:
        self._relaunch += 1
        if self.player is not None and self._relaunch <= MAX_RELAUNCH:
            if self.player.ensure():
                self._log(f"player relaunched ({self._relaunch})")
                return []
        self.state = "error"
        self._release_lock()
        self._log("error: 播放器无法恢复，已解锁")
        return [{"type": "unblock"}, {"type": "notice", "reason": "player-dead"}]

    def _complete(self) -> list[dict]:
        video_id = self.current_video
        self._release_lock()
        info = self.ledger.grant_pass(int(self.cfg["passMinutes"]))
        self.state = "pass"
        self._log(f"pass granted minutes={info['minutes']} video={video_id}")
        return [{"type": "unblock"}, {"type": "pass", "minutes": info["minutes"]}]

    # ---------- 状态 ----------
    def _release_lock(self) -> None:
        if self.player is not None:
            self.player.stop()
            self.player = None
        if self.hotkeys is not None:
            self.hotkeys.uninstall()
            self.hotkeys = None
        if self.state == "lock":
            self.state = "idle"

    def _maybe_promote(self) -> None:
        """观察模式满 observeDays 天后自动转 enforce（规格 4.3）。"""
        days = int(self.cfg.get("observeDays", 0) or 0)
        if self.cfg.get("mode") != "observe" or days <= 0:
            return
        now = self._now()
        started = float(self.ledger.state.get("observe_started_at", 0) or 0)
        if started <= 0:
            self.ledger.state["observe_started_at"] = now
            self.ledger.save()
            return
        if now - started >= days * 86400:
            self.cfg["mode"] = "enforce"
            save_config(self.base, self.cfg)
            self._log(f"observe period ended ({days}d), switching to enforce")

    def tick(self) -> list[dict]:
        self._maybe_promote()
        out = self.drain()
        if self.state == "lock":
            out.extend(self._poll_player())
            # 紧急解锁：按住 Ctrl+Alt+Shift+Q 达到 holdMs
            if self.hotkeys is not None and self._unlock_prompt is not None:
                pressed = getattr(self.hotkeys, "panic_pressed", lambda: False)()
                if self._hold.update(pressed, self._now()):
                    answer = self._unlock_prompt()
                    if answer:
                        out.extend(self._on_unlock(answer))
        if self.state == "pass" and not self.ledger.pass_active():
            self.state = "idle"
            self._log("pass expired")
        return out

    # ---------- 监听与日志 ----------
    def start_watcher(self) -> None:
        if self._watcher_factory is None:
            return
        self.watcher = self._watcher_factory(self.on_foreground)
        self.watcher.start()

    def _log(self, line: str) -> None:
        stamp = datetime.fromtimestamp(self._now()).strftime("%Y-%m-%d %H:%M:%S")
        path = self.base / "logs" / f"guard-{datetime.fromtimestamp(self._now()):%Y%m%d}.log"
        path.parent.mkdir(parents=True, exist_ok=True)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(f"{stamp} {line}\n")

    # ---------- 主循环 ----------
    def run(self) -> int:
        """消息驱动 + 定时轮询。

        不能只用 channel.recv() 阻塞等待：播放期间根本没有消息进来，tick() 会被永久挂住
        （这是 2026-11-29 实测发现的 bug）。所以用读线程 + 带超时的队列。
        """
        self.start_watcher()
        inbox: queue.Queue = queue.Queue()
        sentinel = object()

        def reader() -> None:
            while True:
                msg = self.channel.recv()
                inbox.put(msg)
                if msg is None:
                    return

        threading.Thread(target=reader, daemon=True).start()

        port_closed = False
        while True:
            msg = sentinel
            if not port_closed:
                try:
                    msg = inbox.get(timeout=self._poll_interval)
                except queue.Empty:
                    msg = sentinel
            if msg is not sentinel:
                if msg is None:
                    port_closed = True
                    # 页面模式没有播放器要守护；浏览器关了就该退出，否则成僵尸进程
                    keep = (self.state == "lock"
                            and self.cfg["lifecycle"]["keepAliveOnLock"]
                            and self.cfg.get("blockMode", "page") != "page")
                    if not keep:
                        self._log("port closed, exiting")
                        return 0
                    self._log("ORPHAN_LOCK: 端口断开但处于锁定期，继续看护")
                else:
                    for out in self.handle(msg):
                        self.channel.send(out)
            for out in self.tick():
                self.channel.send(out)
            if self.exit_requested:
                return 0
            if port_closed:
                if self.state != "lock":
                    self._log("lock released after port close, exiting")
                    return 0
                time.sleep(self._poll_interval or 0.05)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="studyguard")
    parser.add_argument("--base", default=str(Path(__file__).resolve().parents[1]))
    args = parser.parse_args(argv)
    base = Path(args.base)
    channel = Duplex(sys.stdin.buffer, sys.stdout.buffer)
    guard = Guard(base=base, channel=channel)
    return guard.run()


if __name__ == "__main__":
    raise SystemExit(main())
