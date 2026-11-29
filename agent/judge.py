from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

DEFAULT_WEIGHTS = {
    "canvas_ratio": 10,
    "fps": 10,
    "engine": 30,
    "webgl": 20,
    "pointer_lock": 20,
    "no_scroll": 10,
}

ENGINE_NAMES = ("Phaser", "PIXI", "Unity", "Cocos", "Emscripten", "Babylon")


@dataclass(frozen=True)
class Rules:
    domains: tuple[str, ...] = ()
    allow: tuple[str, ...] = ()
    keywords: tuple[str, ...] = ()
    weights: dict[str, int] = field(default_factory=lambda: dict(DEFAULT_WEIGHTS))
    threshold: int = 40


@dataclass(frozen=True)
class Verdict:
    is_game: bool
    score: int
    hits: tuple[str, ...]
    reason: str


def host_of(url: str) -> str:
    try:
        return (urlsplit(url).hostname or "").lower()
    except ValueError:
        return ""


def host_matches(host: str, pattern: str) -> bool:
    host = host.lower().strip(".")
    pattern = pattern.lower().strip(".")
    if not host or not pattern:
        return False
    if pattern.startswith("*."):
        base = pattern[2:]
        return host == base or host.endswith("." + base)
    return host == pattern or host.endswith("." + pattern)


def match_domain(url: str, patterns) -> str | None:
    host = host_of(url)
    if not host:
        return None
    for pattern in patterns:
        if host_matches(host, pattern):
            return pattern
    return None


def score_features(features: dict, rules: Rules) -> tuple[int, tuple[str, ...]]:
    w = rules.weights
    score = 0
    hits: list[str] = []
    if features.get("canvas_ratio", 0) >= 0.6:
        score += w["canvas_ratio"]
        hits.append("canvas_ratio")
    if features.get("fps", 0) >= 30:
        score += w["fps"]
        hits.append("fps")
    engines = [e for e in features.get("engines", []) if e in ENGINE_NAMES]
    if engines:
        score += w["engine"]
        hits.extend(f"engine:{e}" for e in engines)
    if features.get("webgl"):
        score += w["webgl"]
        hits.append("webgl")
    if features.get("pointer_lock"):
        score += w["pointer_lock"]
        hits.append("pointer_lock")
    if features.get("no_scroll"):
        score += w["no_scroll"]
        hits.append("no_scroll")
    return score, tuple(hits)


def judge(url: str, title: str, features: dict | None, rules: Rules) -> Verdict:
    if match_domain(url, rules.allow):
        return Verdict(False, 0, (), "allow")
    hit = match_domain(url, rules.domains)
    if hit:
        return Verdict(True, 999, (f"domain:{hit}",), "domain")
    lowered = (title or "").lower()
    for keyword in rules.keywords:
        if keyword and keyword.lower() in lowered:
            return Verdict(True, 999, (f"title:{keyword}",), "title")
    if features:
        score, hits = score_features(features, rules)
        if score >= rules.threshold:
            return Verdict(True, score, hits, "score")
        return Verdict(False, score, hits, "below-threshold")
    return Verdict(False, 0, (), "no-signal")


def _read_lines(path: Path) -> list[str]:
    if not path.exists():
        return []
    out = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("//"):
            continue
        out.append(line)
    return out


def load_rules(base: Path, *, threshold: int = 40) -> Rules:
    base = Path(base)
    domains: list[str] = []
    keywords: list[str] = []
    for line in _read_lines(base / "rules" / "game-domains.txt"):
        if line.startswith("#"):
            keywords.append(line[1:].strip())
        else:
            domains.append(line)
    allow = tuple(_read_lines(base / "rules" / "allow-domains.txt"))
    weights = dict(DEFAULT_WEIGHTS)
    hpath = base / "rules" / "heuristics.json"
    if hpath.exists():
        try:
            loaded = json.loads(hpath.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                for key in DEFAULT_WEIGHTS:
                    if isinstance(loaded.get(key), int):
                        weights[key] = loaded[key]
        except (json.JSONDecodeError, UnicodeDecodeError):
            pass
    return Rules(
        domains=tuple(domains),
        allow=allow,
        keywords=tuple(keywords),
        weights=weights,
        threshold=threshold,
    )
