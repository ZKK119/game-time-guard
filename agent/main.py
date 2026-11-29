from __future__ import annotations

import argparse
import queue
import sys
import time
import uuid
from datetime import datetime
from pathlib import Path

from agent import judge as judge_mod
from agent.auth import AttemptLimiter, hash_secret, normalize_recovery, verify_secret
from agent.config import load_config, save_config
from agent.hotkeys import KeyboardBlocker
from agent.ledger import Ledger
from agent.mpv_player import MpvPlayer
from agent.native import Duplex

VIDEO_EXTS = (".mp4", ".webm", ".m4v", ".mkv", ".avi", ".rmvb", ".wmv", ".flv", ".mov")
MAX_VIOLATIONS = 3
MAX_RELAUNCH = 10


class Guard:
    def __init__(self, *, base: Path, channel, now_fn=time.time, rules=None,
                 ledger=None, player_factory=None, hotkey_factory=KeyboardBlocker,
                 setup_fn=None, unlock_prompt=None, watcher_factory=None,
                 mpv_path=None):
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
        self._violations = 0
        self._relaunch = 0
        self._videos = self._scan_videos()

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
                     "state": self.state}]
        if kind == "report":
            return self._on_report(msg)
        if kind == "unlock":
            return self._on_unlock(msg)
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
        return self._lock(msg.get("tabId"), verdict)

    # ---------- 锁定 ----------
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
        self.cfg["password_hash"] = hash_secret(result["password"])
        self.cfg["recovery_hash"] = hash_secret(
            normalize_recovery(result["recovery_code"]))
        save_config(self.base, self.cfg)
        self._log("setup completed")
        return True

    def _lock(self, tab_id, verdict) -> list[dict]:
        # 每次锁定都重新扫目录：用户可能在运行中新增/删除视频
        self._videos = self._scan_videos()
        if not self._videos:
            self.state = "error"
            self._log("error: videos 为空，拒绝锁定")
            return []
        if not self._ensure_setup():
            return []
        video_id = self.ledger.pick_video(self._videos)
        if video_id is None:
            self.state = "error"
            return []
        path = dict(self._videos).get(video_id)
        self.current_video = video_id
        self.current_path = path
        self._violations = 0
        self._relaunch = 0
        self._last_poll = 0.0
        self.player = self._player_factory(Path(path), self._snapshot)
        if not self.player.ensure():
            self.state = "error"
            self.player = None
            self._log("error: mpv 连续拉起失败，已解锁")
            return []
        self.hotkeys = self._hotkey_factory(set(self.cfg["blockedHotkeys"]))
        self.hotkeys.install()
        self.state = "lock"
        self._log(f"lock video={video_id} reason={verdict.reason}")
        out: list[dict] = []
        if tab_id is not None:
            out.append({"type": "block", "tabId": tab_id})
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
            return []
        if snap.get("speed", 1.0) != 1.0:
            self._violations += 1
            self._log(f"violation: speed={snap.get('speed')}")
        dt = 1.0
        res = self.ledger.record(
            video_id=self.current_video, current_id=self.current_video,
            duration=float(snap["dur"]), played=float(snap["pos"]),
            dt=dt, rate=float(snap["speed"]), seeking=bool(snap.get("pause")),
        )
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

    def tick(self) -> list[dict]:
        out = self.drain()
        if self.state == "lock":
            out.extend(self._poll_player())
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
        self.start_watcher()
        while True:
            msg = self.channel.recv()
            if msg is None:
                if self.state == "lock" and self.cfg["lifecycle"]["keepAliveOnLock"]:
                    self._log("ORPHAN_LOCK: 端口断开但处于锁定期，继续看护")
                    while self.state == "lock" and not self.exit_requested:
                        for out in self.tick():
                            self.channel.send(out)
                        time.sleep(0.25)
                    if self.exit_requested:
                        return 0
                    continue
                self._log("port closed, exiting")
                return 0
            for out in self.handle(msg) + self.tick():
                self.channel.send(out)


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
