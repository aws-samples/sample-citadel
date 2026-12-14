"""CIT-808 — a call a human approved and that already ran does not run again
when a replayed model run issues it at another position (moto, real ledger).

``approve_execution`` re-arms every consumed grant of the node so the replay
passes the gate, and the ledger was meant to keep an already-run call from
running twice. The ledger keys a call by ``nodeId#callIndex#tool#argsHash``,
and ``callIndex`` counts the calls of one attempt. A replay that issues one
other call first lands the approved call at a new index, misses its row and
runs the side effect again.

A call that holds a node-scope grant is therefore also recorded under
``nodeId#tool#argsHash#<occurrence>``. These tests drive the real hook and the
real wrapper against moto the way the runtime does. No AWS call is made.
"""

from __future__ import annotations

import asyncio
import os
import sys
import types
from types import SimpleNamespace

import boto3
import pytest

try:
    from moto import mock_aws
except ImportError:  # pragma: no cover
    pytest.skip("moto not installed", allow_module_level=True)

_HERE_WW = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if _HERE_WW not in sys.path:
    sys.path.insert(0, _HERE_WW)

import tool_idempotency as ti  # noqa: E402
import tool_idempotency_hook  # noqa: E402
from governance_tool_hook import tool_call_key  # noqa: E402
from tool_idempotency import build_key  # noqa: E402
from tool_idempotency_hook import IdempotencyToolHook  # noqa: E402

ledger = tool_idempotency_hook.ledger

REGION = "us-east-1"
LEDGER_TABLE = "citadel-tool-execution-ledger-identity-moto"
ORG, EXEC, NODE = "orgA", "exec1", "node1"

X_ARGS = {"to": "alice@example.test", "amount": 10}
Y_ARGS = {"to": "bob@example.test", "amount": 20}
Z_ARGS = {"query": "balance"}


@pytest.fixture
def moto_ledger(monkeypatch):
    with mock_aws():
        resource = boto3.Session(region_name=REGION).resource("dynamodb")
        resource.create_table(
            TableName=LEDGER_TABLE,
            KeySchema=[
                {"AttributeName": "pk", "KeyType": "HASH"},
                {"AttributeName": "sk", "KeyType": "RANGE"},
            ],
            AttributeDefinitions=[
                {"AttributeName": "pk", "AttributeType": "S"},
                {"AttributeName": "sk", "AttributeType": "S"},
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        monkeypatch.setenv("TOOL_EXECUTION_LEDGER_TABLE", LEDGER_TABLE)
        monkeypatch.setenv("TOOL_LEDGER_POLL_TIMEOUT_SECONDS", "0.05")
        monkeypatch.setenv("TOOL_LEDGER_POLL_INTERVAL_SECONDS", "0.01")
        getattr(ledger, "__reset_ledger_client_for_test")()
        monkeypatch.setattr(ledger, "_get_dynamodb_resource", lambda: resource)

        mod = types.ModuleType("strands.types._events")

        class ToolResultEvent:
            def __init__(self, tool_result):
                self.tool_result = tool_result

        mod.ToolResultEvent = ToolResultEvent
        strands_mod = sys.modules.get("strands") or types.ModuleType("strands")
        types_mod = sys.modules.get("strands.types") or types.ModuleType(
            "strands.types"
        )
        monkeypatch.setitem(sys.modules, "strands", strands_mod)
        monkeypatch.setitem(sys.modules, "strands.types", types_mod)
        monkeypatch.setitem(sys.modules, "strands.types._events", mod)
        tool_idempotency_hook.drain_tool_crashes()
        tool_idempotency_hook.drain_governance_refusals()
        try:
            yield resource.Table(LEDGER_TABLE)
        finally:
            getattr(ledger, "__reset_ledger_client_for_test")()
            tool_idempotency_hook.drain_tool_crashes()
            tool_idempotency_hook.drain_governance_refusals()


class _SideEffect:
    """A tool whose side effect is counted. One instance per tool name."""

    def __init__(self, name: str, result: dict | None = None, fail: bool = False):
        self.tool_name = name
        self.runs = 0
        self._result = result
        self._fail = fail

    async def stream(self, tool_use, invocation_state, **kwargs):
        from strands.types._events import ToolResultEvent

        self.runs += 1
        if self._fail:
            yield ToolResultEvent(
                {"toolUseId": "tu", "status": "error", "content": [{"text": "no"}]}
            )
            return
        yield ToolResultEvent(
            self._result or {"toolUseId": "tu", "status": "success", "run": self.runs}
        )


class _RunnerAttempt:
    """One node attempt wired the way production wires it.

    ``agent_runner._install_tool_call_hooks`` builds the idempotency hook from
    the environment the worker parent set for this dispatch
    (``CITADEL_APPROVED_TOOL_CALLS``), so no test-only argument is involved.
    """

    def __init__(self, monkeypatch, granted):
        import json

        strands = pytest.importorskip("strands")
        import agent_runner

        monkeypatch.delenv("CITADEL_AGENT_ID", raising=False)
        monkeypatch.delenv("CITADEL_DISPATCH_GENERATION", raising=False)
        monkeypatch.setenv("CITADEL_ORG_ID", ORG)
        monkeypatch.setenv("CITADEL_EXECUTION_ID", EXEC)
        monkeypatch.setenv("CITADEL_NODE_ID", NODE)
        monkeypatch.setenv(
            "CITADEL_APPROVED_TOOL_CALLS",
            json.dumps([tool_call_key(n, a) for n, a in granted]),
        )
        monkeypatch.setattr(agent_runner, "_build_tool_breaker", lambda *_a: None)
        built = []
        real = IdempotencyToolHook

        def _spy(**kwargs):
            built.append(real(**kwargs))
            return built[-1]

        original = strands.Agent
        monkeypatch.setattr(tool_idempotency_hook, "IdempotencyToolHook", _spy)
        try:
            agent_runner._install_tool_call_hooks()
        finally:
            strands.Agent = original
        self.hook = built[-1]

    def call(self, tool, args):
        return _call(self.hook, tool, args)


class _Attempt:
    """One node attempt: a fresh hook (call index restarts at 0), as in a replay."""

    def __init__(self, granted=(), **hook_kwargs):
        self.hook = IdempotencyToolHook(
            org_id=ORG,
            execution_id=EXEC,
            node_id=NODE,
            grant_call_keys={tool_call_key(n, a) for n, a in granted},
            **hook_kwargs,
        )

    def call(self, tool: _SideEffect, args: dict):
        return _call(self.hook, tool, args)


def _call(hook, tool, args):
    event = SimpleNamespace(
        tool_use={"name": tool.tool_name, "toolUseId": "tu", "input": dict(args)},
        selected_tool=tool,
    )
    hook._on_before_tool_call(event)
    return asyncio.run(_drive(event))


async def _drive(event):
    from strands.types._events import ToolResultEvent

    agen = event.selected_tool.stream(event.tool_use, {})
    result = None
    try:
        async for ev in agen:
            if isinstance(ev, ToolResultEvent):
                result = ev.tool_result
                break
    finally:
        await agen.aclose()
    return result


def _identity_row(table, tool_name, args, occurrence):
    pk, sk = ti.build_identity_key(ORG, EXEC, NODE, tool_name, args, occurrence)
    return table.get_item(Key={"pk": pk, "sk": sk}, ConsistentRead=True).get("Item")


class TestAttackThroughTheRunnerWiring:
    """The finding's attack, with the hook built by ``agent_runner`` from the
    approved call keys of the dispatch."""

    def test_the_replay_that_shifts_an_approved_call_does_not_run_it_twice(
        self, moto_ledger, monkeypatch
    ):
        send = _SideEffect("send_payment")
        granted = [("send_payment", X_ARGS)]

        # Round 1: X(A) is approved, consumed and runs at index 0; Y parks.
        first = _RunnerAttempt(monkeypatch, granted).call(send, X_ARGS)
        assert send.runs == 1

        # Round 2: Y(B) is approved, which re-arms X(A). The replay issues Z
        # first, so X(A) lands at index 1.
        replay = _RunnerAttempt(monkeypatch, granted)
        replay.call(_SideEffect("read_balance"), Z_ARGS)
        second = replay.call(send, X_ARGS)

        assert send.runs == 1
        assert second == first

    def test_the_replay_that_keeps_the_position_is_still_absorbed(
        self, moto_ledger, monkeypatch
    ):
        send = _SideEffect("send_payment")
        granted = [("send_payment", X_ARGS)]
        _RunnerAttempt(monkeypatch, granted).call(send, X_ARGS)

        _RunnerAttempt(monkeypatch, granted).call(send, X_ARGS)

        assert send.runs == 1


class TestReplayAtAnotherPositionDoesNotRunTheCallAgain:
    def test_an_approved_call_that_ran_is_not_run_again_after_the_replay_shifts_it(
        self, moto_ledger
    ):
        send = _SideEffect("send_payment")
        read = _SideEffect("read_balance")
        granted = [("send_payment", X_ARGS)]

        # Round 1: X is approved and runs at index 0; Y then parks (not shown).
        first = _Attempt(granted).call(send, X_ARGS)
        assert send.runs == 1

        # Round 2: the replay issues Z first, so X lands at index 1.
        replay = _Attempt(granted)
        replay.call(read, Z_ARGS)
        second = replay.call(send, X_ARGS)

        assert send.runs == 1
        assert second == first

    def test_the_replayed_call_returns_the_result_that_was_recorded(self, moto_ledger):
        send = _SideEffect(
            "send_payment", {"toolUseId": "tu", "status": "success", "txn": "t-1"}
        )
        granted = [("send_payment", X_ARGS)]
        _Attempt(granted).call(send, X_ARGS)

        replay = _Attempt(granted)
        replay.call(_SideEffect("read_balance"), Z_ARGS)

        assert replay.call(send, X_ARGS)["txn"] == "t-1"

    def test_a_replay_at_the_same_position_is_still_absorbed(self, moto_ledger):
        send = _SideEffect("send_payment")
        granted = [("send_payment", X_ARGS)]
        _Attempt(granted).call(send, X_ARGS)

        _Attempt(granted).call(send, X_ARGS)

        assert send.runs == 1

    def test_a_different_argument_set_is_a_different_call_and_runs(self, moto_ledger):
        send = _SideEffect("send_payment")
        granted = [("send_payment", X_ARGS), ("send_payment", Y_ARGS)]
        _Attempt(granted).call(send, X_ARGS)

        replay = _Attempt(granted)
        replay.call(_SideEffect("read_balance"), Z_ARGS)
        replay.call(send, Y_ARGS)

        assert send.runs == 2

    def test_two_identical_calls_are_two_occurrences_and_each_runs_once(
        self, moto_ledger
    ):
        send = _SideEffect("send_payment")
        granted = [("send_payment", X_ARGS)]

        attempt = _Attempt(granted)
        attempt.call(send, X_ARGS)
        attempt.call(send, X_ARGS)
        assert send.runs == 2

        replay = _Attempt(granted)
        replay.call(_SideEffect("read_balance"), Z_ARGS)
        replay.call(send, X_ARGS)
        replay.call(send, X_ARGS)

        assert send.runs == 2
        assert (
            _identity_row(moto_ledger, "send_payment", X_ARGS, 0)["status"]
            == "completed"
        )
        assert (
            _identity_row(moto_ledger, "send_payment", X_ARGS, 1)["status"]
            == "completed"
        )


class TestOnlyACallThatHoldsAGrantIsLookedUpByIdentity:
    def test_a_call_with_no_grant_keeps_its_positional_key_only(self, moto_ledger):
        send = _SideEffect("send_payment")

        _Attempt(granted=[]).call(send, X_ARGS)

        assert _identity_row(moto_ledger, "send_payment", X_ARGS, 0) is None
        pk, sk = build_key(ORG, EXEC, NODE, 0, "send_payment", X_ARGS)
        assert (
            moto_ledger.get_item(Key={"pk": pk, "sk": sk})["Item"]["status"]
            == "completed"
        )

    def test_a_call_with_no_grant_that_shifts_still_runs_as_before(self, moto_ledger):
        send = _SideEffect("send_payment")
        _Attempt().call(send, X_ARGS)

        replay = _Attempt()
        replay.call(_SideEffect("read_balance"), Z_ARGS)
        replay.call(send, X_ARGS)

        assert send.runs == 2

    def test_a_bypass_tool_is_not_looked_up_or_recorded(self, moto_ledger):
        read = _SideEffect("read_balance")
        granted = [("read_balance", Z_ARGS)]

        attempt = _Attempt(granted, mode_resolver=lambda _n: "bypass")
        attempt.call(read, Z_ARGS)

        assert moto_ledger.scan()["Items"] == []

    def test_a_compensation_call_never_uses_an_identity_key(self, moto_ledger):
        send = _SideEffect("send_payment")
        attempt = _Attempt([("send_payment", X_ARGS)], is_compensation=True)

        attempt.call(send, X_ARGS)

        assert _identity_row(moto_ledger, "send_payment", X_ARGS, 0) is None


class TestAMissingOrUnfinishedRowDoesNotBlockTheCall:
    def test_a_grant_whose_first_run_never_wrote_a_row_runs_once(self, moto_ledger):
        send = _SideEffect("send_payment")

        attempt = _Attempt([("send_payment", X_ARGS)])
        attempt.call(send, X_ARGS)

        assert send.runs == 1

    def test_an_in_flight_identity_row_refuses_the_call_instead_of_running_it(
        self, moto_ledger
    ):
        send = _SideEffect("send_payment")
        granted = [("send_payment", X_ARGS)]
        pk, sk = ti.build_identity_key(ORG, EXEC, NODE, "send_payment", X_ARGS, 0)
        ledger.reserve(
            pk, sk, tool_name="send_payment"
        )  # a crashed run left it in flight

        result = _Attempt(granted).call(send, X_ARGS)

        assert send.runs == 0
        assert result["status"] == "error"
        # The positional row this call reserved is released, not left in flight.
        pos_pk, pos_sk = build_key(ORG, EXEC, NODE, 0, "send_payment", X_ARGS)
        assert ledger.get(pos_pk, pos_sk)["status"] == ledger.STATUS_RELEASED


class TestIdentityRowLifecycle:
    def test_both_rows_are_completed_with_the_same_result(self, moto_ledger):
        send = _SideEffect(
            "send_payment", {"toolUseId": "tu", "status": "success", "txn": "t-9"}
        )

        _Attempt([("send_payment", X_ARGS)]).call(send, X_ARGS)

        pos_pk, pos_sk = build_key(ORG, EXEC, NODE, 0, "send_payment", X_ARGS)
        positional = ledger.get(pos_pk, pos_sk)
        identity = _identity_row(moto_ledger, "send_payment", X_ARGS, 0)
        assert positional["status"] == identity["status"] == "completed"
        assert ledger._recorded_result(identity) == ledger._recorded_result(positional)

    def test_a_failed_call_finalizes_both_rows_failed(self, moto_ledger):
        send = _SideEffect("send_payment", fail=True)

        _Attempt([("send_payment", X_ARGS)]).call(send, X_ARGS)

        assert (
            _identity_row(moto_ledger, "send_payment", X_ARGS, 0)["status"] == "failed"
        )

    def test_a_crash_finalizes_both_rows_failed(self, moto_ledger):
        class _Crash:
            tool_name = "send_payment"

            async def stream(self, tool_use, invocation_state, **kwargs):
                raise RuntimeError("boom")
                yield  # pragma: no cover

        attempt = _Attempt([("send_payment", X_ARGS)])
        event = SimpleNamespace(
            tool_use={"name": "send_payment", "toolUseId": "tu", "input": dict(X_ARGS)},
            selected_tool=_Crash(),
        )
        attempt.hook._on_before_tool_call(event)
        with pytest.raises(RuntimeError):
            asyncio.run(_drive(event))

        assert (
            _identity_row(moto_ledger, "send_payment", X_ARGS, 0)["status"] == "failed"
        )

    def test_a_failed_identity_row_does_not_block_a_later_call_at_a_new_position(
        self, moto_ledger
    ):
        failing = _SideEffect("send_payment", fail=True)
        granted = [("send_payment", X_ARGS)]
        _Attempt(granted).call(failing, X_ARGS)

        retry = _SideEffect("send_payment")
        replay = _Attempt(granted)
        replay.call(_SideEffect("read_balance"), Z_ARGS)
        replay.call(retry, X_ARGS)

        assert retry.runs == 1


class TestClientTokenFollowsTheIdentity:
    def _call_with_token(self, attempt, tool, args):
        seen = {}

        class _Spy(_SideEffect):
            async def stream(self, tool_use, invocation_state, **kwargs):
                seen["input"] = dict(tool_use.get("input", {}))
                async for ev in super().stream(tool_use, invocation_state, **kwargs):
                    yield ev

        spy = _Spy(tool.tool_name)
        event = SimpleNamespace(
            tool_use={"name": spy.tool_name, "toolUseId": "tu", "input": dict(args)},
            selected_tool=spy,
        )
        attempt.hook._on_before_tool_call(event)
        asyncio.run(_drive(event))
        return seen.get("input")

    def test_a_granted_call_gets_the_same_token_at_every_position(self, moto_ledger):
        # Two different calls ran before this one in the first attempt, none
        # in the replay: the position differs, the token must not.
        resolver = lambda _n: "idempotency_token"  # noqa: E731
        granted = [("send_payment", X_ARGS)]
        first = _Attempt(granted, client_token_param_resolver=resolver)
        first.call(_SideEffect("read_balance"), Z_ARGS)
        token_first = self._call_with_token(first, _SideEffect("send_payment"), X_ARGS)

        # Clear the ledger so both attempts reach the tool and show their token.
        for item in moto_ledger.scan()["Items"]:
            moto_ledger.delete_item(Key={"pk": item["pk"], "sk": item["sk"]})
        replay = _Attempt(granted, client_token_param_resolver=resolver)
        token_replay = self._call_with_token(
            replay, _SideEffect("send_payment"), X_ARGS
        )

        assert token_first["idempotency_token"] == token_replay["idempotency_token"]

    def test_an_ungranted_call_keeps_its_positional_token(self, moto_ledger):
        resolver = lambda _n: "idempotency_token"  # noqa: E731
        attempt = _Attempt([], client_token_param_resolver=resolver)

        seen = self._call_with_token(attempt, _SideEffect("send_payment"), X_ARGS)

        pk, sk = build_key(ORG, EXEC, NODE, 0, "send_payment", X_ARGS)
        assert seen["idempotency_token"] == ti.build_client_token(pk, sk)


class TestIdentityKeyShape:
    def test_the_key_is_node_tool_hash_occurrence(self):
        sk = ti.build_identity_sort_key("n1", "send", "a" * 64, 3)
        assert sk == f"n1#send#{'a' * 64}#3"

    def test_it_cannot_equal_a_positional_or_a_compensation_key(self):
        hostile_nodes = ["n1", "n1#0", "n1#comp", "", "#", "a#b#c"]
        for node in hostile_nodes:
            identity = ti.build_identity_sort_key(node, "send", "f" * 64, 12)
            for other in hostile_nodes:
                pos = build_key("o", "e", other, 0, "send", {"a": 1})[1]
                comp = build_key(
                    "o", "e", other, 0, "send", {"a": 1}, is_compensation=True
                )[1]
                assert identity not in (pos, comp)
            assert not identity.endswith("#comp")
            assert "#" in identity[-64:]

    @pytest.mark.parametrize("bad", [-1, 10**9 + 1, "1", None, 1.5])
    def test_an_out_of_range_occurrence_is_refused(self, bad):
        with pytest.raises(ValueError):
            ti.build_identity_sort_key("n1", "send", "a" * 64, bad)


class TestTheRunnerHandsTheGrantsToTheIdempotencyHook:
    """The grant keys the worker parent read for this dispatch must reach the
    hook; without them the identity row is never written or looked up."""

    def _install(self, monkeypatch, approved):
        import json
        from unittest.mock import MagicMock, patch

        strands = pytest.importorskip("strands")
        import agent_runner

        monkeypatch.delenv("CITADEL_AGENT_ID", raising=False)
        monkeypatch.setenv("CITADEL_EXECUTION_ID", EXEC)
        monkeypatch.setenv("CITADEL_NODE_ID", NODE)
        if approved is None:
            monkeypatch.delenv("CITADEL_APPROVED_TOOL_CALLS", raising=False)
        else:
            monkeypatch.setenv("CITADEL_APPROVED_TOOL_CALLS", json.dumps(approved))
        monkeypatch.setattr(agent_runner, "_build_tool_breaker", lambda *_a: None)
        original = strands.Agent
        fake = MagicMock()
        try:
            with patch("tool_idempotency_hook.IdempotencyToolHook", fake):
                agent_runner._install_tool_call_hooks()
        finally:
            strands.Agent = original
        return fake.call_args.kwargs

    def test_the_approved_call_keys_reach_the_hook(self, monkeypatch):
        key = tool_call_key("send_payment", X_ARGS)

        kwargs = self._install(monkeypatch, [key])

        assert kwargs["grant_call_keys"] == {key}

    def test_no_approved_calls_means_no_grant_keys(self, monkeypatch):
        assert self._install(monkeypatch, None)["grant_call_keys"] == set()
