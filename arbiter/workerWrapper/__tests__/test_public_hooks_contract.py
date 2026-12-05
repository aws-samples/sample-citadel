"""Contract tests: governance hooks via public ``hooks`` kwarg on real strands SDK.

These tests run against the REAL strands-agents SDK (1.59+) to verify that
the agent_runner's idempotent ``Agent.__init__`` patch (CIT-605) correctly injects governance,
idempotency, and breaker hooks through the SDK's public ``hooks`` parameter,
and that BeforeToolCallEvent is dispatched to those hooks when a tool call
occurs.

Run with the strands venv:
    /tmp/strands-venv/bin/python -m pytest \\
        arbiter/workerWrapper/__tests__/test_public_hooks_contract.py -v

Skip marker: tests are skipped when strands is not installed (e.g. the
system-Python test runner).
"""

from __future__ import annotations

import os
import sys

import pytest

# ---------------------------------------------------------------------------
# Skip the entire module when strands is not installed.
# ---------------------------------------------------------------------------
try:
    import strands
    from strands.hooks import BeforeToolCallEvent
    from strands.models.model import Model
    _HAS_STRANDS = True
except ImportError:
    Model = object  # type: ignore[misc,assignment]
    _HAS_STRANDS = False

pytestmark = pytest.mark.skipif(
    not _HAS_STRANDS,
    reason="strands-agents SDK not installed — run with /tmp/strands-venv/bin/python",
)

# Put the workerWrapper dir on the path so agent_runner can be imported.
_HERE = os.path.dirname(os.path.abspath(__file__))
_WRAPPER_DIR = os.path.dirname(_HERE)
if _WRAPPER_DIR not in sys.path:
    sys.path.insert(0, _WRAPPER_DIR)


# ---------------------------------------------------------------------------
# Fake model: yields one tool-call turn then a final text turn, no Bedrock.
# ---------------------------------------------------------------------------
class _FakeModel(Model):
    """Minimal Model that requests a single tool call then finishes."""

    def __init__(self):
        self._calls = 0

    def update_config(self, **kw):
        pass

    def get_config(self):
        return {}

    async def structured_output(self, *a, **kw):
        yield {}

    async def stream(self, messages, tool_specs=None, system_prompt=None, **kwargs):
        self._calls += 1
        if self._calls == 1:
            # First turn: request a tool call
            yield {"messageStart": {"role": "assistant"}}
            yield {"contentBlockStart": {"start": {"toolUse": {
                "toolUseId": "call-1", "name": "greet",
            }}}}
            yield {"contentBlockDelta": {"delta": {"toolUse": {
                "input": '{"name": "world"}',
            }}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "tool_use"}}
            yield {"metadata": {"usage": {"inputTokens": 10, "outputTokens": 5}}}
        else:
            # Second turn: final text response
            yield {"messageStart": {"role": "assistant"}}
            yield {"contentBlockStart": {"start": {"text": ""}}}
            yield {"contentBlockDelta": {"delta": {"text": "done"}}}
            yield {"contentBlockStop": {}}
            yield {"messageStop": {"stopReason": "end_turn"}}
            yield {"metadata": {"usage": {"inputTokens": 10, "outputTokens": 5}}}


# ---------------------------------------------------------------------------
# A trivial strands tool for the agent to call.
# ---------------------------------------------------------------------------
@strands.tool
def greet(name: str) -> str:
    """Greet someone by name."""
    return f"hello {name}"


# ---------------------------------------------------------------------------
# Recording hook: a HookProvider that logs every BeforeToolCallEvent it sees.
# ---------------------------------------------------------------------------
class _RecordingHook:
    """HookProvider that records every BeforeToolCallEvent it receives."""

    def __init__(self):
        self.events: list = []

    def register_hooks(self, registry, **kwargs):
        registry.add_callback(BeforeToolCallEvent, self._on_before_tool_call)

    def _on_before_tool_call(self, event):
        self.events.append(event)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _fresh_runner(monkeypatch, envelope_exec=False):
    """Import a fresh ``agent_runner`` with a mocked governance evaluator and an
    active governance envelope. Returns ``(agent_runner, gov_mock)``."""
    import types
    from unittest.mock import MagicMock

    monkeypatch.setenv("CITADEL_AGENT_ID", "test-agent")
    monkeypatch.delenv("CITADEL_EXECUTION_ID", raising=False)
    monkeypatch.delenv("CITADEL_NODE_ID", raising=False)

    gov_mock = MagicMock()
    gov_mock.evaluate = MagicMock(return_value=False)  # permit all
    fake_gov_module = types.ModuleType("governance_tool_hook")
    fake_gov_module.GovernanceEvaluator = MagicMock(return_value=gov_mock)
    monkeypatch.setitem(sys.modules, "governance_tool_hook", fake_gov_module)

    sys.modules.pop("agent_runner", None)
    import agent_runner

    return agent_runner, gov_mock


def _make_agent(cls=None, **kwargs):
    cls = cls or strands.Agent
    return cls(model=_FakeModel(), tools=[greet], callback_handler=None, **kwargs)


def _composed_of(agent_runner, agent):
    """The ComposedToolHook the patch attached to ``agent``."""
    holder = agent_runner._active_holder()
    assert holder is not None
    return holder.composed


# ---------------------------------------------------------------------------
# Contract tests
# ---------------------------------------------------------------------------


class TestPublicHooksContract:
    """Governance hooks are injected through the public SDK ``hooks`` kwarg."""

    def test_hooks_receive_before_tool_call_event(self):
        """A real Agent with a ComposedToolHook passed via hooks= dispatches
        BeforeToolCallEvent to the governance evaluator."""
        from tool_idempotency_hook import ComposedToolHook
        from unittest.mock import MagicMock

        gov_mock = MagicMock()
        gov_mock.evaluate = MagicMock(return_value=False)
        composed = ComposedToolHook(governance=gov_mock, idempotency=None, breaker=None)

        agent = _make_agent(hooks=[composed])
        agent("call greet with name world")

        assert gov_mock.evaluate.called
        assert type(gov_mock.evaluate.call_args[0][0]).__name__ == "BeforeToolCallEvent"
        assert composed.invocations >= 1

    def test_patch_runs_governance_on_tool_call(self, monkeypatch):
        agent_runner, gov_mock = _fresh_runner(monkeypatch)
        assert agent_runner._install_tool_call_hooks() is True

        agent = _make_agent()
        assert agent.hooks.has_callbacks()
        agent("call greet")

        assert gov_mock.evaluate.called

    def test_original_class_is_patched_not_rebound(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        OriginalAgent = strands.Agent
        agent_runner._install_tool_call_hooks()

        assert strands.Agent is OriginalAgent
        assert OriginalAgent.__dict__["_citadel_governance_patched"] is True

    def test_caller_hooks_preserved_with_real_sdk(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        agent_runner._install_tool_call_hooks()

        caller_hook = _RecordingHook()
        agent = _make_agent(hooks=[caller_hook])
        agent("call greet")

        assert len(caller_hook.events) >= 1
        assert type(caller_hook.events[0]).__name__ == "BeforeToolCallEvent"

    def test_model_override_with_real_sdk(self, monkeypatch):
        """MODEL_OVERRIDE env var forces BedrockModel.model_id through the
        __init__ patch, verified against the real SDK class."""
        from strands.models import BedrockModel

        monkeypatch.setenv("MODEL_OVERRIDE", "us.test.override-model")
        original_init = BedrockModel.__init__

        sys.modules.pop("agent_runner", None)
        import agent_runner

        try:
            assert agent_runner._install_model_override() is True
            assert BedrockModel.__init__ is not original_init
        finally:
            BedrockModel.__init__ = original_init

    def test_isinstance_preserved(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        OriginalAgent = strands.Agent
        agent_runner._install_tool_call_hooks()

        assert isinstance(_make_agent(), OriginalAgent)


class TestEveryConstructionPathIsGoverned:
    """CIT-605 (Continuum 2026-12-04): no import path or subclass bypasses the hook."""

    def test_alias_import_paths_receive_the_hook(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        from strands.agent import Agent as PackageAgent
        from strands.agent.agent import Agent as ModuleAgent

        agent_runner._install_tool_call_hooks()

        for cls in (strands.Agent, PackageAgent, ModuleAgent):
            agent = _make_agent(cls)
            composed = _composed_of(agent_runner, agent)
            agent_runner._assert_hook_attached(agent, composed)

    def test_subclass_defined_before_the_patch_is_governed(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)

        class EarlySub(strands.Agent):
            def __init__(self, *a, **kw):
                super().__init__(*a, **kw)

        agent_runner._install_tool_call_hooks()

        agent = _make_agent(EarlySub)
        agent_runner._assert_hook_attached(agent, _composed_of(agent_runner, agent))

    def test_subclass_defined_after_the_patch_is_governed(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        agent_runner._install_tool_call_hooks()

        class LateSub(strands.agent.agent.Agent):
            pass

        agent = _make_agent(LateSub)
        agent_runner._assert_hook_attached(agent, _composed_of(agent_runner, agent))


class TestHooksArgumentCoercion:
    def test_hooks_none_yields_only_the_governance_hook(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        agent_runner._install_tool_call_hooks()

        agent = _make_agent(hooks=None)
        agent_runner._assert_hook_attached(agent, _composed_of(agent_runner, agent))

    def test_single_hook_object_keeps_the_caller_hook(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        agent_runner._install_tool_call_hooks()

        caller = _RecordingHook()
        agent = _make_agent(hooks=caller)
        agent("call greet")

        agent_runner._assert_hook_attached(agent, _composed_of(agent_runner, agent))
        assert len(caller.events) >= 1

    def test_tuple_of_hooks_keeps_caller_hooks(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        agent_runner._install_tool_call_hooks()

        first, second = _RecordingHook(), _RecordingHook()
        agent = _make_agent(hooks=(first, second))
        agent("call greet")

        agent_runner._assert_hook_attached(agent, _composed_of(agent_runner, agent))
        assert len(first.events) >= 1 and len(second.events) >= 1

    def test_unsupported_hooks_value_fails_closed_and_is_recorded(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        agent_runner._install_tool_call_hooks()

        with pytest.raises(agent_runner.GovernanceHookInstallError):
            _make_agent(hooks="not-a-hook")

        # Agent code can swallow the error; the post-run backstop still fails.
        with pytest.raises(agent_runner.GovernanceHookInstallError):
            agent_runner._verify_governance_backstop()


class TestPatchIdempotency:
    def test_installing_twice_wraps_init_once(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        original_init = strands.Agent.__init__

        agent_runner._install_tool_call_hooks()
        patched_init = strands.Agent.__init__
        agent_runner._install_tool_call_hooks()

        assert patched_init is not original_init
        assert strands.Agent.__init__ is patched_init
        assert strands.Agent.__dict__["_citadel_original_init"] is original_init

    def test_installing_twice_attaches_the_hook_once(self, monkeypatch):
        agent_runner, gov_mock = _fresh_runner(monkeypatch)
        agent_runner._install_tool_call_hooks()
        agent_runner._install_tool_call_hooks()

        agent = _make_agent()
        agent("call greet")

        assert gov_mock.evaluate.call_count == 1


class TestPostRunBackstop:
    def test_passes_when_the_hook_is_attached(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        agent_runner._install_tool_call_hooks()
        agent = _make_agent()
        agent("call greet")

        agent_runner._verify_governance_backstop()  # must not raise

    def test_fails_closed_when_the_hook_was_removed_from_the_registry(self, monkeypatch):
        from strands.hooks import HookRegistry

        agent_runner, _ = _fresh_runner(monkeypatch)
        agent_runner._install_tool_call_hooks()
        agent = _make_agent()
        agent.hooks = HookRegistry()  # agent code drops every registered hook

        with pytest.raises(agent_runner.GovernanceHookInstallError):
            agent_runner._verify_governance_backstop()

    def test_fails_closed_when_tools_ran_but_the_hook_never_fired(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)
        agent_runner._install_tool_call_hooks()
        agent = _make_agent()
        agent("call greet")
        _composed_of(agent_runner, agent).invocations = 0

        with pytest.raises(agent_runner.GovernanceHookInstallError):
            agent_runner._verify_governance_backstop()

    def test_is_a_noop_without_an_install(self, monkeypatch):
        agent_runner, _ = _fresh_runner(monkeypatch)

        agent_runner._verify_governance_backstop()  # must not raise


class TestInstallFailsClosed:
    def test_agent_init_without_hooks_parameter_raises(self, monkeypatch):
        import types

        agent_runner, _ = _fresh_runner(monkeypatch)

        class _NoHooksAgent:
            def __init__(self, model=None):
                self.model = model

        fake = types.ModuleType("strands")
        fake.Agent = _NoHooksAgent
        monkeypatch.setitem(sys.modules, "strands", fake)

        with pytest.raises(agent_runner.GovernanceHookInstallError):
            agent_runner._install_tool_call_hooks()
        assert "_citadel_governance_patched" not in _NoHooksAgent.__dict__

    def test_agent_without_hooks_attribute_after_init_raises(self, monkeypatch):
        import types

        agent_runner, _ = _fresh_runner(monkeypatch)

        class _ForgetfulAgent:
            def __init__(self, model=None, hooks=None):
                self.model = model  # never stores hooks

        fake = types.ModuleType("strands")
        fake.Agent = _ForgetfulAgent
        monkeypatch.setitem(sys.modules, "strands", fake)
        agent_runner._install_tool_call_hooks()

        with pytest.raises(agent_runner.GovernanceHookInstallError):
            _ForgetfulAgent()
