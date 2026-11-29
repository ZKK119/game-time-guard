from agent.hotkeys import key_id

VK = {"F4": 0x73, "TAB": 0x09, "ESC": 0x1B, "D": 0x44, "R": 0x52,
      "WIN": 0x5B, "Q": 0x51, "C": 0x43}


def test_alt_f4():
    assert key_id(VK["F4"], frozenset({"ALT"})) == "ALT+F4"


def test_plain_key_is_none():
    assert key_id(VK["F4"], frozenset()) is None


def test_ctrl_shift_esc_order():
    assert key_id(VK["ESC"], frozenset({"SHIFT", "CTRL"})) == "CTRL+SHIFT+ESC"


def test_win_d():
    assert key_id(VK["D"], frozenset({"WIN"})) == "WIN+D"


def test_win_key_itself():
    assert key_id(VK["WIN"], frozenset()) == "WIN"


def test_win_key_does_not_swallow_other_keys():
    assert key_id(VK["C"], frozenset()) is None
    assert key_id(VK["Q"], frozenset({"CTRL", "ALT", "SHIFT"})) == "CTRL+ALT+SHIFT+Q"
