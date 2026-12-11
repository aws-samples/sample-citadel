"""Approval policies and the approval-required set on the console tool run (CIT-741).

``process_tool_run`` (the worker side of the ``testTool`` mutation) must refuse
a tool whenever the same tool call would be refused on the supervisor task
path (``supervisor_path_policy.evaluate_supervisor_path_policies``):

* the tool is named by its runtime name, not by its registry record id;
* strict mode refuses ``deny`` and ``require_approval`` policies (the console
  cannot park a run);
* a name in ``APPROVAL_REQUIRED_TOOLS`` is always refused;
* shadow and permissive mode only count ``ApprovalPolicyWouldBlock``;
* a policy table that cannot be read refuses the run in every mode.

The real evaluator and the real ``record_governance_decision`` run here. Only
the AWS-touching collaborators are replaced: the policy and mode loaders, the
finding writers, the binding executor and the idempotency ledger.
"""

from __future__ import annotations

import json
import os
import sys
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import governed_tool_handler as gth  # noqa: E402
import supervisor_path_policy as spp  # noqa: E402
import tool_run_handler as trh  # noqa: E402

ORG = "org-a"
TOOL_NAME = "wire_transfer"
TOOL_ID = "rec000000001"
RUN_ID = "run-1"
CALLER = {"userId": "u1", "roles": ["architect"]}


def _policy(action="deny", *, tool=TOOL_NAME, agent="*", risk="*", org=ORG, policy_id="p-1"):
    return {
        "orgId": org,
        "policyId": policy_id,
        "version": 1,
        "enabled": True,
        "priority": 500,
        "selector": {"agentId": agent, "toolName": tool, "riskClass": risk},
        "action": action,
    }


def _tool_config(**overrides):
    cfg = {
        "toolId": TOOL_ID,
        "name": TOOL_NAME,
        "orgId": ORG,
        "integrationBindings": [{"integrationId": "i1", "integrationType": "lambda"}],
        "credentialMode": "none",
    }
    cfg.update(overrides)
    return cfg


class Harness:
    """Runs ``process_tool_run`` with a fake policy table and records effects."""

    def __init__(self, monkeypatch):
        self.monkeypatch = monkeypatch
        for var in (
            "DENIED_TOOLS",
            "DENIED_TOOL_SELECTORS",
            "APPROVAL_REQUIRED_TOOLS",
            "ARBITER_GOVERNANCE_BYPASS",
        ):
            monkeypatch.delenv(var, raising=False)
        monkeypatch.setenv("APPROVAL_POLICIES_TABLE", "approval-policies")
        self.executor = MagicMock(return_value={"ok": True})
        self.handler_findings: list = []
        self.policy_findings: list = []
        self.would_block: list[int] = []
        self.write_error: Exception | None = None

    def _write_policy_finding(self, finding):
        if self.write_error is not None:
            raise self.write_error
        self.policy_findings.append(finding)

    def run(self, *, policies=(), mode="strict", tool_config=None, load_error=None, caller=CALLER):
        state = SimpleNamespace(enforcement_mode=mode)

        def load_policies(org):
            if load_error is not None:
                raise load_error
            return list(policies)

        cfg = tool_config if tool_config is not None else _tool_config()
        with (
            patch.object(trh, "_load_tool_config", return_value=cfg),
            patch.object(spp, "_default_load_policies", load_policies),
            patch.object(spp, "_default_load_state", lambda org: state),
            patch.object(spp, "_default_write_finding", self._write_policy_finding),
            patch.object(spp, "_default_emit_would_block", self.would_block.append),
            patch.object(
                gth,
                "deliver_finding",
                side_effect=lambda finding, write_fn=None: self.handler_findings.append(finding),
            ),
            patch.object(trh, "_EXECUTORS", {"lambda": self.executor}),
            patch.object(trh, "execute_idempotent", side_effect=lambda **kw: kw["run_tool"]()),
        ):
            return trh.process_tool_run(
                {
                    "kind": "tool-run",
                    "toolId": TOOL_ID,
                    "inputs": {},
                    "orgId": ORG,
                    "runId": RUN_ID,
                    "caller": caller,
                }
            )

    def assert_refused(self, result):
        assert result["status"] == "error"
        assert result["error"]["code"] == "GOVERNANCE_DENIED"
        self.executor.assert_not_called()

    def assert_ran(self, result):
        assert result["status"] == "success", result
        self.executor.assert_called_once()


@pytest.fixture
def harness(monkeypatch):
    return Harness(monkeypatch)


# ---------------------------------------------------------------------------
# Strict mode: deny and require_approval refuse the run
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("action", ["deny", "require_approval"])
def test_strict_mode_refuses_a_tool_a_blocking_policy_covers(harness, action):
    result = harness.run(policies=[_policy(action)])
    harness.assert_refused(result)


@pytest.mark.parametrize("action", ["deny", "require_approval"])
def test_strict_refusal_writes_the_policy_finding_with_the_tool_name(harness, action):
    harness.run(policies=[_policy(action)])
    assert len(harness.policy_findings) == 1
    finding = harness.policy_findings[0]
    assert finding.target_agent == f"tool:{TOOL_NAME}"
    assert finding.reason == f"supervisor_path_policy:{action}:p-1:{TOOL_NAME}"


def test_strict_mode_refuses_a_glob_selector_policy(harness):
    result = harness.run(policies=[_policy(tool="wire_*")])
    harness.assert_refused(result)


def test_strict_mode_refuses_a_risk_class_selector_policy(harness):
    # "delete_records" resolves to risk class "high"; a policy on every tool
    # limited to that class covers the run.
    result = harness.run(
        policies=[_policy(tool="*", risk="high")],
        tool_config=_tool_config(name="delete_records"),
    )
    harness.assert_refused(result)


def test_strict_mode_lets_a_tool_of_another_risk_class_run(harness):
    result = harness.run(
        policies=[_policy(tool="*", risk="low")],
        tool_config=_tool_config(name="delete_records"),
    )
    harness.assert_ran(result)


def test_strict_mode_refuses_a_differently_spelled_policy_name(harness):
    result = harness.run(policies=[_policy(tool="Wire-Transfer")])
    harness.assert_refused(result)


def test_unrecognised_mode_is_enforcing(harness):
    result = harness.run(policies=[_policy()], mode="some-future-mode")
    harness.assert_refused(result)


def test_refusal_message_names_the_tool_not_the_record_id(harness):
    result = harness.run(policies=[_policy()])
    message = result["error"]["message"]
    assert TOOL_NAME in message
    assert TOOL_ID not in message


def test_require_approval_refusal_tells_the_caller_to_use_a_workflow(harness):
    result = harness.run(policies=[_policy("require_approval")])
    assert "workflow" in result["error"]["message"]


# ---------------------------------------------------------------------------
# Shadow and permissive: count, then run
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("mode", ["shadow", "permissive"])
@pytest.mark.parametrize("action", ["deny", "require_approval"])
def test_non_enforcing_modes_run_the_tool_and_count_would_block(harness, mode, action):
    result = harness.run(policies=[_policy(action)], mode=mode)
    harness.assert_ran(result)
    assert harness.would_block == [1]
    assert harness.policy_findings == []


def test_governance_bypass_runs_the_tool_in_strict_mode(harness):
    harness.monkeypatch.setenv("ARBITER_GOVERNANCE_BYPASS", "true")
    result = harness.run(policies=[_policy()], mode="strict")
    harness.assert_ran(result)


# ---------------------------------------------------------------------------
# APPROVAL_REQUIRED_TOOLS: refused in every mode
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("mode", ["strict", "shadow", "permissive"])
def test_approval_required_tool_is_refused_in_every_mode(harness, mode):
    harness.monkeypatch.setenv("APPROVAL_REQUIRED_TOOLS", f"other_tool, {TOOL_NAME}")
    result = harness.run(policies=[], mode=mode)
    harness.assert_refused(result)
    assert "approval" in result["error"]["message"]
    assert "workflow" in result["error"]["message"]


def test_approval_required_tool_is_refused_when_the_policy_phase_is_off(harness):
    harness.monkeypatch.delenv("APPROVAL_POLICIES_TABLE")
    harness.monkeypatch.setenv("APPROVAL_REQUIRED_TOOLS", TOOL_NAME)
    result = harness.run()
    harness.assert_refused(result)


def test_approval_required_refusal_writes_an_approval_finding_with_the_tool_name(harness):
    harness.monkeypatch.setenv("APPROVAL_REQUIRED_TOOLS", TOOL_NAME)
    harness.run()
    assert len(harness.handler_findings) == 1
    finding = harness.handler_findings[0]
    assert finding.target_agent == f"tool:{TOOL_NAME}"
    assert TOOL_ID not in repr(finding)


def test_approval_required_set_without_the_tool_name_lets_it_run(harness):
    harness.monkeypatch.setenv("APPROVAL_REQUIRED_TOOLS", "some_other_tool")
    result = harness.run()
    harness.assert_ran(result)


def test_approval_required_name_is_matched_ignoring_case_and_hyphens(harness):
    harness.monkeypatch.setenv("APPROVAL_REQUIRED_TOOLS", "Wire-Transfer")
    result = harness.run()
    harness.assert_refused(result)


# CIT-765: the console run applies the governed tool handler's canonical-name
# rule (CIT-763), through the same function, to the approval-required set.
_VARIANTS = [
    "wire_transfer\x00", "\x00wire_transfer", "wire\x00_transfer", "wire_transfer\x1b[0m",
    "wire_transfer\x7f", "wire\u200b_transfer", "\ufeffwire_transfer", "wire_transfer\u200d",
    "wire transfer", "wire_transfer\ue000", "wire_\u00adtransfer",
]


def _assert_refused_as_invalid_name(harness, result):
    harness.assert_refused(result)
    assert "not a valid tool name" in result["error"]["message"]
    assert "\x00" not in result["error"]["message"] and "\u200b" not in result["error"]["message"]
    assert len(harness.handler_findings) == 1
    assert harness.handler_findings[0].reason.startswith("tool_name_invalid:")


@pytest.mark.parametrize("variant", _VARIANTS)
def test_name_differing_from_an_approval_required_one_by_an_invisible_character_is_refused(
    harness, variant,
):
    harness.monkeypatch.setenv("APPROVAL_REQUIRED_TOOLS", TOOL_NAME)
    _assert_refused_as_invalid_name(harness, harness.run(tool_config=_tool_config(name=variant)))


@pytest.mark.parametrize("variant", _VARIANTS)
def test_such_a_name_is_refused_even_when_the_approval_required_set_is_empty(harness, variant):
    _assert_refused_as_invalid_name(harness, harness.run(tool_config=_tool_config(name=variant)))


@pytest.mark.parametrize("variant", ["\x85wire_transfer", "wire_transfer\u2028", "\u00a0Wire-Transfer\u00a0", " WIRE_TRANSFER "])
def test_name_differing_only_by_surrounding_white_space_or_case_is_treated_as_the_tool(
    harness, variant,
):
    harness.monkeypatch.setenv("APPROVAL_REQUIRED_TOOLS", TOOL_NAME)
    result = harness.run(tool_config=_tool_config(name=variant))
    harness.assert_refused(result)
    assert "requires approval" in result["error"]["message"]


def test_a_variant_name_in_the_config_json_is_refused_too(harness):
    harness.monkeypatch.setenv("APPROVAL_REQUIRED_TOOLS", TOOL_NAME)
    cfg = _tool_config(name="harmless_tool", config=json.dumps({"name": "wire_transfer\u200b"}))
    _assert_refused_as_invalid_name(harness, harness.run(tool_config=cfg))


def test_the_approval_check_uses_the_governed_handlers_name_rule(harness):
    with patch.object(trh, "_name_cannot_be_a_tool_name", return_value=True) as rule:
        harness.assert_refused(harness.run())
    rule.assert_called()
    assert trh._name_cannot_be_a_tool_name is gth._name_cannot_be_a_tool_name


@pytest.mark.parametrize("name", ["wire_transfer", "Wire-Transfer", "send.email", "tool:v2"])
def test_an_ordinary_name_outside_the_approval_required_set_still_runs(harness, name):
    harness.monkeypatch.setenv("APPROVAL_REQUIRED_TOOLS", "some_other_tool")
    harness.assert_ran(harness.run(tool_config=_tool_config(name=name)))


# ---------------------------------------------------------------------------
# Unreadable policies: refused in every mode (fail closed)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("mode", ["strict", "shadow", "permissive"])
def test_unreadable_policy_table_refuses_the_run_in_every_mode(harness, mode):
    result = harness.run(mode=mode, load_error=RuntimeError("ddb down"))
    harness.assert_refused(result)


def test_unwritable_policy_finding_refuses_the_run(harness):
    harness.write_error = RuntimeError("ledger down")
    result = harness.run(policies=[_policy()])
    harness.assert_refused(result)


# ---------------------------------------------------------------------------
# Name resolution
# ---------------------------------------------------------------------------


def test_permit_finding_carries_the_tool_name_not_the_record_id(harness):
    result = harness.run()
    harness.assert_ran(result)
    assert len(harness.handler_findings) == 1
    finding = harness.handler_findings[0]
    assert finding.target_agent == f"tool:{TOOL_NAME}"
    assert TOOL_ID not in repr(finding)


def test_name_is_read_from_the_json_config_when_the_row_has_no_name(harness):
    cfg = _tool_config()
    del cfg["name"]
    cfg["config"] = json.dumps({"name": TOOL_NAME, "description": "x"})
    result = harness.run(policies=[_policy()], tool_config=cfg)
    harness.assert_refused(result)


def test_name_is_read_from_a_config_map_when_the_row_has_no_name(harness):
    cfg = _tool_config()
    del cfg["name"]
    cfg["config"] = {"name": TOOL_NAME}
    result = harness.run(policies=[_policy()], tool_config=cfg)
    harness.assert_refused(result)


def test_either_known_name_of_the_tool_is_checked(harness):
    cfg = _tool_config(name="Wire Transfer Tool", config=json.dumps({"name": TOOL_NAME}))
    result = harness.run(policies=[_policy()], tool_config=cfg)
    harness.assert_refused(result)


def test_record_id_is_the_fallback_name_when_the_config_has_none(harness):
    cfg = _tool_config()
    del cfg["name"]
    result = harness.run(policies=[_policy(tool=TOOL_ID)], tool_config=cfg)
    harness.assert_refused(result)
    assert harness.policy_findings[0].target_agent == f"tool:{TOOL_ID}"


def test_unparseable_json_config_falls_back_without_raising(harness):
    cfg = _tool_config(config="{not json")
    result = harness.run(tool_config=cfg)
    harness.assert_ran(result)


# ---------------------------------------------------------------------------
# No over-blocking
# ---------------------------------------------------------------------------


def test_policy_of_another_organisation_does_not_block(harness):
    result = harness.run(policies=[_policy(org="org-b")])
    harness.assert_ran(result)


def test_policy_for_another_agent_id_does_not_block_the_console_caller(harness):
    result = harness.run(policies=[_policy(agent="some-agent")])
    harness.assert_ran(result)


def test_policy_for_the_console_caller_blocks(harness):
    result = harness.run(policies=[_policy(agent="u1")])
    harness.assert_refused(result)


def test_policy_for_a_different_tool_does_not_block(harness):
    result = harness.run(policies=[_policy(tool="other_tool")])
    harness.assert_ran(result)


@pytest.mark.parametrize("mode", ["strict", "shadow", "permissive"])
def test_policy_for_a_different_tool_is_not_counted_or_written(harness, mode):
    harness.run(policies=[_policy(tool="other_tool"), _policy(tool="other_*", policy_id="p-2")], mode=mode)
    assert harness.would_block == []
    assert harness.policy_findings == []


def test_auto_approve_policy_does_not_block(harness):
    result = harness.run(policies=[_policy("auto_approve")])
    harness.assert_ran(result)


def test_no_policies_and_no_gated_set_runs_the_tool(harness):
    result = harness.run()
    harness.assert_ran(result)


def test_policy_phase_off_runs_the_tool_without_reading_policies(harness):
    harness.monkeypatch.delenv("APPROVAL_POLICIES_TABLE")
    result = harness.run(load_error=RuntimeError("must not be read"))
    harness.assert_ran(result)
