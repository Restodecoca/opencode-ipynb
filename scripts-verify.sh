#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

echo "== lean proofs =="
if command -v lake >/dev/null 2>&1; then
  (cd "$root/proofs" && lake build)
else
  echo "SKIP: lake not on PATH" >&2
  exit 1
fi

echo "== tla+ model check =="
if [ -n "${TLA_JAR:-}" ]; then
  if [ ! -f "$TLA_JAR" ]; then
    echo "FAIL: TLA_JAR does not exist: $TLA_JAR" >&2
    exit 1
  fi
  tlc() { java -cp "$TLA_JAR" tlc2.TLC "$@"; }
elif command -v tlc >/dev/null 2>&1; then
  tlc() { command tlc "$@"; }
else
  echo "SKIP: neither tlc nor TLA_JAR is available" >&2
  exit 1
fi

for cfg in "$root"/specs/*.cfg; do
  name="$(basename "${cfg%.cfg}")"
  expected_file="$root/specs/$name.expect"
  model_dir="$work/$name"
  mkdir -p "$model_dir/states"
  echo "-- $name"
  set +e
  out="$(cd "$root/specs" && tlc -metadir "$model_dir/states" -config "$name.cfg" "$name.tla" 2>&1)"
  status=$?
  set -e
  if [ -f "$expected_file" ]; then
    want="$(cat "$expected_file")"
    if [ "$status" -eq 0 ] || ! printf '%s\n' "$out" | grep -qF "$want"; then
      echo "FAIL $name: TLC exited $status; expected nonzero and '$want'" >&2
      printf '%s\n' "$out" | tail -20 >&2
      exit 1
    fi
    echo "   ok (TLC exit $status; expected: $want)"
    continue
  fi
  if [ "$status" -ne 0 ]; then
    echo "FAIL $name: TLC exited $status" >&2
    printf '%s\n' "$out" | tail -20 >&2
    exit 1
  fi
  if ! printf '%s\n' "$out" | grep -q 'Model checking completed. No error has been found.'; then
    echo "FAIL $name: TLC did not report a completed model check" >&2
    printf '%s\n' "$out" | tail -20 >&2
    exit 1
  fi
  if ! printf '%s\n' "$out" | grep -qE 'states generated'; then
    echo "FAIL $name: TLC produced no state count" >&2
    printf '%s\n' "$out" | tail -20 >&2
    exit 1
  fi
  printf '%s\n' "$out" | grep -E 'states generated' | tail -1 | sed 's/^/   /'
done

echo "== tla+ vacuity probes =="
"$root/scripts-vacuity.sh"

echo "== all checks passed =="
