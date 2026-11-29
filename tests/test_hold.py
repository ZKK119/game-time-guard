from agent.hold import HoldTracker


def test_needs_continuous_press():
    t = HoldTracker(hold_seconds=5.0)
    assert not t.update(True, 0.0)
    assert not t.update(True, 4.9)
    assert t.update(True, 5.0)


def test_release_resets():
    t = HoldTracker(hold_seconds=5.0)
    t.update(True, 0.0)
    t.update(True, 4.0)
    assert not t.update(False, 4.1)
    assert not t.update(True, 4.2)
    assert not t.update(True, 9.0)
    assert t.update(True, 9.3)


def test_fires_only_once_per_press():
    t = HoldTracker(hold_seconds=5.0)
    t.update(True, 0.0)
    assert t.update(True, 5.0)
    assert not t.update(True, 6.0)
    assert not t.update(True, 60.0)
