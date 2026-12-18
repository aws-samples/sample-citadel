"""CIT-869 — every tool approval is its own grant (moto).

An approval used to be one row per (org, workflowDefinition, node, tool) tuple
and its single-use marker was keyed by the same tuple, so once a grant had
expired or been consumed no later approval could ever be accepted again.
Now each approval writes a grant row with its own id
(``tool-approval:<tuple digest>:<instance>``), the marker is keyed by that
grant, and the reader takes the newest unexpired, unconsumed grant of the tuple
(``claim_grant``). Rows written before the change (id ``tool-approval:<digest>``,
marker ``tool-approval-consumption:<digest>``) stay honoured until they expire.

Real boto3 against moto; the table has the key schema and the ``workflow-index``
GSI of ``GovernanceLedgerTable`` in backend/lib/arbiter-stack.ts.
"""
from __future__ import annotations

import decimal
import os
import sys
import time

import boto3
import pytest

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip("moto not installed", allow_module_level=True)

_PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
if _PROJECT_ROOT not in sys.path:
    sys.path.insert(0, _PROJECT_ROOT)

REGION = "us-east-1"
GOV_TABLE = "citadel-governance-ledger-moto-869"

_ORG = "orgA"
_WFDEF = "wf-def-1"
_NODE = "node-1"
_TOOL = "gated_tool"

# Pinned for the tuple above. backend/src/lambda/__tests__/tool-approval-grant-instances.test.ts
# pins the same two strings, so a writer and a reader that drift apart fail one of the two suites.
_DIGEST = "d88ffc60fff2b9e08827c0bd60b1a653c62a0d12b5aecd5dc97fbfedfc44da96"
_LEGACY_ID = f"tool-approval:{_DIGEST}"
_PARTITION = f"TOOL_APPROVAL#{_DIGEST}"

_INSTANCE_1 = "11111111-1111-4111-8111-111111111111"
_INSTANCE_2 = "22222222-2222-4222-8222-222222222222"
_INSTANCE_3 = "33333333-3333-4333-8333-333333333333"


@pytest.fixture
def gov(monkeypatch):
    with mock_aws():
        monkeypatch.setattr(
            boto3, "resource", lambda *a, **k: boto3.Session(region_name=REGION).resource(*a, **k)
        )
        monkeypatch.setattr(
            boto3, "client", lambda *a, **k: boto3.Session(region_name=REGION).client(*a, **k)
        )
        resource = boto3.Session(region_name=REGION).resource("dynamodb")
        resource.create_table(
            TableName=GOV_TABLE,
            KeySchema=[{"AttributeName": "findingId", "KeyType": "HASH"}],
            AttributeDefinitions=[
                {"AttributeName": "findingId", "AttributeType": "S"},
                {"AttributeName": "workflowId", "AttributeType": "S"},
                {"AttributeName": "timestamp", "AttributeType": "N"},
            ],
            GlobalSecondaryIndexes=[
                {
                    "IndexName": "workflow-index",
                    "KeySchema": [
                        {"AttributeName": "workflowId", "KeyType": "HASH"},
                        {"AttributeName": "timestamp", "KeyType": "RANGE"},
                    ],
                    "Projection": {"ProjectionType": "ALL"},
                }
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        monkeypatch.setenv("GOVERNANCE_LEDGER_TABLE", GOV_TABLE)

        from arbiter.governance import tool_approval

        tool_approval.__reset_approval_client_for_test()
        monkeypatch.setattr(tool_approval, "_get_dynamodb_resource", lambda: resource)
        try:
            yield {"resource": resource, "ta": tool_approval}
        finally:
            tool_approval.__reset_approval_client_for_test()


def _put_instance_grant(resource, *, instance, granted_at, expires_at, **over):
    """A grant row shaped as backend/src/lambda/utils/tool-approval-grant-writer.ts writes it."""
    item = {
        "findingId": f"{_LEGACY_ID}:{instance}",
        "workflowId": _PARTITION,
        "workflow_id": _PARTITION,
        "timestamp": decimal.Decimal(granted_at),
        "category": "tool-approval",
        "orgId": _ORG,
        "workflowDefinitionId": _WFDEF,
        "nodeId": _NODE,
        "toolName": _TOOL,
        "decided_by": "alice",
        "expiresAt": decimal.Decimal(expires_at),
        "ttl": int(time.time()) + 365 * 86400,
    }
    item.update(over)
    resource.Table(GOV_TABLE).put_item(Item=item)
    return item["findingId"]


def _put_legacy_grant(resource, *, granted_at, expires_at):
    """A grant row written before CIT-869: id is the tuple digest, no instance part."""
    resource.Table(GOV_TABLE).put_item(Item={
        "findingId": _LEGACY_ID,
        "workflowId": f"TOOL_APPROVAL#{_WFDEF}#{_NODE}",
        "timestamp": decimal.Decimal(granted_at),
        "category": "tool-approval",
        "orgId": _ORG, "workflowDefinitionId": _WFDEF, "nodeId": _NODE, "toolName": _TOOL,
        "decided_by": "alice",
        "expiresAt": decimal.Decimal(expires_at),
        "ttl": int(time.time()) + 365 * 86400,
    })
    return _LEGACY_ID


def _claim(ta, execution_id, *, now=None):
    return ta.claim_grant(_ORG, _WFDEF, _NODE, _TOOL, execution_id, now=now)


# ---------------------------------------------------------------------------
# Id derivation
# ---------------------------------------------------------------------------
class TestIds:
    def test_partition_and_marker_ids_for_the_pinned_tuple(self, gov):
        ta = gov["ta"]
        assert ta.grant_finding_id(_ORG, _WFDEF, _NODE, _TOOL) == _LEGACY_ID
        assert ta.grant_partition_id(_ORG, _WFDEF, _NODE, _TOOL) == _PARTITION
        assert (
            ta.consumption_finding_id_for_grant(f"{_LEGACY_ID}:{_INSTANCE_1}")
            == f"tool-approval-consumption:{_DIGEST}:{_INSTANCE_1}"
        )
        # a row written before the change keeps the tuple-keyed marker
        assert (
            ta.consumption_finding_id_for_grant(_LEGACY_ID)
            == ta.consumption_finding_id(_ORG, _WFDEF, _NODE, _TOOL)
        )

    def test_a_marker_id_is_refused_for_something_that_is_not_a_grant_id(self, gov):
        ta = gov["ta"]
        with pytest.raises(ValueError):
            ta.consumption_finding_id_for_grant("tool-approval-consumption:abc")
        with pytest.raises(ValueError):
            ta.consumption_finding_id_for_grant("other:abc")


# ---------------------------------------------------------------------------
# The cases of the finding
# ---------------------------------------------------------------------------
class TestSecondApprovalAfterExpiry:
    def test_a_second_approval_after_expiry_is_stored_and_accepted(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        # the first grant was written 2 h ago with a 1 h validity: expired
        _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                            granted_at=t0 - 7200, expires_at=t0 - 3600)
        assert _claim(ta, "exec-A").grant_finding_id is None  # nothing valid yet

        fresh = _put_instance_grant(gov["resource"], instance=_INSTANCE_2,
                                    granted_at=t0, expires_at=t0 + 3600)

        outcome = _claim(ta, "exec-B")
        assert outcome.grant_finding_id == fresh

    def test_an_expired_grant_is_never_accepted(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                            granted_at=t0 - 7200, expires_at=t0 - 1)
        outcome = _claim(ta, "exec-A")
        assert outcome.grant_finding_id is None
        assert outcome.valid_seen == 0
        # and no marker was written for it
        assert gov["resource"].Table(GOV_TABLE).scan()["Count"] == 1

    def test_expiry_is_judged_at_the_time_of_the_call(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        gid = _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                                  granted_at=t0, expires_at=t0 + 600)
        assert _claim(ta, "exec-A", now=t0 + 599).grant_finding_id == gid
        # a second grant of the same tuple, but after its expiry
        gid2 = _put_instance_grant(gov["resource"], instance=_INSTANCE_2,
                                   granted_at=t0, expires_at=t0 + 600)
        assert gid2 != gid
        assert _claim(ta, "exec-B", now=t0 + 600).grant_finding_id is None
        assert _claim(ta, "exec-B", now=t0 + 601).grant_finding_id is None


class TestSecondApprovalAfterConsumption:
    def test_a_second_approval_after_consumption_is_stored_and_accepted_once(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        first = _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                                    granted_at=t0 - 60, expires_at=t0 + 3600)
        assert _claim(ta, "exec-A").grant_finding_id == first
        # the first grant is spent: the next execution is refused ...
        refused = _claim(ta, "exec-B")
        assert refused.grant_finding_id is None
        assert refused.valid_seen == 1  # a valid grant was there, and it was already consumed

        # ... until somebody approves again
        second = _put_instance_grant(gov["resource"], instance=_INSTANCE_2,
                                     granted_at=t0, expires_at=t0 + 3600)
        assert _claim(ta, "exec-C").grant_finding_id == second
        # and that one is spent too: accepted once
        assert _claim(ta, "exec-D").grant_finding_id is None

    def test_a_consumed_grant_is_never_accepted_again(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        gid = _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                                  granted_at=t0, expires_at=t0 + 3600)
        assert _claim(ta, "exec-A").grant_finding_id == gid
        for execution in ("exec-A", "exec-B", "exec-C"):
            assert _claim(ta, execution).grant_finding_id is None
        marker = ta.read_consumption(_ORG, _WFDEF, _NODE, _TOOL, grant_finding_id=gid)
        assert marker["consumedByExecutionId"] == "exec-A"
        assert marker["grantFindingId"] == gid


class TestGrantsOfOneTupleAreConsumedIndependently:
    def test_two_live_grants_are_two_uses(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        older = _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                                    granted_at=t0 - 30, expires_at=t0 + 3600)
        newer = _put_instance_grant(gov["resource"], instance=_INSTANCE_2,
                                    granted_at=t0, expires_at=t0 + 3600)

        # the newest unexpired, unconsumed grant is taken first
        assert _claim(ta, "exec-A").grant_finding_id == newer
        assert _claim(ta, "exec-B").grant_finding_id == older
        assert _claim(ta, "exec-C").grant_finding_id is None

        a = ta.read_consumption(_ORG, _WFDEF, _NODE, _TOOL, grant_finding_id=newer)
        b = ta.read_consumption(_ORG, _WFDEF, _NODE, _TOOL, grant_finding_id=older)
        assert (a["consumedByExecutionId"], b["consumedByExecutionId"]) == ("exec-A", "exec-B")

    def test_consuming_one_grant_leaves_the_other_usable(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        older = _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                                    granted_at=t0 - 30, expires_at=t0 + 3600)
        newer = _put_instance_grant(gov["resource"], instance=_INSTANCE_2,
                                    granted_at=t0, expires_at=t0 + 3600)
        assert ta.consume(_ORG, _WFDEF, _NODE, _TOOL, "exec-A", grant_finding_id=newer) is True
        assert ta.consume(_ORG, _WFDEF, _NODE, _TOOL, "exec-B", grant_finding_id=newer) is False
        assert ta.consume(_ORG, _WFDEF, _NODE, _TOOL, "exec-B", grant_finding_id=older) is True

    def test_an_expired_newer_grant_does_not_hide_an_older_live_one(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        live = _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                                   granted_at=t0 - 100, expires_at=t0 + 3000)
        _put_instance_grant(gov["resource"], instance=_INSTANCE_2,
                            granted_at=t0 - 50, expires_at=t0 - 1)
        assert _claim(ta, "exec-A").grant_finding_id == live

    def test_grants_of_another_tuple_are_not_used(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                            granted_at=t0, expires_at=t0 + 3600, toolName="another_tool")
        assert _claim(ta, "exec-A").grant_finding_id is None
        assert ta.claim_grant("orgB", _WFDEF, _NODE, _TOOL, "exec-A").grant_finding_id is None


class TestRowsWrittenBeforeTheChange:
    def test_an_old_format_row_is_still_honoured_once(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        legacy = _put_legacy_grant(gov["resource"], granted_at=t0, expires_at=t0 + 3600)
        assert _claim(ta, "exec-A").grant_finding_id == legacy
        assert _claim(ta, "exec-B").grant_finding_id is None
        # its marker is the one the code wrote before the change
        marker = ta.read_consumption(_ORG, _WFDEF, _NODE, _TOOL)
        assert marker["consumedByExecutionId"] == "exec-A"
        assert marker["findingId"] == ta.consumption_finding_id(_ORG, _WFDEF, _NODE, _TOOL)

    def test_an_old_format_row_that_was_consumed_before_the_change_stays_consumed(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        _put_legacy_grant(gov["resource"], granted_at=t0, expires_at=t0 + 3600)
        # the marker the old code wrote
        assert ta.consume(_ORG, _WFDEF, _NODE, _TOOL, "exec-OLD") is True
        assert _claim(ta, "exec-NEW").grant_finding_id is None

    def test_an_expired_old_format_row_is_refused_and_a_new_grant_beside_it_works(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        _put_legacy_grant(gov["resource"], granted_at=t0 - 7200, expires_at=t0 - 3600)
        assert _claim(ta, "exec-A").grant_finding_id is None
        fresh = _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                                    granted_at=t0, expires_at=t0 + 3600)
        assert _claim(ta, "exec-B").grant_finding_id == fresh

    def test_a_live_old_format_row_and_a_new_grant_are_two_uses(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        legacy = _put_legacy_grant(gov["resource"], granted_at=t0 - 30, expires_at=t0 + 3600)
        fresh = _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                                    granted_at=t0, expires_at=t0 + 3600)
        assert _claim(ta, "exec-A").grant_finding_id == fresh
        assert _claim(ta, "exec-B").grant_finding_id == legacy
        assert _claim(ta, "exec-C").grant_finding_id is None


# ---------------------------------------------------------------------------
# Defence in depth: what the reader refuses
# ---------------------------------------------------------------------------
class TestMalformedRows:
    def test_a_row_whose_id_is_not_of_this_tuple_is_not_honoured(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        # in this tuple's partition, but with the id of another tuple
        _put_instance_grant(
            gov["resource"], instance=_INSTANCE_1, granted_at=t0, expires_at=t0 + 3600,
            findingId=f"tool-approval:{'0' * 64}:{_INSTANCE_1}",
        )
        assert _claim(ta, "exec-A").grant_finding_id is None

    def test_a_row_with_an_empty_instance_part_is_not_honoured(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        _put_instance_grant(
            gov["resource"], instance=_INSTANCE_1, granted_at=t0, expires_at=t0 + 3600,
            findingId=f"{_LEGACY_ID}:",
        )
        assert _claim(ta, "exec-A").grant_finding_id is None

    def test_a_row_with_the_wrong_category_or_a_bad_expiry_is_not_honoured(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        _put_instance_grant(gov["resource"], instance=_INSTANCE_1, granted_at=t0,
                            expires_at=t0 + 3600, category="something-else")
        _put_instance_grant(gov["resource"], instance=_INSTANCE_2, granted_at=t0,
                            expires_at=t0 + 3600, expiresAt="soon")
        assert _claim(ta, "exec-A").grant_finding_id is None

    def test_a_grant_older_than_the_longest_validity_is_not_read(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        # written 3 days ago: the writer caps validity at 24 h, so a row like this is not a grant it wrote
        _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                            granted_at=t0 - 3 * 86400, expires_at=t0 + 3600)
        assert _claim(ta, "exec-A").grant_finding_id is None


class TestReadGrants:
    def test_newest_first_with_the_old_format_row_included(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        a = _put_legacy_grant(gov["resource"], granted_at=t0 - 300, expires_at=t0 + 3600)
        b = _put_instance_grant(gov["resource"], instance=_INSTANCE_1,
                                granted_at=t0 - 200, expires_at=t0 + 3600)
        c = _put_instance_grant(gov["resource"], instance=_INSTANCE_2,
                                granted_at=t0 - 100, expires_at=t0 + 3600)
        ids = [g["findingId"] for g in ta.read_grants(_ORG, _WFDEF, _NODE, _TOOL)]
        assert ids == [c, b, a]

    def test_more_grants_than_one_page_are_all_seen(self, gov):
        ta = gov["ta"]
        t0 = int(time.time())
        ids = []
        for i in range(30):
            ids.append(_put_instance_grant(
                gov["resource"], instance=f"00000000-0000-4000-8000-{i:012d}",
                granted_at=t0 - 1000 + i, expires_at=t0 + 3600))
        got = [g["findingId"] for g in ta.read_grants(_ORG, _WFDEF, _NODE, _TOOL)]
        assert got == list(reversed(ids))

    def test_a_query_failure_is_an_infrastructure_refusal_not_an_absent_grant(self, gov, monkeypatch):
        ta = gov["ta"]
        from botocore.exceptions import ClientError

        class _Boom:
            def get_item(self, **kw):
                return {}

            def query(self, **kw):
                raise ClientError({"Error": {"Code": "AccessDeniedException", "Message": "no"}}, "Query")

        monkeypatch.setattr(ta, "_table", lambda: _Boom())
        with pytest.raises(ta.ApprovalReadError):
            ta.read_grants(_ORG, _WFDEF, _NODE, _TOOL)
        with pytest.raises(ta.ApprovalReadError):
            _claim(ta, "exec-A")


class TestMarkerWrite:
    def test_the_marker_is_keyed_by_the_grant_and_records_it(self, gov):
        ta = gov["ta"]
        gid = f"{_LEGACY_ID}:{_INSTANCE_3}"
        assert ta.consume(_ORG, _WFDEF, _NODE, _TOOL, "exec-A", grant_finding_id=gid) is True
        row = gov["resource"].Table(GOV_TABLE).get_item(
            Key={"findingId": f"tool-approval-consumption:{_DIGEST}:{_INSTANCE_3}"})["Item"]
        assert row["grantFindingId"] == gid
        assert row["consumedByExecutionId"] == "exec-A"
        assert row["category"] == ta.APPROVAL_CONSUMPTION_CATEGORY

    def test_a_grant_id_of_another_tuple_cannot_be_consumed_for_this_one(self, gov):
        ta = gov["ta"]
        with pytest.raises(ValueError):
            ta.consume(_ORG, _WFDEF, _NODE, _TOOL, "exec-A",
                       grant_finding_id=f"tool-approval:{'0' * 64}:{_INSTANCE_1}")
