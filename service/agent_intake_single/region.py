"""Deployment region and cross-region Bedrock inference-profile prefixes.

Dependency-free helper shared across arbiter Lambda functions via the bundled
layer. No AWS clients. ``deployment_region`` is the only function that reads
the environment, and ``count_unlisted_region`` is the only one that writes (a
log line and one stdout metric line).

One region is pinned per deployment: every Bedrock and boto3 client is built
from ``deployment_region()``, never from a literal or a literal default.
"""
from __future__ import annotations

import json
import logging
import os
import time
from typing import Optional

logger = logging.getLogger(__name__)

# Inference-profile prefix for a deployment whose region is not listed below.
# A global profile is the only profile an unlisted region may use outside
# strict data locality; the region is never mapped to a geography it is not in.
GLOBAL_PREFIX = 'global'

# Name of the CloudWatch EMF metric emitted once per resolution that meets an
# unlisted region (namespace ``Citadel/Arbiter``, dimension ``Component``).
UNLISTED_REGION_METRIC = 'UnlistedRegionWarning'

# The US commercial regions. ``us-gov-*`` and the ``us-iso*`` partitions are
# other partitions with their own profiles; they are not ``us``.
_US_COMMERCIAL_REGIONS = frozenset(
    ('us-east-1', 'us-east-2', 'us-west-1', 'us-west-2')
)


class RegionUnresolvedError(RuntimeError):
    """Neither AWS_REGION nor AWS_DEFAULT_REGION is set."""


def deployment_region() -> str:
    """Return the region this deployment runs in.

    Reads ``AWS_REGION`` then ``AWS_DEFAULT_REGION``. Lambda and AgentCore
    always set ``AWS_REGION``. Raises ``RegionUnresolvedError`` when both are
    absent or empty, so a misconfigured runtime fails loudly instead of
    silently calling Bedrock in a guessed region.
    """
    for name in ('AWS_REGION', 'AWS_DEFAULT_REGION'):
        value = os.environ.get(name)
        if value:
            return value
    raise RegionUnresolvedError(
        'Cannot determine the deployment region: neither AWS_REGION nor '
        'AWS_DEFAULT_REGION is set'
    )


def known_region_prefix(region: str) -> Optional[str]:
    """Return the inference-profile prefix for a listed region, else None.

    ``us`` is returned only for a listed US commercial region, so ``us-gov-*``,
    ``us-iso*`` and ``cn-*`` regions, and any region this table does not list,
    return ``None``. No caller may turn ``None`` into ``'us'``.
    """
    if region in _US_COMMERCIAL_REGIONS:
        return 'us'
    if region.startswith('eu-'):
        return 'eu'
    if region == 'ap-southeast-2':
        return 'au'
    if region.startswith('ap-'):
        return 'apac'
    if region.startswith('me-'):
        return 'me'
    if region.startswith('ca-'):
        return 'ca'
    if region.startswith('sa-'):
        return 'sa'
    if region.startswith('af-'):
        return 'af'
    return None


def count_unlisted_region(region: str, component: str) -> None:
    """Warn and count one use of an unlisted region. Never raises.

    Writes a warning log line and one CloudWatch EMF metric line
    (``Citadel/Arbiter`` / ``UnlistedRegionWarning``, dimension ``Component``)
    to stdout, so no IAM permission is needed. Metrics must never break model
    resolution, so any failure is logged and swallowed.
    """
    try:
        logger.warning(
            "region '%s' has no known inference-profile prefix (%s); "
            "using a global profile, never 'us'",
            region,
            component,
        )
        print(json.dumps({
            'Component': component,
            UNLISTED_REGION_METRIC: 1,
            '_aws': {
                'Timestamp': int(time.time() * 1000),
                'CloudWatchMetrics': [{
                    'Namespace': 'Citadel/Arbiter',
                    'Dimensions': [['Component']],
                    'Metrics': [{'Name': UNLISTED_REGION_METRIC, 'Unit': 'Count'}],
                }],
            },
        }))
    except Exception as exc:  # noqa: BLE001 — a metric must never break dispatch
        logger.warning('unlisted-region metric emit failed: %s', exc)


def bootstrap_model_id(region: str, base_model_id: str) -> str:
    """Build the bootstrap fallback model id for a deployment region.

    A listed region gets ``<prefix>.<base_model_id>``. An unlisted region gets
    ``global.<base_model_id>`` and a counted warning; it never gets ``us.``.
    The bootstrap id is the "never fails" layer, so it cannot be refused, and
    its callers do not read the data-locality mode.
    """
    prefix = known_region_prefix(region)
    if prefix is None:
        count_unlisted_region(region, 'bootstrap_fallback')
        prefix = GLOBAL_PREFIX
    return f'{prefix}.{base_model_id}'
