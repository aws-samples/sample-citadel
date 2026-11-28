"""Deployment region and cross-region Bedrock inference-profile prefixes.

Pure, dependency-free helper shared across arbiter Lambda functions via the
bundled layer. No AWS clients. ``deployment_region`` is the only function that
reads the environment.

One region is pinned per deployment: every Bedrock and boto3 client is built
from ``deployment_region()``, never from a literal or a literal default.
"""
from __future__ import annotations

import os
from typing import Optional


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
    """Return the inference-profile prefix for a recognised region, else None."""
    if region.startswith('us-'):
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


def cross_region_prefix(region: str) -> str:
    """Return the cross-region inference-profile prefix for an AWS region.

    Unrecognised regions map to ``'us'`` (the historical fallback). Strict
    data-locality resolution must use ``known_region_prefix`` instead and
    reject ``None``.
    """
    return known_region_prefix(region) or 'us'
