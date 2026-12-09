"""Seed releases for the seeded system agents (CIT-744).

The seeded system agents (``fabricator``, ``demo-echo-agent``,
``demo-router-agent`` and the non-prod smoke fixture) belong to no tenant: their
canonical rows carry the all-organisations sentinel as ``orgId``, so no
organisation can cut a release for them (``cutAgentRelease`` refuses a caller
whose organisation differs from the descriptor's). Under a strict release gate,
which a new production environment starts with, the Supervisor's dispatch to the
fabricator and the Echo Demo workflow would be refused.

For each agent it seeds, the seeder therefore writes, at seed time:

  * one release under the sentinel scope, keyed by a content hash of what the
    seeder deploys for the agent (``build_deployed_content``), carrying
    ``evidenceType: "seed"`` and no execution specification and no eval run: the
    deploy is the review. The write is create-only
    (``attribute_not_exists(releaseId)``), so a run with the same content writes
    nothing and a run with changed content writes a new release next to the old
    one; and
  * the pointer of the current environment under the sentinel scope, moved with
    the same optimistic version lock as ``environment-release-pointer-store.ts``.
    The pointer is written for the registry record id (the key the Supervisor
    reads) and for the friendly agent name (the key the Echo Demo workflow nodes
    carry, read by the Step Runner).

Dispatch falls back to this scope only for an agent whose canonical row carries
the sentinel (``arbiter/governance/release_resolution.py``, "Seed scope"). Nobody
but this module writes the scope: the TypeScript resolvers and stores refuse it.

Key shapes mirror ``release-store.ts`` (releases: ``releaseId``) and
``environment-release-pointer-store.ts`` (pointers: ``orgId`` and
``agentTargetId_environment`` = ``<agentTargetId>#<environment>``). The release
hash mirrors ``backend/src/lambda/utils/release-hash.ts``: sha256 over the
canonical JSON of the constituents, object keys sorted and arrays treated as sets
(sorted by the canonical string of each element); a shared case table
(``release-hash-parity-cases.json``) is checked by both languages.

This module stays free of any dependency outside the standard library and boto3
so that it ships with the seed Lambda asset on its own.
"""
from __future__ import annotations

import hashlib
import json
import os
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

from botocore.exceptions import ClientError

# The all-organisations sentinel. Same value as ``ALL_ORGS`` in ``index.py``,
# ``arbiter/common/tenant_guard.py`` and ``backend/src/utils/org-constants.ts``.
SEED_ORG_ID = 'All Organizations'

SEED_EVIDENCE_TYPE = 'seed'
SEED_CREATED_BY = 'seedConfig'
SEED_PROMOTED_BY = 'system:seed-config'
SEED_SEMVER = '0.0.0-seed'


def _canonicalize(value: Any) -> Any:
    """Mirror of ``canonicalize`` in release-hash.ts: object keys sorted, arrays
    treated as sets and sorted by the JSON string of each canonical element."""
    if isinstance(value, list):
        items = [_canonicalize(item) for item in value]
        encoded = sorted(_dumps(item) for item in items)
        return [json.loads(text) for text in encoded]
    if isinstance(value, dict):
        return {key: _canonicalize(value[key]) for key in sorted(value)}
    return value


def _json_default(value: Any) -> Any:
    # boto3 reads a DynamoDB number back as a Decimal.
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    raise TypeError(f'not JSON serializable: {type(value).__name__}')


def _dumps(value: Any) -> str:
    # Same bytes as JavaScript's JSON.stringify for the values a release holds:
    # no whitespace, non-ASCII characters left as they are.
    return json.dumps(
        value, separators=(',', ':'), ensure_ascii=False, default=_json_default,
    )


def compute_release_id(constituents: dict) -> str:
    """sha256 hex of the canonical JSON of *constituents* (release-hash.ts)."""
    canonical = _dumps(_canonicalize(constituents))
    return hashlib.sha256(canonical.encode('utf-8')).hexdigest()


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def build_deployed_content(
    *,
    agent_name: str,
    description: str,
    categories: list,
    state: str,
    config: dict,
    module_filename: str = '',
    module_body: bytes | None = None,
) -> dict:
    """What the seeder deploys for one agent: its row content and, when it has
    one, a digest of the module it uploads. The release is keyed by a hash of
    this, so any change to it is a new release."""
    module = None
    if module_filename and module_body is not None:
        module = {
            'filename': module_filename,
            'sha256': hashlib.sha256(module_body).hexdigest(),
        }
    return {
        'name': agent_name,
        'description': description,
        'categories': list(categories),
        'state': state,
        'config': config,
        'module': module,
    }


def _constituents(source_id: str, deployed: dict) -> dict:
    content = _dumps(_canonicalize(deployed))
    return {
        'agentConfig': {
            'sourceId': source_id,
            'content': content,
            'digest': _sha256(content),
        },
        'promptVersions': {},
        # A seed release has no execution specification and no eval run.
        'execSpecId': '',
        'execSpecVersion': 0,
        'modelConfigSnapshots': [],
        'toolConfigs': [],
        'policySnapshot': {
            'enforcementMode': SEED_EVIDENCE_TYPE,
            'ruleSetVersion': SEED_EVIDENCE_TYPE,
            'authorityUnitGrantIds': [],
        },
        'evalEvidence': {
            'evalRunId': '',
            'evalSuiteId': '',
            'evalSuiteVersion': 0,
        },
        'evidenceType': SEED_EVIDENCE_TYPE,
    }


def _error_code(exc: ClientError) -> str:
    return exc.response.get('Error', {}).get('Code', 'Unknown')


def _is_conditional_failure(exc: ClientError) -> bool:
    return _error_code(exc) == 'ConditionalCheckFailedException'


def _write_release(releases_table, release: dict) -> bool:
    """Create-only put. True when the row was written, False when a release with
    this content hash already exists (the idempotent no-op)."""
    try:
        releases_table.put_item(
            Item=release,
            ConditionExpression='attribute_not_exists(releaseId)',
        )
        return True
    except ClientError as exc:
        if _is_conditional_failure(exc):
            return False
        raise


def _move_pointer(
    pointers_table, *, target: str, environment: str, release_id: str,
) -> bool:
    """Create or move the sentinel-scope pointer of (target, environment) to
    *release_id*. True when written, False when it already points there.

    One conditional put, the way ``setEnvironmentReleasePointer`` does it: a
    first write needs the row to be absent, a move needs the version that was
    read. A lost race (another seed run moved it first) is a no-op: the other
    run wrote a pointer to a release of its own content.
    """
    key = {
        'orgId': SEED_ORG_ID,
        'agentTargetId_environment': f'{target}#{environment}',
    }
    current = pointers_table.get_item(Key=key, ConsistentRead=True).get('Item')
    if current and current.get('releaseId') == release_id:
        return False

    version = int(current['version']) if current and 'version' in current else 0
    item = {
        **key,
        'agentTargetId': target,
        'environment': environment,
        'releaseId': release_id,
        'previousReleaseId': current.get('releaseId') if current else None,
        'promotedAt': datetime.now(timezone.utc).isoformat(timespec='milliseconds')
        .replace('+00:00', 'Z'),
        'promotedBy': SEED_PROMOTED_BY,
        'version': version + 1,
        'transitionType': 'PROMOTE',
    }
    try:
        if current:
            pointers_table.put_item(
                Item=item,
                ConditionExpression='#version = :expectedVersion',
                ExpressionAttributeNames={'#version': 'version'},
                ExpressionAttributeValues={':expectedVersion': version},
            )
        else:
            pointers_table.put_item(
                Item=item,
                ConditionExpression='attribute_not_exists(orgId)',
            )
    except ClientError as exc:
        if _is_conditional_failure(exc):
            return False
        raise
    return True


def seed_release_and_pointer(
    *,
    releases_table,
    pointers_table,
    environment: str,
    agent_name: str,
    record_id: str | None,
    deployed: dict,
    run_id: str = '',
) -> dict:
    """Write the seed release and the environment pointer(s) of one seeded agent.

    Returns ``{'releaseId', 'releaseWritten', 'pointersWritten'}``; ``{'skipped':
    True}`` when *environment* is empty (release-aware dispatch is not enabled in
    this deployment); or ``{'error': <code>}`` when a write failed. Never raises
    a ClientError: a failed seed release must not roll the stack back, and the
    agent then simply stays refused under a strict gate, which the error
    reports.
    """
    if not environment:
        return {'skipped': True}

    source_id = record_id or agent_name
    constituents = _constituents(source_id, deployed)
    release_id = compute_release_id(constituents)
    release = {
        **constituents,
        'releaseId': release_id,
        'orgId': SEED_ORG_ID,
        'agentTargetId': source_id,
        'semver': SEED_SEMVER,
        'createdAt': datetime.now(timezone.utc).isoformat(timespec='milliseconds')
        .replace('+00:00', 'Z'),
        'createdBy': SEED_CREATED_BY,
        'gitSha': SEED_EVIDENCE_TYPE,
        'region': os.environ.get('AWS_REGION', ''),
        'runId': run_id,
    }

    result: dict = {
        'releaseId': release_id,
        'releaseWritten': False,
        'pointersWritten': [],
    }
    try:
        result['releaseWritten'] = _write_release(releases_table, release)
        # The registry record id is the key the Supervisor reads; the friendly
        # name is the key the Echo Demo workflow nodes carry.
        for target in dict.fromkeys([source_id, agent_name]):
            if _move_pointer(
                pointers_table,
                target=target,
                environment=environment,
                release_id=release_id,
            ):
                result['pointersWritten'].append(target)
    except ClientError as exc:
        code = _error_code(exc)
        print(
            f'WARNING: seed release for {agent_name} failed (errorCode={code}) '
            '- the agent is refused under a strict release gate until it is '
            're-seeded'
        )
        result['error'] = code
    return result
