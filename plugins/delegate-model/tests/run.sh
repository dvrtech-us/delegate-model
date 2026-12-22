#!/bin/bash
# Runs every tests/unit and tests/e2e file through node --test, all at the same time.
# bash 3.2 compatible: no associative arrays, mapfile, or timeout(1).

TESTS_DIR=$(cd "$(dirname "$0")" && pwd)
NODE=$(command -v node)
if [ -z "$NODE" ]; then
  echo "FAIL: node not found"
  exit 1
fi

# The caller's own delegation settings must not change what is tested.
unset DELEGATE_DEPTH DELEGATE_MAX_DEPTH DELEGATE_SANDBOX DELEGATE_NO_WORKTREE DELEGATE_KEEP_RUNS
unset DELEGATE_TIMEOUT_SECS DELEGATE_NO_EXTRA_BIN_DIRS CLAUDE_PLUGIN_DATA MOCK_CONFIG MOCK_SPAWN_MARKER

# TAP gives the same summary lines on every Node version that can select a reporter.
REPORTER=
if "$NODE" --help 2>/dev/null | grep -q -- '--test-reporter'; then
  REPORTER=--test-reporter=tap
fi

OUT=$(mktemp -d "${TMPDIR:-/tmp}/delegate-run-XXXXXX") || exit 1
trap 'rm -rf "$OUT"' EXIT

FILES=()
PIDS=()
for f in "$TESTS_DIR"/unit/*.test.js "$TESTS_DIR"/e2e/*.test.js; do
  [ -f "$f" ] || continue
  i=${#FILES[@]}
  FILES[$i]=$f
  "$NODE" --test $REPORTER "$f" >"$OUT/$i" 2>&1 &
  PIDS[$i]=$!
done

count() {
  awk -v key="$1" '$1 == "#" && $2 == key { n += $3 } END { print n + 0 }' "$2"
}

PASS=0
FAIL=0
SKIP=0
BROKEN=0
i=0
while [ $i -lt ${#FILES[@]} ]; do
  wait "${PIDS[$i]}"
  status=$?
  name=${FILES[$i]#"$TESTS_DIR"/}
  p=$(count pass "$OUT/$i")
  f=$(($(count fail "$OUT/$i") + $(count cancelled "$OUT/$i")))
  s=$(count skipped "$OUT/$i")
  PASS=$((PASS + p))
  FAIL=$((FAIL + f))
  SKIP=$((SKIP + s))
  printf '%-30s %4d pass %3d fail %3d skip\n' "$name" "$p" "$f" "$s"
  grep -E '^ *ok .*# SKIP' "$OUT/$i" | sed 's/^ */    skipped: /'
  if [ $status -ne 0 ] || [ $((p + f + s)) -eq 0 ]; then
    BROKEN=$((BROKEN + 1))
    # Failed tests with their details; the whole log if there is no TAP to pick from.
    if grep -qE '^ *not ok ' "$OUT/$i"; then
      awk '/^ *not ok / { show = 1 } show { print } show && /^ *\.\.\.$/ { show = 0 }' "$OUT/$i"
    else
      cat "$OUT/$i"
    fi
  fi
  i=$((i + 1))
done

printf '\n%d passed, %d failed, %d skipped (%d files, %ds)\n' "$PASS" "$FAIL" "$SKIP" "${#FILES[@]}" "$SECONDS"
if [ "$BROKEN" -ne 0 ] || [ "$FAIL" -ne 0 ] || [ "$PASS" -eq 0 ]; then
  echo FAIL
  exit 1
fi
echo PASS
