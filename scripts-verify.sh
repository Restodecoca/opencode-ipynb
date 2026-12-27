#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$root"

if [ -d "$root/.venv/bin" ]; then
  export PATH="$root/.venv/bin:$PATH"
elif [ -d "$root/.venv/Scripts" ]; then
  export PATH="$root/.venv/Scripts:$PATH"
fi

python_bin="${PYTHON:-}"
if [ -z "$python_bin" ]; then
  if command -v python >/dev/null 2>&1; then
    python_bin="python"
  elif command -v python3 >/dev/null 2>&1; then
    python_bin="python3"
  else
    echo "FAIL: no Python interpreter found; set PYTHON" >&2
    exit 1
  fi
fi

work="$(mktemp -d)"
cleanup() {
  rm -rf "$work"
}
trap cleanup EXIT

if [ "$python_bin" != "python" ]; then
  python_path="$(command -v "$python_bin")"
  case "$python_path" in
    /*) ;;
    *) python_path="$(cd "$(dirname "$python_path")" && pwd)/$(basename "$python_path")" ;;
  esac
  mkdir -p "$work/bin"
  printf '#!/bin/sh\nexec %s "$@"\n' "$(printf '%q' "$python_path")" > "$work/bin/python"
  chmod +x "$work/bin/python"
  export PATH="$work/bin:$PATH"
fi

echo "== native addon =="
bun run build:native

echo "== typecheck =="
bun run typecheck

echo "== typecheck tui =="
bun run typecheck:tui

echo "== typecheck tests =="
bun run typecheck:tests

echo "== lint ast-grep =="
bun run lint:ast-grep

echo "== test ast-grep =="
bun run test:ast-grep

echo "== lint python =="
"$python_bin" -m ruff check python/

echo "== tests with coverage =="
coverage_dir="$work/coverage"
mkdir -p "$coverage_dir"
SKIP_LOCK_BENCH=1 bun test --coverage --coverage-reporter=lcov --coverage-dir="$coverage_dir" 2>&1 | tee "$work/test-run.log"
bun run scripts/check-coverage.ts "$coverage_dir/lcov.info"

echo "== python tests =="
"$python_bin" -m pytest python/tests -q

echo "== benchmarks =="
bun run scripts/bench-writes.ts
bun run bench:hotpaths

if [ "${VERIFY_SKIP_MUTATION:-0}" = "1" ]; then
  echo "== mutation tests (skipped; VERIFY_SKIP_MUTATION=1) =="
else
  echo "== mutation tests =="
  bun run test:mutation:ts
  bun run test:mutation:python
fi

echo "== all checks passed =="
