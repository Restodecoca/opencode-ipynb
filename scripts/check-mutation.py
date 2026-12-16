#!/usr/bin/env python3

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_STATS = ROOT / "mutants" / "mutmut-cicd-stats.json"
DEFAULT_THRESHOLD = 75.0


def configured_modules() -> list[str]:
    pyproject = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
    block = re.search(r"only_mutate\s*=\s*\[(.*?)\]", pyproject, re.S)
    if block is None:
        raise ValueError("pyproject.toml does not define only_mutate")
    modules = re.findall(r'"([^"]+)"', block.group(1))
    if not modules:
        raise ValueError("pyproject.toml only_mutate is empty")
    return modules


def main() -> int:
    stats_path = Path(os.environ.get("MUTATION_STATS", DEFAULT_STATS))
    threshold = float(os.environ.get("MUTATION_THRESHOLD", DEFAULT_THRESHOLD))
    try:
        stats = json.loads(stats_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        print(f"mutation: cannot read {stats_path}: {error}", file=sys.stderr)
        return 2
    total = int(stats.get("total", 0))
    killed = int(stats.get("killed", 0))
    survived = int(stats.get("survived", 0))
    no_tests = int(stats.get("no_tests", 0))
    if total <= 0:
        print("mutation: no mutants were evaluated", file=sys.stderr)
        return 2
    score = killed / total * 100
    print(
        f"mutation: killed {killed}/{total} ({score:.2f}%), survived {survived}, no_tests {no_tests} (threshold {threshold:.2f}%)"
    )
    if no_tests > 0:
        print(f"mutation: {no_tests} mutants had no covering tests", file=sys.stderr)
        return 1
    if score < threshold:
        print(
            f"mutation: score {score:.2f}% is below the threshold {threshold:.2f}%",
            file=sys.stderr,
        )
        return 1
    try:
        modules = configured_modules()
    except (OSError, ValueError) as error:
        print(f"mutation: cannot inspect configured modules: {error}", file=sys.stderr)
        return 2
    missing = [
        module
        for module in modules
        if not (stats_path.parent / f"{module}.meta").is_file()
        or (stats_path.parent / f"{module}.meta").stat().st_size == 0
    ]
    if missing:
        print(
            "mutation: mutation metadata missing for configured modules: "
            + ", ".join(missing),
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
