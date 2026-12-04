#!/usr/bin/env bash
# Test suite for scripts/check-allowlist-expiry.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="$SCRIPT_DIR/check-allowlist-expiry.sh"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
TMPDIR_BASE="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_BASE"' EXIT

pass=0
fail=0

run_test() {
  local name="$1"
  shift
  echo -n "  TEST: $name ... "
  if "$@"; then
    echo "PASS"
    pass=$((pass + 1))
  else
    echo "FAIL"
    fail=$((fail + 1))
  fi
}

# ── Test 1: all future dates → exit 0 ──
test_all_future() {
  local f="$TMPDIR_BASE/all-future.md"
  cat > "$f" <<'MD'
## GHSA-xxxx — example
**Added: 2026-09-30** | **revisitBy: 2099-12-31**
**Recommended follow-ups (revisitBy: 2099-06-15):**
MD
  local out exit_code=0
  out=$("$SCRIPT" "$f" "2026-10-01") || exit_code=$?
  [[ "$exit_code" -eq 0 ]] || return 1
  [[ "$out" == *"2 revisitBy date(s)"* ]] || return 1
  [[ "$out" == *"All revisitBy dates are in the future"* ]] || return 1
}

# ── Test 2: one expired → exit 1 and names it ──
test_one_expired() {
  local f="$TMPDIR_BASE/one-expired.md"
  cat > "$f" <<'MD'
## GHSA-aaaa
**Added: 2026-09-30** | **revisitBy: 2026-10-01**
## GHSA-bbbb
**Recommended follow-ups (revisitBy: 2099-01-01):**
MD
  local out exit_code=0
  out=$("$SCRIPT" "$f" "2026-10-11") || exit_code=$?
  [[ "$exit_code" -eq 1 ]] || return 1
  [[ "$out" == *"EXPIRED"* ]] || return 1
  [[ "$out" == *"2026-10-01"* ]] || return 1
  [[ "$out" == *"1 expired"* ]] || return 1
}

# ── Test 3: zero dates found → exit 2 ──
test_zero_dates() {
  local f="$TMPDIR_BASE/no-dates.md"
  cat > "$f" <<'MD'
# Some markdown file
No revisit dates here at all.
MD
  local out exit_code=0
  out=$("$SCRIPT" "$f" "2026-10-01") || exit_code=$?
  [[ "$exit_code" -eq 2 ]] || return 1
  [[ "$out" == *"Zero revisitBy dates found"* ]] || return 1
}

# ── Test 4: real file today → exit 0, expired sections are skipped ──
test_real_file() {
  local real="$REPO_ROOT/audit-ci-allowlist-justifications.md"
  if [[ ! -f "$real" ]]; then
    echo "SKIP (real file not found)"
    pass=$((pass + 1))
    return 0
  fi
  local out exit_code=0
  # RESOLVED, STALE and WITHDRAWN sections keep their historical dates, so the
  # real file must pass at a date after all of them. Pin the date, so the test
  # does not change meaning as the calendar moves; the daily advisory job is
  # what runs the script against the real clock.
  out=$("$SCRIPT" "$real" "2026-12-04") || exit_code=$?
  [[ "$exit_code" -eq 0 ]] || { echo "(exit $exit_code)"; return 1; }
  [[ "$out" != *"EXPIRED"* ]] || return 1
  # At least one active entry is still checked (the file is not silently skipped)
  local count
  count=$(echo "$out" | grep -c 'revisitBy [0-9]') || true
  [[ "$count" -ge 1 ]] || { echo "(expected at least 1 dated entry, got $count)"; return 1; }
}

# ── Test 5: expired-on-today (boundary) → exit 1 ──
test_expired_on_today() {
  local f="$TMPDIR_BASE/today-boundary.md"
  cat > "$f" <<'MD'
**revisitBy: 2026-10-11**
MD
  local out exit_code=0
  out=$("$SCRIPT" "$f" "2026-10-11") || exit_code=$?
  [[ "$exit_code" -eq 1 ]] || return 1
  [[ "$out" == *"EXPIRED"* ]] || return 1
}

# ── Test 6: missing file → exit 2 ──
test_missing_file() {
  local out exit_code=0
  out=$("$SCRIPT" "$TMPDIR_BASE/nonexistent.md" "2026-10-01" 2>&1) || exit_code=$?
  [[ "$exit_code" -eq 2 ]] || return 1
}

# ── Test 7: RESOLVED, STALE and WITHDRAWN sections are skipped ──
test_skips_closed_sections() {
  local f="$TMPDIR_BASE/closed-sections.md"
  cat > "$f" <<'MD'
## GHSA-aaaa — pkg (HIGH) — RESOLVED, entry removed
**Added: 2026-01-01** | **revisitBy: 2026-02-01**
## GHSA-bbbb — pkg (HIGH) — STALE, entry removed
**Recommended follow-ups (revisitBy: 2026-02-02):**
## GHSA-cccc — pkg (HIGH) — WITHDRAWN, entry removed
**revisitBy: 2026-02-03**
## GHSA-dddd — pkg (LOW) (RESOLVED 2026-08-11; root allowlist entry removed 2026-08-12)
**revisitBy: 2026-02-04**
## GHSA-eeee — pkg (LOW)
**Added: 2026-09-30** | **revisitBy: 2099-01-01**
MD
  local out exit_code=0
  out=$("$SCRIPT" "$f" "2026-10-01") || exit_code=$?
  [[ "$exit_code" -eq 0 ]] || return 1
  [[ "$out" != *"EXPIRED"* ]] || return 1
  [[ "$out" == *"1 revisitBy date(s), 0 expired"* ]] || return 1
}

# ── Test 8: an active section after a skipped one is still checked ──
test_active_after_skipped_expired() {
  local f="$TMPDIR_BASE/active-after-skipped.md"
  cat > "$f" <<'MD'
## GHSA-aaaa — pkg — RESOLVED, entry removed
**revisitBy: 2026-02-01**
## GHSA-bbbb — pkg (LOW)
**revisitBy: 2026-03-01**
MD
  local out exit_code=0
  out=$("$SCRIPT" "$f" "2026-10-01") || exit_code=$?
  [[ "$exit_code" -eq 1 ]] || return 1
  [[ "$out" == *"2026-03-01"* ]] || return 1
  [[ "$out" != *"2026-02-01"* ]] || return 1
  [[ "$out" == *"1 expired"* ]] || return 1
}

# ── Test 9: every section closed → exit 0 (no active entry), not exit 2 ──
test_all_sections_closed() {
  local f="$TMPDIR_BASE/all-closed.md"
  cat > "$f" <<'MD'
# Allowlist
## GHSA-aaaa — pkg — RESOLVED, entry removed
**revisitBy: 2026-02-01**
MD
  local out exit_code=0
  out=$("$SCRIPT" "$f" "2026-10-01") || exit_code=$?
  [[ "$exit_code" -eq 0 ]] || return 1
  [[ "$out" == *"No active"* ]] || return 1
}

# ── Test 10: a heading that closes a section does not hide later lines in the intro ──
test_intro_lines_checked() {
  local f="$TMPDIR_BASE/intro.md"
  cat > "$f" <<'MD'
# Allowlist
Renew by **revisitBy: 2026-03-01** at the latest.
## GHSA-aaaa — pkg (LOW)
**revisitBy: 2099-01-01**
MD
  local out exit_code=0
  out=$("$SCRIPT" "$f" "2026-10-01") || exit_code=$?
  [[ "$exit_code" -eq 1 ]] || return 1
  [[ "$out" == *"2026-03-01"* ]] || return 1
}

echo "Running check-allowlist-expiry.sh tests..."
echo ""
run_test "all future dates → exit 0" test_all_future
run_test "one expired → exit 1, names it" test_one_expired
run_test "zero dates → exit 2" test_zero_dates
run_test "real file → exit 0, closed sections skipped" test_real_file
run_test "expired on today boundary → exit 1" test_expired_on_today
run_test "missing file → exit 2" test_missing_file
run_test "RESOLVED, STALE and WITHDRAWN sections are skipped" test_skips_closed_sections
run_test "active section after a skipped one is still checked" test_active_after_skipped_expired
run_test "all sections closed → exit 0, no active entry" test_all_sections_closed
run_test "intro lines before the first heading are checked" test_intro_lines_checked

echo ""
echo "Results: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
