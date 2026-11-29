#!/usr/bin/env bash
# Asserts container hardening invariants on the repo's Dockerfiles.
#
#   1. Every FROM (after ARG expansion) is pinned with @sha256:<64 hex>.
#   2. The runtime image (service/agent_intake_single) sets a non-root USER,
#      declares a HEALTHCHECK, and copies the app with --chown.
#   3. When the registry is reachable, every @sha256: digest in a FROM or
#      COPY --from resolves to an image index / manifest list (multi-platform),
#      not a single-platform child manifest. A single-platform pin silently
#      fixes the image to one architecture and breaks builds on the other.
#      Skipped with a notice when offline or when SKIP_REGISTRY_CHECK=1.
#   4. The checker itself rejects fixture Dockerfiles (floating `FROM x:latest`
#      with no USER; a COPY --from pinned to a single-platform digest) —
#      negative controls that prove the checks can fail.
#
# Usage: scripts/test-dockerfiles.sh
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

check_dockerfile() {
  local file="$1" runtime="$2"
  python3 - "$file" "$runtime" <<'PY'
import json
import os
import re
import socket
import sys
import urllib.error
import urllib.request

path, runtime = sys.argv[1], sys.argv[2] == "runtime"

INDEX_TYPES = (
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
)
ACCEPT = ", ".join(
    INDEX_TYPES
    + (
        "application/vnd.oci.image.manifest.v1+json",
        "application/vnd.docker.distribution.manifest.v2+json",
    )
)
DIGEST_RE = re.compile(r"@sha256:[0-9a-f]{64}$")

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
digest_refs = []  # external images pinned by digest (FROM and COPY --from)


def expand(text):
    def repl(m):
        name = m.group(1) or m.group(2)
        return args.get(name, m.group(0))

    return re.sub(r"\$\{(\w+)\}|\$(\w+)", repl, text)


def split_ref(ref):
    """Return (registry host, repository, digest) for 'host/repo:tag@sha256:...'."""
    name, _, digest = ref.partition("@")
    first, _, remainder = name.partition("/")
    if remainder and ("." in first or ":" in first or first == "localhost"):
        host, repo = first, remainder
    else:
        host, repo = "registry-1.docker.io", name
        if "/" not in repo:
            repo = "library/" + repo
    last = repo.rsplit("/", 1)[-1]
    if ":" in last:
        repo = repo[: len(repo) - len(last)] + last.split(":", 1)[0]
    return host, repo, digest


def fetch_manifest(host, repo, digest):
    url = f"https://{host}/v2/{repo}/manifests/{digest}"
    token = None
    for _ in range(2):
        req = urllib.request.Request(url, headers={"Accept": ACCEPT})
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                ctype = (resp.headers.get("Content-Type") or "").split(";")[0].strip()
                body = json.loads(resp.read().decode("utf-8"))
                return ctype or body.get("mediaType", "")
        except urllib.error.HTTPError as e:
            challenge = e.headers.get("WWW-Authenticate", "")
            if e.code == 401 and token is None and challenge.lower().startswith("bearer"):
                params = dict(re.findall(r'(\w+)="([^"]*)"', challenge))
                realm = params.get("realm")
                if not realm:
                    raise
                query = [f"scope={params.get('scope') or f'repository:{repo}:pull'}"]
                if params.get("service"):
                    query.append(f"service={params['service']}")
                with urllib.request.urlopen(realm + "?" + "&".join(query), timeout=15) as r:
                    data = json.loads(r.read().decode("utf-8"))
                token = data.get("token") or data.get("access_token")
                continue
            raise
    raise RuntimeError("registry authentication failed")


def check_index(ref):
    """Return 'ok', 'skip', or an error string."""
    host, repo, digest = split_ref(ref)
    try:
        media = fetch_manifest(host, repo, digest.lstrip("@"))
    except urllib.error.HTTPError as e:
        return f"{ref}: registry returned HTTP {e.code} for the digest"
    except (urllib.error.URLError, socket.timeout, OSError):
        return "skip"
    except (ValueError, RuntimeError) as e:
        return f"{ref}: could not read manifest ({e})"
    if media in INDEX_TYPES:
        return "ok"
    return (
        f"{ref}: digest is a single-platform manifest ({media or 'unknown type'}), "
        "not an image index; pin the multi-platform index digest instead"
    )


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
        elif not DIGEST_RE.search(image):
            errors.append(f"FROM '{image}' is not pinned by @sha256 digest")
        else:
            digest_refs.append(image)
    elif instr == "USER" and len(parts) > 1:
        user = parts[1]
    elif instr == "HEALTHCHECK":
        if len(parts) > 1 and parts[1].upper() != "NONE":
            healthcheck = True
    elif instr == "COPY":
        if any(p.startswith("--chown=") for p in parts[1:]):
            chown_copy = True
        for p in parts[1:]:
            if p.startswith("--from="):
                source = expand(p[len("--from="):])
                if source in stages or source.isdigit():
                    continue
                if DIGEST_RE.search(source):
                    digest_refs.append(source)

if not saw_from:
    errors.append("no FROM instruction found")
if runtime:
    if user is None or user.split(":")[0] in ("root", "0"):
        errors.append("runtime image must set a non-root USER")
    if not healthcheck:
        errors.append("runtime image must declare a HEALTHCHECK")
    if not chown_copy:
        errors.append("runtime image must COPY app files with --chown")

if os.environ.get("SKIP_REGISTRY_CHECK") == "1":
    if digest_refs:
        print(f"  NOTICE {path}: SKIP registry index check (SKIP_REGISTRY_CHECK=1)")
else:
    for ref in dict.fromkeys(digest_refs):
        result = check_index(ref)
        if result == "skip":
            print(f"  NOTICE {path}: SKIP registry index check, registry unreachable (offline?): {ref}")
        elif result != "ok":
            errors.append(result)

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

echo "== negative control: single-platform COPY --from digest must fail =="
# linux/amd64 child manifest of ghcr.io/astral-sh/uv:0.13.9 (the former pin).
mkdir -p "$FIXTURE_DIR/single"
printf 'FROM scratch\nCOPY --from=ghcr.io/astral-sh/uv:0.13.9@sha256:49fe3c925d4b7a84ba2ef19883307bba2bbcf929a22040afb46f2dd092d13aeb /uv /bin/\n' > "$FIXTURE_DIR/single/Dockerfile"
rc=0
out="$(check_dockerfile "$FIXTURE_DIR/single/Dockerfile" base)" || rc=$?
if printf '%s' "$out" | grep -q 'SKIP registry index check'; then
  echo "  NOTICE skipped: registry index check unavailable (offline or SKIP_REGISTRY_CHECK=1)"
elif [ "$rc" -ne 0 ] && printf '%s' "$out" | grep -q 'single-platform manifest'; then
  echo "  OK checker rejected the single-platform digest"
else
  echo "  FAIL checker accepted a single-platform COPY --from digest"
  printf '%s\n' "$out"
  status=1
fi

if [ "$status" -eq 0 ]; then
  echo "PASS"
else
  echo "FAILED"
fi
exit "$status"
