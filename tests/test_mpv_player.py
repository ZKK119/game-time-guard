import json

from agent.mpv_player import MpvPlayer, build_args, find_mpv


def args_of(tmp_path):
    return build_args(find_mpv() or "mpv.exe", tmp_path / "a.mp4",
                      tmp_path / "snap.json")


def test_build_args_hardens_player(tmp_path):
    args = args_of(tmp_path)
    joined = " ".join(args)
    for flag in ("--fullscreen", "--no-osc", "--no-input-default-bindings",
                 "--no-border", "--ontop", "--speed=1.0", "--keep-open=yes"):
        assert flag in args
    assert any(a.startswith("--script=") and a.endswith("sg_progress.lua") for a in args)
    assert any(a.startswith("--script-opts=sg-progress-file=") for a in args)
    assert str((tmp_path / "a.mp4").resolve()) in args


def test_find_mpv_returns_existing_or_none():
    mpv = find_mpv()
    assert mpv is None or mpv.is_file()


class FakeProc:
    def __init__(self, alive=True):
        self.alive = alive
        self.terminated = False
        self.killed = False

    def poll(self):
        return None if self.alive else 0

    def terminate(self):
        self.terminated = True
        self.alive = False

    def kill(self):
        self.killed = True
        self.alive = False


def make_player(tmp_path, spawn, snap_writer=None, clock=None,
                max_wait=2.0):
    clock = clock or {"t": 0.0}
    snap = tmp_path / "snap.json"

    def sleep(seconds):
        clock["t"] += seconds
        if snap_writer:
            snap_writer(snap)

    return MpvPlayer(
        video=tmp_path / "a.mp4", snapshot=snap, mpv=tmp_path / "mpv.exe",
        spawn=spawn, now_fn=lambda: clock["t"], sleep=sleep, max_wait=max_wait,
    )


def test_ensure_true_when_snapshot_appears(tmp_path):
    def writer(snap):
        snap.write_text(json.dumps({"pos": 0.5, "dur": 100.0, "speed": 1.0,
                                    "pause": False, "eof": False,
                                    "loaded": True}), encoding="utf-8")

    player = make_player(tmp_path, spawn=lambda args: FakeProc(True),
                         snap_writer=writer)
    assert player.ensure()


def test_ensure_false_when_snapshot_never_loads(tmp_path):
    def writer(snap):
        snap.write_text('{"pos":-1,"dur":-1,"speed":1,"loaded":false}',
                        encoding="utf-8")

    player = make_player(tmp_path, spawn=lambda args: FakeProc(True),
                         snap_writer=writer)
    assert not player.ensure()


def test_ensure_false_when_process_dies(tmp_path):
    player = make_player(tmp_path, spawn=lambda args: FakeProc(False))
    assert not player.ensure()


def test_read_snapshot_tolerates_garbage(tmp_path):
    player = make_player(tmp_path, spawn=lambda args: FakeProc(True))
    assert player.read_snapshot() is None
    player.snapshot.write_text("not json", encoding="utf-8")
    assert player.read_snapshot() is None
    player.snapshot.write_text('{"pos": 1}', encoding="utf-8")
    assert player.read_snapshot() is None
    # 定宽写入留下的空格尾巴要被忽略
    player.snapshot.write_text('{"pos":1.0,"dur":2.0,"speed":1.0,"loaded":true}'
                               + " " * 160 + "\n", encoding="utf-8")
    assert player.read_snapshot()["pos"] == 1.0


def test_stop_terminates(tmp_path):
    proc = FakeProc(True)
    player = make_player(tmp_path, spawn=lambda args: proc)
    player.ensure()
    player.stop()
    assert proc.terminated and not player.alive()
