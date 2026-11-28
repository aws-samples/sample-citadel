#!/usr/bin/env bash
# check-lambda-bundle-size.sh
#
# Guards the Lambda unzipped-size limit (250 MB for the function code plus all
# of its layers) after `cdk synth` has bundled every asset. For each
# AWS::Lambda::Function in every *.template.json under cdk.out it sums the
# unzipped size (`du -sb`) of the function's code asset and the assets of the
# AWS::Lambda::LayerVersion resources it references, prints one table row per
# function, and fails the build before a deploy would hit the service limit.
#
# Usage:
#   backend/scripts/check-lambda-bundle-size.sh [path-to-cdk.out]
#
# The cdk.out path defaults to <backend>/cdk.out and may also be given via the
# CDK_OUT_DIR env var. Thresholds (MB = 1024*1024 bytes, comparison is strict
# "greater than") default to 200 (warn) and 240 (fail) and may be overridden
# with BUNDLE_WARN_MB / BUNDLE_FAIL_MB.
#
# Asset resolution: Code.S3Key / Content.S3Key is "<hash>.zip". The hash is
# mapped to a directory through the <stack>.assets.json manifests in cdk.out
# (files.<hash>.source.path), falling back to cdk.out/asset.<hash>. Functions
# whose code is inline (ZipFile), a container image, or whose code/layer asset
# is not on disk (for example CITADEL_SKIP_BUNDLING placeholders) are reported
# as SKIP and never fail the check. Layers referenced by literal ARN (not
# defined in the same template) are outside the synthesized output and are
# not counted.
#
# Exit codes:
#   0 - no function above the fail threshold (warnings and skips allowed)
#   1 - at least one function above the fail threshold, or a usage/input error
set -euo pipefail

log() {
  printf '%s\n' "$*" >&2
}

die() {
  log "ERROR: $*"
  exit 1
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

CDK_OUT_DIR="${1:-${CDK_OUT_DIR:-${BACKEND_DIR}/cdk.out}}"
WARN_MB="${BUNDLE_WARN_MB:-200}"
FAIL_MB="${BUNDLE_FAIL_MB:-240}"

case "${WARN_MB}${FAIL_MB}" in
  '' | *[!0-9]*) die "BUNDLE_WARN_MB and BUNDLE_FAIL_MB must be non-negative integers" ;;
esac
[ "${WARN_MB}" -le "${FAIL_MB}" ] || die "BUNDLE_WARN_MB (${WARN_MB}) must not exceed BUNDLE_FAIL_MB (${FAIL_MB})"

[ -d "${CDK_OUT_DIR}" ] || die "cdk.out directory not found at '${CDK_OUT_DIR}'. Run 'npx cdk synth' first, or pass the path explicitly."
command -v python3 >/dev/null 2>&1 || die "python3 is required to parse the CloudFormation templates"

WARN_BYTES=$((WARN_MB * 1024 * 1024))
FAIL_BYTES=$((FAIL_MB * 1024 * 1024))

# Apparent size in bytes of a file or directory tree. GNU `du -sb` where
# available; BSD/macOS du has no -b, so fall back to summing file sizes.
# CHECK_BUNDLE_SIZE_FORCE_FALLBACK=1 forces the fallback (used by the harness).
size_bytes() {
  local path="$1" out
  if [ -z "${CHECK_BUNDLE_SIZE_FORCE_FALLBACK:-}" ] && out="$(du -sb -- "${path}" 2>/dev/null)"; then
    printf '%s\n' "${out%%[[:space:]]*}"
  else
    python3 - "${path}" <<'PY_SIZE'
import os, sys
p = sys.argv[1]
total = 0
if os.path.isdir(p):
    for root, _dirs, files in os.walk(p):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
else:
    total = os.lstat(p).st_size
print(total)
PY_SIZE
  fi
}

# Resolve every function to "stack|logicalId|codeAssetPath|layerPath,layerPath|skipReason".
RESOLVED="$(python3 - "${CDK_OUT_DIR}" <<'PY_RESOLVE'
import glob, json, os, sys

out = sys.argv[1]


def load(path):
    with open(path, encoding="utf-8") as fh:
        return json.load(fh)


assets = {}
for manifest in sorted(glob.glob(os.path.join(out, "*.assets.json"))):
    for digest, meta in (load(manifest).get("files") or {}).items():
        src = (meta.get("source") or {}).get("path")
        if src:
            assets.setdefault(digest, src)


def asset_dir(s3_key):
    """Return (path or None, hash) for an S3Key like '<hash>.zip'."""
    digest = os.path.basename(s3_key)
    if digest.endswith(".zip"):
        digest = digest[: -len(".zip")]
    candidates = []
    if digest in assets:
        candidates.append(assets[digest])
    candidates.append("asset." + digest)
    for rel in candidates:
        full = os.path.join(out, rel)
        if os.path.exists(full):
            return full, digest
    return None, digest


templates = sorted(glob.glob(os.path.join(out, "*.template.json")))
if not templates:
    sys.stderr.write("ERROR: no *.template.json files found in %s\n" % out)
    sys.exit(1)

for tpl in templates:
    stack = os.path.basename(tpl)[: -len(".template.json")]
    resources = load(tpl).get("Resources") or {}
    layers = {
        lid: res
        for lid, res in resources.items()
        if res.get("Type") == "AWS::Lambda::LayerVersion"
    }
    for lid, res in resources.items():
        if res.get("Type") != "AWS::Lambda::Function":
            continue
        code = (res.get("Properties") or {}).get("Code") or {}
        s3_key = code.get("S3Key") if isinstance(code, dict) else None
        reason = ""
        code_path = ""
        layer_paths = []
        if not isinstance(s3_key, str) or not s3_key:
            if isinstance(code, dict) and "ZipFile" in code:
                reason = "inline code"
            elif isinstance(code, dict) and "ImageUri" in code:
                reason = "container image"
            else:
                reason = "no literal Code.S3Key"
        else:
            code_path, digest = asset_dir(s3_key)
            if code_path is None:
                reason = "code asset missing (%s)" % digest[:12]
        if not reason:
            for ref in (res.get("Properties") or {}).get("Layers") or []:
                target = layers.get(ref.get("Ref")) if isinstance(ref, dict) else None
                if target is None:
                    continue  # external layer (literal ARN): not in cdk.out
                content = (target.get("Properties") or {}).get("Content") or {}
                layer_key = content.get("S3Key") if isinstance(content, dict) else None
                if not isinstance(layer_key, str) or not layer_key:
                    reason = "layer %s has no literal Content.S3Key" % ref["Ref"]
                    break
                layer_path, digest = asset_dir(layer_key)
                if layer_path is None:
                    reason = "layer asset missing (%s)" % digest[:12]
                    break
                if layer_path not in layer_paths and layer_path != code_path:
                    layer_paths.append(layer_path)
        if reason:
            code_path, layer_paths = "", []
        print("|".join([stack, lid, code_path or "", ",".join(layer_paths), reason]))
PY_RESOLVE
)" || die "failed to resolve Lambda assets from '${CDK_OUT_DIR}'"

fmt_mb() {
  awk -v b="$1" 'BEGIN { printf "%.1f", b / 1048576 }'
}

measured=0
skipped=0
warned=0
failed=0
ROWS="$(printf 'STACK\tFUNCTION\tCODE_MB\tLAYERS_MB\tTOTAL_MB\tSTATUS')"

while IFS='|' read -r stack lid code_path layer_paths reason; do
  [ -n "${stack}" ] || continue
  if [ -n "${reason}" ]; then
    skipped=$((skipped + 1))
    ROWS+=$'\n'"$(printf '%s\t%s\t-\t-\t-\tSKIP (%s)' "${stack}" "${lid}" "${reason}")"
    continue
  fi
  code_bytes="$(size_bytes "${code_path}")"
  layer_bytes=0
  if [ -n "${layer_paths}" ]; then
    IFS=',' read -r -a layer_list <<< "${layer_paths}"
    for layer_path in "${layer_list[@]}"; do
      layer_bytes=$((layer_bytes + $(size_bytes "${layer_path}")))
    done
  fi
  total_bytes=$((code_bytes + layer_bytes))
  measured=$((measured + 1))
  status="OK"
  if [ "${total_bytes}" -gt "${FAIL_BYTES}" ]; then
    status="FAIL (> ${FAIL_MB} MB)"
    failed=$((failed + 1))
    if [ -n "${GITHUB_ACTIONS:-}" ]; then
      printf '::error::%s %s bundle is %s MB (limit %s MB)\n' "${stack}" "${lid}" "$(fmt_mb "${total_bytes}")" "${FAIL_MB}"
    fi
  elif [ "${total_bytes}" -gt "${WARN_BYTES}" ]; then
    status="WARN (> ${WARN_MB} MB)"
    warned=$((warned + 1))
    if [ -n "${GITHUB_ACTIONS:-}" ]; then
      printf '::warning::%s %s bundle is %s MB (warn at %s MB)\n' "${stack}" "${lid}" "$(fmt_mb "${total_bytes}")" "${WARN_MB}"
    fi
  fi
  ROWS+=$'\n'"$(printf '%s\t%s\t%s\t%s\t%s\t%s' "${stack}" "${lid}" "$(fmt_mb "${code_bytes}")" "$(fmt_mb "${layer_bytes}")" "$(fmt_mb "${total_bytes}")" "${status}")"
done <<< "${RESOLVED}"

# Column-align with per-column widths taken from the widest cell.
printf '%s\n' "${ROWS}" | awk -F'\t' '
  { rows[NR] = $0; for (i = 1; i <= NF; i++) if (length($i) > w[i]) w[i] = length($i); n = NF }
  END {
    for (r = 1; r <= NR; r++) {
      split(rows[r], c, "\t"); line = ""
      for (i = 1; i <= n; i++) line = line (i == n ? c[i] : sprintf("%-" w[i] "s | ", c[i]))
      print line
    }
  }'

printf '\nmeasured=%d skipped=%d warn=%d fail=%d (warn > %d MB, fail > %d MB)\n' \
  "${measured}" "${skipped}" "${warned}" "${failed}" "${WARN_MB}" "${FAIL_MB}"

if [ "${measured}" -eq 0 ]; then
  printf 'NOTICE: no Lambda asset was measured (%d function(s) skipped). Expected with CITADEL_SKIP_BUNDLING placeholders; with real bundling it means cdk.out holds no function assets.\n' "${skipped}"
  if [ -n "${GITHUB_ACTIONS:-}" ]; then
    printf '::warning::Lambda bundle size check measured nothing (%d skipped)\n' "${skipped}"
  fi
fi

if [ "${failed}" -gt 0 ]; then
  log "ERROR: ${failed} function(s) exceed ${FAIL_MB} MB unzipped (code + layers); Lambda rejects deployments above 250 MB."
  exit 1
fi
exit 0
