from agent.winapi import BROWSER_EXES, is_browser


def test_browser_detection_is_case_insensitive():
    assert is_browser("msedge.exe")
    assert is_browser("MSEDGE.EXE")
    assert is_browser("chrome.exe")
    assert is_browser("firefox.exe")
    assert not is_browser("code.exe")
    assert not is_browser("")


def test_browser_list_covers_the_documented_set():
    for name in ("msedge.exe", "chrome.exe", "firefox.exe", "brave.exe",
                 "opera.exe", "vivaldi.exe", "360se.exe", "qqbrowser.exe"):
        assert name in BROWSER_EXES
