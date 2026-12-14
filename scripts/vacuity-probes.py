#!/usr/bin/env python3
"""Check the TLA+ vacuity inventory and run its reachability probes."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = (
    Path.cwd()
    if (Path.cwd() / "specs").is_dir()
    else Path(__file__).resolve().parent.parent
)
SPECS = ROOT / "specs"
MANIFEST = SPECS / "vacuity.json"
SECTION = re.compile(r"^([A-Z][A-Z0-9_]*)\s*$")


def configured_names(cfg: Path) -> dict[str, list[str]]:
    names: dict[str, list[str]] = {}
    section: str | None = None
    for raw in cfg.read_text().splitlines():
        line = raw.split("\\*", 1)[0].strip()
        match = SECTION.match(line)
        if match:
            section = match.group(1)
            if section is not None:
                names.setdefault(section, [])
        elif section is not None and section in {"INVARIANT", "PROPERTY"} and line:
            names[section].append(line.split()[0])
    return names


def without_checked_claims(cfg: Path) -> str:
    kept: list[str] = []
    skipping = False
    for raw in cfg.read_text().splitlines():
        match = SECTION.match(raw.strip())
        if match:
            skipping = match.group(1) in {"INVARIANT", "PROPERTY"}
        if not skipping:
            kept.append(raw)
    return "\n".join(kept).rstrip() + "\n"


def check_inventory(specs: Path = SPECS, manifest_path: Path = MANIFEST) -> list[str]:
    failures: list[str] = []
    try:
        manifest = json.loads(manifest_path.read_text())
    except (OSError, json.JSONDecodeError) as error:
        return [f"cannot read {manifest_path}: {error}"]
    modules = manifest.get("modules")
    if not isinstance(modules, dict):
        return ["vacuity manifest must contain a modules object"]

    cfgs = {cfg.stem: cfg for cfg in sorted(specs.glob("*.cfg"))}
    for name in sorted(set(cfgs) - set(modules)):
        failures.append(f"{name}.cfg has no vacuity inventory entry")
    for name in sorted(set(modules) - set(cfgs)):
        failures.append(f"inventory module {name} has no .cfg")

    for name, cfg in cfgs.items():
        entry = modules.get(name)
        if not isinstance(entry, dict):
            continue
        tla = specs / f"{name}.tla"
        if not tla.exists():
            failures.append(f"{name}.cfg has no matching .tla")
        probes = entry.get("probes")
        covers = entry.get("covers")
        if not isinstance(probes, list) or not isinstance(covers, dict):
            failures.append(f"{name} must define probes and covers")
            continue
        probe_names: set[str] = set()
        for probe in probes:
            if not isinstance(probe, dict):
                failures.append(f"{name} has a malformed probe")
                continue
            probe_name = probe.get("name")
            predicate = probe.get("predicate")
            if not isinstance(probe_name, str) or not re.fullmatch(
                r"[A-Za-z][A-Za-z0-9_]*", probe_name
            ):
                failures.append(f"{name} has an invalid probe name: {probe_name!r}")
            elif probe_name in probe_names:
                failures.append(f"{name} repeats probe {probe_name}")
            else:
                probe_names.add(probe_name)
            if not isinstance(predicate, str) or not predicate.strip():
                failures.append(f"{name}.{probe_name} has no predicate")
        for section, names in configured_names(cfg).items():
            for invariant in names:
                covered_by = covers.get(invariant)
                if not isinstance(covered_by, list) or not covered_by:
                    failures.append(
                        f"{name}.cfg {section} {invariant} has no reachability probe"
                    )
                    continue
                for probe_name in covered_by:
                    if probe_name not in probe_names:
                        failures.append(
                            f"{name}.cfg {section} {invariant} references unknown probe {probe_name}"
                        )
        referenced = {
            probe_name
            for covered_by in covers.values()
            if isinstance(covered_by, list)
            for probe_name in covered_by
        }
        for probe_name in sorted(probe_names - referenced):
            failures.append(f"{name} probe {probe_name} is not referenced by any cover")
        for invariant, covered_by in covers.items():
            if invariant not in configured_names(cfg).get(
                "INVARIANT", []
            ) and invariant not in configured_names(cfg).get("PROPERTY", []):
                failures.append(
                    f"{name} inventory covers unconfigured claim {invariant}"
                )
    return failures


def tlc_command() -> list[str]:
    jar = os.environ.get("TLA_JAR")
    if jar:
        return ["java", "-cp", str(Path(jar).resolve()), "tlc2.TLC"]
    executable = shutil.which("tlc")
    if executable:
        return [executable]
    raise RuntimeError("neither TLA_JAR nor tlc on PATH is available")


def run_probes(specs: Path, manifest_path: Path) -> int:
    failures = check_inventory(specs, manifest_path)
    if failures:
        for failure in failures:
            print(f"FAIL {failure}", file=sys.stderr)
        return 2

    manifest = json.loads(manifest_path.read_text())
    command = tlc_command()
    print(f"== tla+ vacuity probes ({len(manifest['modules'])} modules) ==")
    with tempfile.TemporaryDirectory(prefix="ipynb-vacuity-") as temporary:
        work = Path(temporary)
        for module, entry in manifest["modules"].items():
            source = (specs / f"{module}.tla").read_text()
            lines = source.splitlines()
            terminators = [
                index
                for index, line in enumerate(lines)
                if line.strip() and set(line.strip()) == {"="}
            ]
            if not terminators:
                failures.append(f"{module}.tla has no module terminator")
                continue
            term = max(terminators)
            base_cfg = without_checked_claims(specs / f"{module}.cfg")
            for probe in entry["probes"]:
                name = probe["name"]
                probe_module = f"P{module}{name}"
                probe_lines = list(lines)
                probe_lines.insert(
                    term,
                    f"\n\\* Reachability witness for {module}: {probe['predicate']}\nProbe == ~({probe['predicate']})\n",
                )
                tla = work / f"{probe_module}.tla"
                cfg = work / f"{probe_module}.cfg"
                tla.write_text(
                    "\n".join(probe_lines).replace(
                        f"MODULE {module}", f"MODULE {probe_module}", 1
                    )
                    + "\n"
                )
                cfg.write_text(base_cfg + "\nINVARIANT\n  Probe\n")
                try:
                    result = subprocess.run(
                        command + ["-config", cfg.name, tla.name, "-cleanup", "-nowarning"],
                        cwd=work,
                        capture_output=True,
                        text=True,
                        timeout=300,
                    )
                except subprocess.TimeoutExpired:
                    failures.append(f"{module}.{name} timed out after 300s")
                    print(f"   TIMEOUT     {module}.{name}")
                    continue
                output = result.stdout + result.stderr
                if result.returncode != 0 and "Invariant Probe is violated" in output:
                    if "violated by the initial state" in output:
                        failures.append(
                            f"{module}.{name} is only violated in the initial state; "
                            f"it is not a reachability witness: {probe['predicate']}"
                        )
                        print(f"   INITIAL     {module}.{name}")
                    else:
                        print(f"   reachable   {module}.{name}")
                else:
                    detail = (
                        output.strip().splitlines()[-1]
                        if output.strip()
                        else "no output"
                    )
                    failures.append(
                        f"{module}.{name} is not a reachability witness "
                        f"(exit {result.returncode}): {probe['predicate']} [{detail}]"
                    )
                    print(f"   UNREACHABLE {module}.{name}")

    for failure in failures:
        print(f"FAIL {failure}", file=sys.stderr)
    return 1 if failures else 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--check", action="store_true", help="validate inventory without running TLC"
    )
    parser.add_argument("--specs", type=Path, default=SPECS)
    parser.add_argument("--manifest", type=Path, default=MANIFEST)
    args = parser.parse_args()
    if args.check:
        failures = check_inventory(args.specs, args.manifest)
        if failures:
            for failure in failures:
                print(f"FAIL {failure}", file=sys.stderr)
            return 1
        count = sum(
            len(entry["probes"])
            for entry in json.loads(args.manifest.read_text())["modules"].values()
        )
        print(
            f"vacuity inventory: {len(list(args.specs.glob('*.cfg')))} configs, {count} probes"
        )
        return 0
    try:
        return run_probes(args.specs, args.manifest)
    except RuntimeError as error:
        print(f"SKIP: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
