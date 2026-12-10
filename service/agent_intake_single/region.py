"""Deployment region and cross-region Bedrock inference-profile prefixes.

Dependency-free helper shared across arbiter Lambda functions via the bundled
layer. No AWS clients. ``deployment_region`` is the only function that reads
the environment, and ``count_unlisted_region`` and
``refuse_strict_unlisted_region`` are the only ones that write (a log line and
one stdout metric line each).

One region is pinned per deployment: every Bedrock and boto3 client is built
from ``deployment_region()``, never from a literal or a literal default.
"""
from __future__ import annotations

import json
import logging
import os
import time
from typing import NoReturn, Optional

logger = logging.getLogger(__name__)

# Inference-profile prefix for a deployment whose region is not listed below.
# A global profile is the only profile an unlisted region may use outside
# strict data locality; the region is never mapped to a geography it is not in.
GLOBAL_PREFIX = 'global'

# Name of the CloudWatch EMF metric emitted once per resolution that meets an
# unlisted region (namespace ``Citadel/Arbiter``, dimension ``Component``).
UNLISTED_REGION_METRIC = 'UnlistedRegionWarning'

# Name of the CloudWatch EMF metric emitted once per dispatch refused because
# strict data locality cannot be honoured in an unlisted region (same
# namespace and dimension as ``UNLISTED_REGION_METRIC``).
STRICT_REFUSAL_METRIC = 'StrictLocalityRefusal'

# The US commercial regions. ``us-gov-*`` and the ``us-iso*`` partitions are
# other partitions with their own profiles; they are not ``us``.
_US_COMMERCIAL_REGIONS = frozenset(
    ('us-east-1', 'us-east-2', 'us-west-1', 'us-west-2')
)


class RegionUnresolvedError(RuntimeError):
    """Neither AWS_REGION nor AWS_DEFAULT_REGION is set."""


class StrictLocalityUnavailableError(RuntimeError):
    """Strict data locality cannot be honoured: the region has no regional profile.

    Raised when the resolver has rejected every candidate under ``strict`` in a
    region the prefix table does not list (``us-gov-*``, ``cn-*``, ...). The
    only id left would be the global bootstrap id, which can route a prompt out
    of the region, so the dispatch is refused instead.
    """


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


def _emit_metric(metric: str, component: str) -> None:
    """Print one CloudWatch EMF line (``Citadel/Arbiter``, dimension ``Component``)."""
    print(json.dumps({
        'Component': component,
        metric: 1,
        '_aws': {
            'Timestamp': int(time.time() * 1000),
            'CloudWatchMetrics': [{
                'Namespace': 'Citadel/Arbiter',
                'Dimensions': [['Component']],
                'Metrics': [{'Name': metric, 'Unit': 'Count'}],
            }],
        },
    }))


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
        _emit_metric(UNLISTED_REGION_METRIC, component)
    except Exception as exc:  # noqa: BLE001 — a metric must never break dispatch
        logger.warning('unlisted-region metric emit failed: %s', exc)


def refuse_strict_unlisted_region(region: str, component: str) -> NoReturn:
    """Count one refused dispatch and raise ``StrictLocalityUnavailableError``.

    Called when strict data locality is set and the region has no regional
    prefix, so the only remaining model id would be a global one. The metric
    (``StrictLocalityRefusal``) is written first and its failure is swallowed;
    the error is always raised.
    """
    message = (
        f"strict data locality cannot be honoured in region '{region}': it has "
        "no regional inference-profile prefix and no configured model resolved, "
        "so the dispatch is refused instead of using a global or cross-region "
        "profile"
    )
    try:
        logger.error('%s (%s)', message, component)
        _emit_metric(STRICT_REFUSAL_METRIC, component)
    except Exception as exc:  # noqa: BLE001 — a metric must never mask the refusal
        logger.warning('strict-locality refusal metric emit failed: %s', exc)
    raise StrictLocalityUnavailableError(message)


def bootstrap_model_id(region: str, base_model_id: str) -> str:
    """Build the bootstrap fallback model id for a deployment region.

    A listed region gets ``<prefix>.<base_model_id>``. An unlisted region gets
    ``global.<base_model_id>`` and a counted warning; it never gets ``us.``.
    The callers build this id at import, before the data-locality mode is
    read, so the builder cannot refuse. Under ``strict`` the refusal happens
    where the id is used: ``resolve_model`` raises
    ``StrictLocalityUnavailableError`` instead of returning it.
    """
    prefix = known_region_prefix(region)
    if prefix is None:
        count_unlisted_region(region, 'bootstrap_fallback')
        prefix = GLOBAL_PREFIX
    return f'{prefix}.{base_model_id}'
