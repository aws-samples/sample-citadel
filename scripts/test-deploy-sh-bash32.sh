#!/bin/bash
# Runs the deploy.sh stack-orchestration path under a real bash 3.2 (CIT-636).
#
# Usage:
#   bash scripts/test-deploy-sh-bash32.sh
#
# Why: macOS ships bash 3.2, and before bash 4.4 `set -u` treats "${arr[@]}" and
# "${arr[*]}" of an empty array as an unbound variable. deploy_all_stacks died on
# its success path that way after the edge stack, so the frontend stack was
# never deployed. The host shell is usually newer and cannot show it, so this
# runs scripts/lib/deploy-sh-bash32-inner.sh in the bash:3.2 container image.
#
# No AWS, CDK or network call is made inside the container (the stack deploy
# and the role boundary preflight are stubbed); the repo is mounted read-only.
#
# Environment:
#   BASH32_IMAGE   image to run (default public.ecr.aws/docker/library/bash:3.2)
#   DEPLOY_SH_REF  directory to mount instead of the repo; it must hold
#                  deploy.sh and scripts/lib/ (used to show the red run
#                  against another revision of deploy.sh)
#   CI=true        a failed image pull fails the run (otherwise the run is
#                  skipped when no local copy of the image exists)
#
# Exit: 0 when every check passes or docker is not installed (prints SKIP),
# non-zero otherwise.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
IMAGE="${BASH32_IMAGE:-public.ecr.aws/docker/library/bash:3.2}"
MOUNT="${DEPLOY_SH_REF:-$REPO_ROOT}"

if ! command -v docker >/dev/null 2>&1; then
  echo "SKIP: docker not available"
  exit 0
fi

pulled=false
for attempt in 1 2 3; do
  if docker pull "$IMAGE" >/dev/null 2>&1; then
    pulled=true
    break
  fi
  echo "docker pull $IMAGE failed (attempt $attempt of 3)" >&2
  [ "$attempt" -lt 3 ] && sleep $((attempt * 3))
done

if [ "$pulled" != true ]; then
  if [ "${CI:-}" = "true" ]; then
    echo "FAIL: could not pull $IMAGE after 3 attempts" >&2
    exit 1
  fi
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    echo "SKIP: could not pull $IMAGE and no local copy exists (set CI=true to make this a failure)"
    exit 0
  fi
  echo "Using the locally cached $IMAGE"
fi

docker run --rm -v "$MOUNT":/w:ro -w /w -e REPO_ROOT=/w "$IMAGE" \
  bash scripts/lib/deploy-sh-bash32-inner.sh
