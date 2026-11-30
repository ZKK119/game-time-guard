"""学习守护 · 配置命令

用法：
    python tools\\configure.py show
    python tools\\configure.py set --daily-game-minutes 60 --block-mode page
    python tools\\configure.py set --mode observe
    python tools\\configure.py domain add 4399.com          # 加入游戏名单
    python tools\\configure.py domain add school.edu --allow # 加入白名单
    python tools\\configure.py domain list
    python tools\\configure.py reset-today                   # 清空今日已用时长
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from agent.config import load_config, save_config, write_json
from agent.settings import (apply_settings, normalize_domain, play_today_bonus,
                            play_today_seconds)

BASE = Path(__file__).resolve().parents[1]
GAME_FILE = BASE / "rules" / "game-domains.txt"
ALLOW_FILE = BASE / "rules" / "allow-domains.txt"
STATE_FILE = BASE / "state" / "state.json"


def today() -> str:
    return time.strftime("%Y-%m-%d", time.localtime())


def read_domains(path: Path) -> tuple[list[str], list[str]]:
    """返回 (域名, 注释行)；注释与 # 标题关键词原样保留。"""
    domains: list[str] = []
    others: list[str] = []
    if not path.exists():
        return domains, others
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("//") or line.startswith("#"):
            others.append(raw)
        else:
            domains.append(line)
    return domains, others


def write_domains(path: Path, domains: list[str], others: list[str]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(others + domains) + "\n", encoding="utf-8")


def cmd_show() -> int:
    cfg = load_config(BASE)
    state = {}
    if STATE_FILE.exists():
        try:
            state = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            state = {}
    used = play_today_seconds(state, today())
    bonus = play_today_bonus(state, today())
    quota = cfg.get("dailyGameMinutes", 0) * 60 + bonus
    remaining = max(0, quota - used)
    games, _ = read_domains(GAME_FILE)
    allow, _ = read_domains(ALLOW_FILE)

    print("当前设置")
    print(f"  模式            {cfg.get('mode')}   (observe=只看日志 / enforce=真拦)")
    print(f"  拦截方式        {cfg.get('blockMode')}   (page/blank/close/video)")
    print(f"  每日游戏额度    {cfg.get('dailyGameMinutes')} 分钟")
    print(f"  解锁追加        {cfg.get('passMinutes')} 分钟/次")
    print(f"  识别阈值        {cfg.get('scoreThreshold')}  (越低越严)")
    print()
    print("今天")
    print(f"  已玩            {used / 60:.1f} 分钟")
    if bonus:
        print(f"  额外追加        {bonus / 60:.0f} 分钟")
    print(f"  还剩            {remaining / 60:.1f} 分钟")
    print()
    print(f"游戏名单  {len(games)} 条   白名单 {len(allow)} 条")
    return 0


def cmd_set(args) -> int:
    cfg = load_config(BASE)
    out, errors = apply_settings(
        cfg,
        daily_game_minutes=args.daily_game_minutes,
        block_mode=args.block_mode,
        pass_minutes=args.pass_minutes,
        score_threshold=args.score_threshold,
        mode=args.mode,
    )
    if errors:
        for e in errors:
            print("错误：" + e)
        return 2
    if out == cfg:
        print("没有要改的项。用 --help 看可用参数。")
        return 1
    save_config(BASE, out)
    print("已保存。改动要重启浏览器（让守护重新读取配置）后生效。")
    return 0


def cmd_domain(args) -> int:
    if args.action == "list":
        games, _ = read_domains(GAME_FILE)
        allow, _ = read_domains(ALLOW_FILE)
        print("游戏名单:")
        for d in games:
            print("  " + d)
        print("白名单:")
        for d in allow:
            print("  " + d)
        return 0

    domain = normalize_domain(args.domain or "")
    if not domain:
        print("域名格式不对。示例：4399.com / school.example.edu")
        return 2

    path = ALLOW_FILE if args.allow else GAME_FILE
    domains, others = read_domains(path)
    if args.action == "add":
        if domain in domains:
            print(f"{domain} 已经在名单里了。")
            return 1
        domains.append(domain)
        write_domains(path, domains, others)
        print(f"已加入{'白名单' if args.allow else '游戏名单'}：{domain}")
    elif args.action == "remove":
        if domain not in domains:
            print(f"{domain} 不在名单里。")
            return 1
        domains.remove(domain)
        write_domains(path, domains, others)
        print(f"已从{'白名单' if args.allow else '游戏名单'}移除：{domain}")
    print("重启浏览器后生效。")
    return 0


def cmd_reset_today() -> int:
    if not STATE_FILE.exists():
        print("今天还没有记录。")
        return 0
    state = json.loads(STATE_FILE.read_text(encoding="utf-8"))
    state["play"] = {"date": today(), "seconds": 0.0, "bonusSeconds": 0.0}
    write_json(STATE_FILE, state)
    print("已清空今日已用时长（额度恢复为每日设置值）。")
    print("重启浏览器后生效。")
    return 0


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="configure", description="学习守护配置")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("show", help="显示当前设置与今日用量").set_defaults(func=lambda a: cmd_show())

    p_set = sub.add_parser("set", help="修改设置")
    p_set.add_argument("--daily-game-minutes", type=int, help="每日游戏额度（分钟）")
    p_set.add_argument("--block-mode", choices=["page", "blank", "close", "video"])
    p_set.add_argument("--pass-minutes", type=int, help="一次解锁追加的分钟数")
    p_set.add_argument("--score-threshold", type=int, help="识别阈值，越低越严")
    p_set.add_argument("--mode", choices=["observe", "enforce"])
    p_set.set_defaults(func=cmd_set)

    p_dom = sub.add_parser("domain", help="维护游戏名单 / 白名单")
    p_dom.add_argument("action", choices=["add", "remove", "list"])
    p_dom.add_argument("domain", nargs="?", default="")
    p_dom.add_argument("--allow", action="store_true", help="操作白名单而不是游戏名单")
    p_dom.set_defaults(func=cmd_domain)

    sub.add_parser("reset-today", help="清空今日已用时长").set_defaults(
        func=lambda a: cmd_reset_today())

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
