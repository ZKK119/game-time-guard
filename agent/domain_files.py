"""域名名单文件的读写（游戏名单 / 白名单）。保留注释与 # 关键词行。"""
from __future__ import annotations

from pathlib import Path

from agent.settings import normalize_domain


def read_domains(path: Path) -> tuple[list[str], list[str]]:
    """返回 (域名列表, 原样保留的注释/关键词行)。"""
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
    path.write_text("\n".join(list(others) + list(domains)) + "\n", encoding="utf-8")


def sanitize_domains(items) -> tuple[list[str], list[str]]:
    """归一化 + 去重，返回 (合法, 非法原文)。"""
    good: list[str] = []
    bad: list[str] = []
    for item in items or []:
        raw = str(item or "").strip()
        if not raw:
            continue
        domain = normalize_domain(raw)
        if domain is None:
            bad.append(raw)
        elif domain not in good:
            good.append(domain)
    return good, bad
