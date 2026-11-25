#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="$(mktemp -d)"
cleanup() {
  rm -rf "$work"
  rm -f "$root"/specs/*_TTrace_* "$root"/specs/*.bin 2>/dev/null || true
}
trap cleanup EXIT
cleanup

echo "== lean proofs =="
if command -v lake >/dev/null 2>&1; then
  if grep -RInE '(^|[^A-Za-z0-9_])(sorryAx|sorry|admit|native_decide|unsafe)([^A-Za-z0-9_]|$)' "$root/proofs" --include='*.lean' | grep -v '/\.lake/'; then
    echo "FAIL: Lean proofs contain an unproved or unsafe construct" >&2
    exit 1
  fi
  if grep -RInE '(^|[^A-Za-z0-9_])axiom([^A-Za-z0-9_]|$)' "$root/proofs" --include='*.lean' | grep -v '/\.lake/'; then
    echo "FAIL: Lean proofs declare a new axiom" >&2
    exit 1
  fi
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
  tlc() { if command -v timeout >/dev/null 2>&1; then timeout 300 java -cp "$TLA_JAR" tlc2.TLC "$@"; else java -cp "$TLA_JAR" tlc2.TLC "$@"; fi; }
elif command -v tlc >/dev/null 2>&1; then
  tlc() { if command -v timeout >/dev/null 2>&1; then timeout 300 "$(command -v tlc)" "$@"; else command tlc "$@"; fi; }
else
  echo "SKIP: neither tlc nor TLA_JAR is available" >&2
  exit 1
fi

for tla in "$root"/specs/*.tla; do
  name="$(basename "${tla%.tla}")"
  if [ ! -f "$root/specs/$name.cfg" ]; then
    echo "FAIL $name: model has no .cfg and would never be checked" >&2
    exit 1
  fi
done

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
    if [ ! -s "$expected_file" ]; then
      echo "FAIL $name: empty .expect file accepts any failure" >&2
      exit 1
    fi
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
