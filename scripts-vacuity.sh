#!/usr/bin/env bash
# Non-vacuity probes for every invariant/property declared by specs/*.cfg.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v python3 >/dev/null 2>&1; then
  echo "SKIP: python3 is required to run the vacuity probes" >&2
  exit 1
fi
if [ -n "${TLA_JAR:-}" ] && [ ! -f "$TLA_JAR" ]; then
  echo "FAIL: TLA_JAR does not exist: $TLA_JAR" >&2
  exit 1
fi
if [ -z "${TLA_JAR:-}" ] && ! command -v tlc >/dev/null 2>&1; then
  echo "SKIP: neither tlc nor TLA_JAR is available" >&2
  exit 1
fi

cd "$root"
exec python3 scripts/vacuity-probes.py
