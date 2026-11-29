#!/usr/bin/env bash
# Asserts container hardening invariants on the repo's Dockerfiles.
#
#   1. Every FROM (after ARG expansion) is pinned with @sha256:<64 hex>.
#   2. The runtime image (service/agent_intake_single) sets a non-root USER,
#      declares a HEALTHCHECK, and copies the app with --chown.
#   3. The checker itself rejects a fixture Dockerfile with `FROM x:latest`
#      and no USER (negative control: proves the checks can fail).
#
# Usage: scripts/test-dockerfiles.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

check_dockerfile() {
  local file="$1" runtime="$2"
  python3 - "$file" "$runtime" <<'PY'
import re
import sys

path, runtime = sys.argv[1], sys.argv[2] == "runtime"

lines = []
buf = ""
for raw in open(path, encoding="utf-8"):
    stripped = raw.rstrip("\n")
    if not buf and stripped.lstrip().startswith("#"):
        continue
    if stripped.endswith("\\"):
        buf += stripped[:-1] + " "
        continue
    lines.append((buf + stripped).strip())
    buf = ""
if buf:
    lines.append(buf.strip())

errors = []
args = {}
stages = set()
saw_from = False
user = None
healthcheck = False
chown_copy = False


def expand(text):
    def repl(m):
        name = m.group(1) or m.group(2)
        return args.get(name, m.group(0))

    return re.sub(r"\$\{(\w+)\}|\$(\w+)", repl, text)


for line in lines:
    if not line:
        continue
    parts = line.split()
    instr = parts[0].upper()
    if instr == "ARG" and len(parts) > 1:
        name, _, default = parts[1].partition("=")
        if default or name not in args:
            args[name] = default
    elif instr == "FROM":
        saw_from = True
        rest = [p for p in parts[1:] if not p.startswith("--")]
        image = expand(rest[0])
        if len(rest) >= 3 and rest[1].upper() == "AS":
            stages.add(rest[2])
        if image == "scratch" or image in stages:
            continue
        if "$" in image:
            errors.append(f"FROM '{image}' has an unresolved ARG")
        elif not re.search(r"@sha256:[0-9a-f]{64}$", image):
            errors.append(f"FROM '{image}' is not pinned by @sha256 digest")
    elif instr == "USER" and len(parts) > 1:
        user = parts[1]
    elif instr == "HEALTHCHECK":
        if len(parts) > 1 and parts[1].upper() != "NONE":
            healthcheck = True
    elif instr == "COPY" and any(p.startswith("--chown=") for p in parts[1:]):
        chown_copy = True

if not saw_from:
    errors.append("no FROM instruction found")
if runtime:
    if user is None or user.split(":")[0] in ("root", "0"):
        errors.append("runtime image must set a non-root USER")
    if not healthcheck:
        errors.append("runtime image must declare a HEALTHCHECK")
    if not chown_copy:
        errors.append("runtime image must COPY app files with --chown")

for e in errors:
    print(f"  FAIL {path}: {e}")
sys.exit(1 if errors else 0)
PY
}

status=0

echo "== real Dockerfiles =="
check_dockerfile "$ROOT/service/agent_intake_single/Dockerfile" runtime || status=1
check_dockerfile "$ROOT/service/hld_pdf_generator/Dockerfile" base || status=1
check_dockerfile "$ROOT/backend/lib/python-build-image/Dockerfile" base || status=1
if [ "$status" -eq 0 ]; then
  echo "  OK all Dockerfiles pass"
fi

echo "== negative control: fixture must fail =="
FIXTURE_DIR="$(mktemp -d)"
trap 'rm -r "$FIXTURE_DIR"' EXIT
printf 'FROM x:latest\nCMD ["true"]\n' > "$FIXTURE_DIR/Dockerfile"
if check_dockerfile "$FIXTURE_DIR/Dockerfile" runtime >/dev/null; then
  echo "  FAIL checker accepted a floating-tag, no-USER fixture"
  status=1
else
  echo "  OK checker rejected the fixture"
fi

if [ "$status" -eq 0 ]; then
  echo "PASS"
else
  echo "FAILED"
fi
exit "$status"
