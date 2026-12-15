#!/usr/bin/env python3

from __future__ import annotations

import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
DEFAULT_STATS = ROOT / "mutants" / "mutmut-cicd-stats.json"
DEFAULT_THRESHOLD = 75.0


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
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
