"""设置或重置家长解锁口令，并生成一次性恢复码。

用法（在程序目录下）：
    python tools\\set_password.py
    python tools\\set_password.py --password 你的口令 --pass-minutes 30
"""
from __future__ import annotations

import argparse
import getpass
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent.auth import generate_recovery_code, hash_secret, normalize_recovery
from agent.config import load_config, save_config

MIN_PASSWORD = 8


def make_hashes(password: str, recovery_code: str) -> dict:
    return {
        "password_hash": hash_secret(password),
        "recovery_hash": hash_secret(normalize_recovery(recovery_code)),
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="设置家长解锁口令")
    parser.add_argument("--password", help="不传则交互输入（推荐，避免留在历史记录里）")
    parser.add_argument("--pass-minutes", type=int, default=None,
                        help="解锁后放行多少分钟（默认沿用 config.json 的 passMinutes）")
    args = parser.parse_args(argv)

    base = Path(__file__).resolve().parents[1]
    cfg = load_config(base)

    password = args.password
    if not password:
        password = getpass.getpass(f"设置口令（至少 {MIN_PASSWORD} 位）：")
        again = getpass.getpass("再输一遍：")
        if password != again:
            print("两次输入不一致，未修改。")
            return 2
    if len(password) < MIN_PASSWORD:
        print(f"口令至少 {MIN_PASSWORD} 位，未修改。")
        return 2

    code = generate_recovery_code()
    cfg.update(make_hashes(password, code))
    if args.pass_minutes is not None:
        cfg["passMinutes"] = int(args.pass_minutes)
    save_config(base, cfg)

    print()
    print("已设置口令。")
    print(f"解锁后放行：{cfg.get('passMinutes')} 分钟（可在 config.json 改 passMinutes）")
    print()
    print("恢复码（只显示这一次，请立刻抄下来）：")
    print(f"    {code}")
    print()
    print("程序只保存哈希，无法找回原文。忘了口令只能用恢复码，或用 panic.flag 关闭拦截。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
