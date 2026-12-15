#!/usr/bin/env python3
"""Scan Lean proofs for forbidden constructs and audit kernel axioms."""

from __future__ import annotations

import argparse
from pathlib import Path
import re
import subprocess
import sys

FORBIDDEN = re.compile(
    r"(^|[^A-Za-z0-9_])(sorryAx|sorry|admit|native_decide|unsafe|axiom)([^A-Za-z0-9_]|$)"
)
THEOREM = re.compile(
    r"^\s*(?:(?:@\[[^\]]*\]|private|protected|local|scoped|noncomputable)\s+)*(?:theorem|lemma)\s+([\w']+(?:\.[\w']+)*)",
    re.MULTILINE,
)
ALLOWED_AXIOMS = {"propext", "Classical.choice", "Quot.sound"}


def strip_comments(text: str) -> str:
    out: list[str] = []
    index = 0
    depth = 0
    while index < len(text):
        if depth == 0 and text.startswith("--", index):
            newline = text.find("\n", index)
            if newline < 0:
                break
            out.append("\n")
            index = newline + 1
            continue
        if text.startswith("/-", index):
            depth += 1
            out.append("  ")
            index += 2
            continue
        if depth > 0:
            if text.startswith("-/", index):
                depth -= 1
                out.append("  ")
                index += 2
                continue
            out.append("\n" if text[index] == "\n" else " ")
            index += 1
            continue
        out.append(text[index])
        index += 1
    return "".join(out)


def scan(root: Path) -> int:
    failures = 0
    for path in sorted((root / "proofs" / "OpencodeIpynb").glob("*.lean")):
        cleaned = strip_comments(path.read_text(encoding="utf-8"))
        for match in FORBIDDEN.finditer(cleaned):
            line = cleaned.count("\n", 0, match.start()) + 1
            print(
                f"FAIL {path.relative_to(root)}:{line}: forbidden Lean construct {match.group(2)!r}",
                file=sys.stderr,
            )
            failures += 1
    return failures


def theorem_names(root: Path) -> list[str]:
    names: list[str] = []
    for path in sorted((root / "proofs" / "OpencodeIpynb").glob("*.lean")):
        cleaned = strip_comments(path.read_text(encoding="utf-8"))
        for match in THEOREM.finditer(cleaned):
            names.append(f"OpencodeIpynb.{match.group(1)}")
    return names


def audit_axioms(root: Path) -> int:
    names = theorem_names(root)
    if not names:
        print("FAIL: no Lean theorems found to audit", file=sys.stderr)
        return 1
    expected = set(names)
    if len(expected) != len(names):
        duplicates = sorted(
            name for name in expected if names.count(name) > 1
        )
        print(
            f"FAIL: duplicate Lean theorem names in audit: {duplicates}",
            file=sys.stderr,
        )
        return 1
    proofs = root / "proofs"
    audit = proofs / ".opencode-axiom-audit.lean"
    audit.write_text(
        "import OpencodeIpynb\n"
        + "\n".join(f"#print axioms {name}" for name in names)
        + "\n",
        encoding="utf-8",
    )
    try:
        result = subprocess.run(
            ["lake", "env", "lean", str(audit.name)],
            cwd=proofs,
            text=True,
            capture_output=True,
        )
    finally:
        audit.unlink(missing_ok=True)
    if result.returncode != 0:
        print(result.stdout, file=sys.stderr)
        print(result.stderr, file=sys.stderr)
        return 1
    output = result.stdout + "\n" + result.stderr
    failures = 0
    seen: set[str] = set()
    for line in output.splitlines():
        matched_name: str | None = None
        axioms: set[str] = set()
        if "depends on axioms:" in line:
            before, after = line.split("depends on axioms:", 1)
            matched_name = before.strip().strip("'")
            axioms = {
                part.strip()
                for part in after.strip().strip("[]").split(",")
                if part.strip()
            }
        elif "does not depend on any axioms" in line:
            matched_name = line.split("does not depend on any axioms", 1)[0].strip().strip("'")
        if matched_name is None:
            continue
        if matched_name not in expected:
            print(
                f"FAIL: axiom audit reported unexpected theorem {matched_name!r}",
                file=sys.stderr,
            )
            failures += 1
            continue
        if matched_name in seen:
            print(
                f"FAIL: axiom audit reported duplicate result for {matched_name!r}",
                file=sys.stderr,
            )
            failures += 1
            continue
        seen.add(matched_name)
        forbidden = sorted(axioms - ALLOWED_AXIOMS)
        if forbidden:
            print(
                f"FAIL: kernel axiom audit found {forbidden}: {line.strip()}",
                file=sys.stderr,
            )
            failures += 1
    missing = sorted(expected - seen)
    if missing:
        print(
            f"FAIL: axiom audit missing results for: {missing}",
            file=sys.stderr,
        )
        failures += 1
    if failures == 0:
        print(
            f"axiom-audit: {len(seen)} theorems depend only on standard Lean axioms"
        )
    return failures


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "root", type=Path, nargs="?", default=Path(__file__).resolve().parent.parent
    )
    parser.add_argument("--axioms", action="store_true")
    args = parser.parse_args()
    root = args.root.resolve()
    failures = audit_axioms(root) if args.axioms else scan(root)
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
