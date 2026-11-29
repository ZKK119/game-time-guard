from tools.ext_id import ext_id_from_key


def test_id_is_32_chars_in_a_to_p():
    key = "MIICIjANBgkqhkiG9w0BAQEFAAOCAg8AMIICCgKCAgEA"
    eid = ext_id_from_key(key)
    assert len(eid) == 32
    assert all("a" <= ch <= "p" for ch in eid)
    assert eid == ext_id_from_key(key)          # 确定性


def test_different_keys_differ():
    assert ext_id_from_key("AAAA") != ext_id_from_key("BBBB")
