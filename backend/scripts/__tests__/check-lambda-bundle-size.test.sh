#!/usr/bin/env bash
# Harness for backend/scripts/check-lambda-bundle-size.sh.
#
# Builds synthetic cdk.out directories under $TMPDIR (sparse files via
# `truncate -s`, so no real disk is used; du -sb counts apparent size) and
# asserts on the script's exit code and table output.
#
# Usage:  bash backend/scripts/__tests__/check-lambda-bundle-size.test.sh
# Override the script under test with CHECK_SCRIPT=/path/to/script.
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPT="${CHECK_SCRIPT:-${HERE}/../check-lambda-bundle-size.sh}"

BASE="$(mktemp -d "${TMPDIR:-/tmp}/check-lambda-bundle-size.XXXXXX")"
trap 'rm -r -- "${BASE}"' EXIT

PASS=0
FAIL=0
CASE=0
RC=0
OUT=""

pass() { PASS=$((PASS + 1)); printf 'ok   - %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'FAIL - %s\n' "$1"; printf '       %s\n' "${2:-}"; }

assert_rc() {
  if [ "${RC}" -eq "$2" ]; then pass "$1 (exit ${RC})"; else fail "$1" "expected exit $2, got ${RC}; output: ${OUT}"; fi
}

assert_match() {
  if printf '%s\n' "${OUT}" | grep -E -q -- "$2"; then pass "$1"; else fail "$1" "no match for /$2/ in: ${OUT}"; fi
}

# new_out -> sets OUTDIR to a fresh empty cdk.out path (not a subshell, so
# CASE increments and every case gets its own directory)
new_out() {
  CASE=$((CASE + 1))
  OUTDIR="${BASE}/case${CASE}/cdk.out"
  mkdir -p "${OUTDIR}"
}

# add_asset <out> <hash> <size-mb>: unzipped asset dir holding one sparse file
add_asset() {
  mkdir -p "$1/asset.$2"
  truncate -s "${3}M" "$1/asset.$2/payload.bin"
}

# write_stack <out> <stack> <code-hash> [<layer-hash>] [<manifest: yes|no>]
write_stack() {
  local out="$1" stack="$2" code="$3" layer="${4:-}" manifest="${5:-yes}" layers_prop="" layer_res=""
  if [ -n "${layer}" ]; then
    layers_prop=', "Layers": [{"Ref": "SharedLayer"}]'
    layer_res=', "SharedLayer": {"Type": "AWS::Lambda::LayerVersion", "Properties": {"Content": {"S3Bucket": "b", "S3Key": "'"${layer}"'.zip"}}}'
  fi
  cat > "${out}/${stack}.template.json" <<JSON
{"Resources": {"Fn1": {"Type": "AWS::Lambda::Function", "Properties": {"Code": {"S3Bucket": "b", "S3Key": "${code}.zip"}${layers_prop}}}${layer_res}}}
JSON
  if [ "${manifest}" = "yes" ]; then
    local files="\"${code}\": {\"source\": {\"path\": \"asset.${code}\", \"packaging\": \"zip\"}}"
    [ -z "${layer}" ] || files="${files}, \"${layer}\": {\"source\": {\"path\": \"asset.${layer}\", \"packaging\": \"zip\"}}"
    printf '{"version": "36.0.0", "files": {%s}}\n' "${files}" > "${out}/${stack}.assets.json"
  fi
}

run_check() {
  OUT="$("${SCRIPT}" "$@" 2>&1)"
  RC=$?
}

H1=1111111111111111
H2=2222222222222222

# 1. small function + layer is OK and sizes are summed
new_out; out="${OUTDIR}"; add_asset "${out}" "${H1}" 1; add_asset "${out}" "${H2}" 2
write_stack "${out}" stk "${H1}" "${H2}"
run_check "${out}"
assert_rc "1 MB code + 2 MB layer exits 0" 0
assert_match "row shows code 1.0, layers 2.0, total 3.0, OK" 'Fn1 +\| 1\.0 +\| 2\.0 +\| 3\.0 +\| OK'
assert_match "header columns present" 'STACK +\| FUNCTION +\| CODE_MB +\| LAYERS_MB +\| TOTAL_MB +\| STATUS'

# 2. 245 MB total (200 code + 45 layer) fails the build
new_out; out="${OUTDIR}"; add_asset "${out}" "${H1}" 200; add_asset "${out}" "${H2}" 45
write_stack "${out}" stk "${H1}" "${H2}"
run_check "${out}"
assert_rc "245 MB code + layer exits 1" 1
assert_match "row reports 245.0 total and FAIL" 'Fn1 +\| 200\.0 +\| 45\.0 +\| 245\.0 +\| FAIL'

# 3. code alone under the limit but layer pushes it over: layers count
new_out; out="${OUTDIR}"; add_asset "${out}" "${H1}" 100; add_asset "${out}" "${H2}" 150
write_stack "${out}" stk "${H1}" "${H2}"
run_check "${out}"
assert_rc "100 MB code + 150 MB layer exits 1 (layer counted)" 1

# 4. between warn and fail thresholds: exit 0 with WARN
new_out; out="${OUTDIR}"; add_asset "${out}" "${H1}" 120; add_asset "${out}" "${H2}" 119
write_stack "${out}" stk "${H1}" "${H2}"
run_check "${out}"
assert_rc "239 MB total exits 0" 0
assert_match "row reports WARN" 'Fn1 +\| .*\| 239\.0 +\| WARN'

# 5. missing code asset is skipped
new_out; out="${OUTDIR}"
write_stack "${out}" stk "${H1}"
run_check "${out}"
assert_rc "missing asset exits 0" 0
assert_match "row reports SKIP for the missing asset" 'Fn1 +\| .*\| SKIP \(code asset missing'
assert_match "all-skipped run prints a notice" 'NOTICE: no Lambda asset was measured'

# 6. code present but layer asset missing: skipped, not under-counted
new_out; out="${OUTDIR}"; add_asset "${out}" "${H1}" 1
write_stack "${out}" stk "${H1}" "${H2}"
run_check "${out}"
assert_rc "missing layer asset exits 0" 0
assert_match "row reports SKIP for the missing layer asset" 'Fn1 +\| .*\| SKIP \(layer asset missing'

# 7. without an assets.json manifest the asset.<hash> convention still resolves
new_out; out="${OUTDIR}"; add_asset "${out}" "${H1}" 1; add_asset "${out}" "${H2}" 2
write_stack "${out}" stk "${H1}" "${H2}" no
run_check "${out}"
assert_rc "no assets.json exits 0" 0
assert_match "resolves via asset.<hash> fallback" 'Fn1 +\| 1\.0 +\| 2\.0 +\| 3\.0 +\| OK'

# 8. assets.json path mapping is honoured over the asset.<hash> name
new_out; out="${OUTDIR}"; add_asset "${out}" mapped 3
write_stack "${out}" stk "${H1}"
printf '{"files": {"%s": {"source": {"path": "asset.mapped", "packaging": "zip"}}}}\n' "${H1}" > "${out}/stk.assets.json"
run_check "${out}"
assert_rc "manifest-mapped path exits 0" 0
assert_match "measures the mapped directory" 'Fn1 +\| 3\.0 +\| 0\.0 +\| 3\.0 +\| OK'

# 9. inline-code function is skipped
new_out; out="${OUTDIR}"
printf '{"Resources": {"Inline1": {"Type": "AWS::Lambda::Function", "Properties": {"Code": {"ZipFile": "x"}}}}}\n' > "${out}/stk.template.json"
run_check "${out}"
assert_rc "inline code exits 0" 0
assert_match "row reports SKIP (inline code)" 'Inline1 +\| .*\| SKIP \(inline code\)'

# 10. fallback sizing path (no GNU du -b) gives the same verdicts
new_out; out="${OUTDIR}"; add_asset "${out}" "${H1}" 200; add_asset "${out}" "${H2}" 45
write_stack "${out}" stk "${H1}" "${H2}"
CHECK_BUNDLE_SIZE_FORCE_FALLBACK=1 run_check "${out}"
assert_rc "fallback sizing: 245 MB exits 1" 1
assert_match "fallback sizing: total 245.0 FAIL" 'Fn1 +\| 200\.0 +\| 45\.0 +\| 245\.0 +\| FAIL'

# 11. threshold overrides
new_out; out="${OUTDIR}"; add_asset "${out}" "${H1}" 5
write_stack "${out}" stk "${H1}"
BUNDLE_FAIL_MB=4 BUNDLE_WARN_MB=2 run_check "${out}"
assert_rc "BUNDLE_FAIL_MB=4 fails a 5 MB bundle" 1

# 12. input errors
run_check "${BASE}/does-not-exist"
assert_rc "missing cdk.out directory exits 1" 1
new_out; out="${OUTDIR}"
run_check "${out}"
assert_rc "cdk.out without templates exits 1" 1

printf '\n%d passed, %d failed\n' "${PASS}" "${FAIL}"
[ "${FAIL}" -eq 0 ]
