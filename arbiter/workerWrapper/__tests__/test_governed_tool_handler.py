"""US-ARB-012 tests — GovernedToolHandler preprocess hook.

Covers AC 9.1–9.5 for the worker-side tool-call governance hook:

* 9.1 tool-name lookup against a denied list (constructor arg + env var)
* 9.2 independent GovernanceFinding with scope_evaluated='worker-tool-handler'
* 9.3 DENY returns a ToolResult-shaped error dict; PERMIT returns None
* 9.4 ledger write failure at worker scope is WARN-logged, not fatal
* 9.5 denied-tool parsing from DENIED_TOOLS env var

Imports:

``arbiter/conftest.py`` already places ``arbiter/workerWrapper`` on
``sys.path`` for test collection, so ``from governed_tool_handler import
...`` resolves without any path gymnastics here. We still do an explicit
insert at the top so this file runs under ``pytest <this_file>`` when
invoked outside the arbiter tree (e.g. when the repo is mounted at a
different root).
"""

from __future__ import annotations

import logging
import os
import sys
import unicodedata
from unittest.mock import patch

import pytest
from hypothesis import example, given, settings, strategies as st

# Make sibling-dir import resilient regardless of pytest invocation path.
_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
if _WORKER_DIR not in sys.path:
    sys.path.insert(0, _WORKER_DIR)

from governed_tool_handler import (  # noqa: E402
    GovernedToolHandler,
    SCOPE_WORKER_TOOL_HANDLER,
    _parse_denied_tools_env,
)
from governance.models import ArbitrationDecision  # noqa: E402
from governance.ledger import LedgerWriteError  # noqa: E402


# ---------------------------------------------------------------------------
# AC 9.3 — DENY path returns ToolResult-shaped dict; finding captured.
# ---------------------------------------------------------------------------


def test_preprocess_deny_returns_tool_result_and_writes_finding():
    """DENY: tool on the deny list → error ToolResult + DENY finding."""
    handler = GovernedToolHandler(
        agent_id='agent-42',
        workflow_id='wf-123',
        denied_tools={'dangerous_tool'},
    )

    with patch('governed_tool_handler.write_finding') as mock_write:
        result = handler.preprocess(
            {'name': 'dangerous_tool', 'toolUseId': 'tu-1'}
        )

    assert isinstance(result, dict)
    assert result['status'] == 'error'
    assert result['toolUseId'] == 'tu-1'
    assert result['content'][0]['text'].startswith(
        "Tool 'dangerous_tool' is not authorised"
    )

    assert mock_write.call_count == 1
    (written_finding,), _kwargs = mock_write.call_args
    assert written_finding.decision == ArbitrationDecision.DENY
    assert written_finding.scope_evaluated == SCOPE_WORKER_TOOL_HANDLER
    assert written_finding.target_agent == 'tool:dangerous_tool'
    assert written_finding.requesting_agent == 'agent-42'
    assert written_finding.workflow_id == 'wf-123'


# ---------------------------------------------------------------------------
# AC 9.3 — PERMIT path returns None; finding still captured.
# ---------------------------------------------------------------------------


def test_preprocess_permit_returns_none_and_writes_permit_finding():
    """PERMIT: tool not on deny list → None + PERMIT finding."""
    handler = GovernedToolHandler(
        agent_id='agent-a',
        workflow_id='wf-b',
        denied_tools=set(),
    )

    with patch('governed_tool_handler.write_finding') as mock_write:
        result = handler.preprocess({'name': 'safe_tool'})

    assert result is None
    assert mock_write.call_count == 1
    (written_finding,), _kwargs = mock_write.call_args
    assert written_finding.decision == ArbitrationDecision.PERMIT
    assert written_finding.scope_evaluated == SCOPE_WORKER_TOOL_HANDLER
    assert written_finding.target_agent == 'tool:safe_tool'


# ---------------------------------------------------------------------------
# GOVERNANCE-WRITE POLICY — FAIL-CLOSED (decision gov-write-fail-closed,
# finding 4595b730). A LedgerWriteError is NO LONGER best-effort: it BLOCKS the
# tool (returns an audit-unavailable error ToolResult) and records a refusal in
# the shared node-failure sink so the node FAILS. An unauditable tool execution
# is not permitted. Replaces the former AC 9.4 WARN+continue behavior.
# ---------------------------------------------------------------------------


def test_preprocess_ledger_unset_permit_fails_closed(monkeypatch, caplog):
    """PERMIT path: a governance-write failure BLOCKS the tool (fail-closed)
    and records a node-failure refusal — no longer a best-effort no-op."""
    import tool_idempotency_hook as hook
    hook.drain_governance_refusals()  # start clean
    monkeypatch.delenv('GOVERNANCE_LEDGER_TABLE', raising=False)
    handler = GovernedToolHandler(denied_tools=set())

    with patch(
        'governed_tool_handler.write_finding',
        side_effect=LedgerWriteError('GOVERNANCE_LEDGER_TABLE not configured'),
    ):
        with caplog.at_level(logging.ERROR, logger='governed_tool_handler'):
            result = handler.preprocess({'name': 'safe_tool', 'toolUseId': 'tu-p'})

    # Fail-closed: the tool is blocked with an audit-unavailable error result.
    assert isinstance(result, dict)
    assert result['status'] == 'error'
    assert 'audit record could not be written' in result['content'][0]['text']
    errors = [r for r in caplog.records if r.levelno == logging.ERROR]
    assert len(errors) == 1
    assert 'fail-closed' in errors[0].getMessage()
    # The node-failure refusal was recorded (so the node FAILS post-turn).
    drained = hook.drain_governance_refusals()
    assert len(drained) == 1
    assert drained[0]['errorClass'] == 'LedgerWriteError'


def test_preprocess_ledger_unset_deny_fails_closed(monkeypatch, caplog):
    """DENY path: a governance-write failure still blocks the tool (a denial is
    preserved a fortiori) AND records a node-failure refusal (fail-closed)."""
    import tool_idempotency_hook as hook
    hook.drain_governance_refusals()
    monkeypatch.delenv('GOVERNANCE_LEDGER_TABLE', raising=False)
    handler = GovernedToolHandler(denied_tools={'blocked'})

    with patch(
        'governed_tool_handler.write_finding',
        side_effect=LedgerWriteError('GOVERNANCE_LEDGER_TABLE not configured'),
    ):
        with caplog.at_level(logging.ERROR, logger='governed_tool_handler'):
            result = handler.preprocess({'name': 'blocked', 'toolUseId': 'tu-x'})

    assert isinstance(result, dict)
    assert result['status'] == 'error'
    errors = [r for r in caplog.records if r.levelno == logging.ERROR]
    assert len(errors) == 1
    assert 'fail-closed' in errors[0].getMessage()
    drained = hook.drain_governance_refusals()
    assert len(drained) == 1
    assert drained[0]['errorClass'] == 'LedgerWriteError'


# ---------------------------------------------------------------------------
# AC 9.5 — DENIED_TOOLS env-var parsing.
# ---------------------------------------------------------------------------


def test_parse_denied_tools_env_strips_whitespace_and_empties(monkeypatch):
    """Comma-separated, whitespace-tolerant, empty tokens skipped."""
    monkeypatch.setenv('DENIED_TOOLS', 'a, b ,c, ')
    assert _parse_denied_tools_env() == {'a', 'b', 'c'}


def test_parse_denied_tools_env_unset_returns_empty(monkeypatch):
    monkeypatch.delenv('DENIED_TOOLS', raising=False)
    assert _parse_denied_tools_env() == set()


def test_handler_env_fallback_when_no_denied_tools_arg(monkeypatch):
    """Constructor omits ``denied_tools`` → reads from env var."""
    monkeypatch.setenv('DENIED_TOOLS', 'only_one')
    handler = GovernedToolHandler()
    assert handler.denied_tools == {'only_one'}


def test_handler_explicit_empty_set_overrides_env(monkeypatch):
    """Explicit ``denied_tools=set()`` MUST NOT silently fall through to
    the env var — that is the escape hatch tests rely on."""
    monkeypatch.setenv('DENIED_TOOLS', 'should_be_ignored')
    handler = GovernedToolHandler(denied_tools=set())
    assert handler.denied_tools == set()


# ---------------------------------------------------------------------------
# AC 9.1 / 9.3 — property-based invariant over random tool names + deny sets.
# ---------------------------------------------------------------------------


def _canonical(name):
    """Test-side oracle: the one canonical form of a tool name (strip
    white space, lower-case, hyphen -> underscore), written out independently
    of the handler so the property checks the handler against a spec."""
    return name.strip().lower().replace('-', '_')


def _cannot_be_tool_name(name):
    """Test-side oracle: a name with nothing left after canonicalising, or
    with a white-space, control, format, separator or unassigned character
    in it, cannot be a tool name; the handler refuses it (fail closed)."""
    canon = _canonical(name)
    return canon == '' or any(
        ch.isspace() or unicodedata.category(ch)[0] in ('C', 'Z') for ch in canon
    )


@settings(max_examples=200, deadline=None)
@given(
    tool_name=st.text(
        alphabet=st.characters(
            blacklist_categories=('Cs',),  # no lone surrogates
        ),
        min_size=0,
        max_size=40,
    ),
    denied_set=st.sets(
        st.text(
            alphabet=st.characters(blacklist_categories=('Cs',)),
            min_size=0,
            max_size=40,
        ),
        max_size=10,
    ),
)
# CIT-763: saved hypothesis example. The handler strips Unicode white space
# (U+0085 included) before comparing, so '0\x85' IS the denied name '0'.
@example(tool_name='0\x85', denied_set={'0'})
@example(tool_name='0\x85', denied_set=set())
@example(tool_name='\x85bash', denied_set={'bash'})
@example(tool_name='bash\u2028', denied_set={'bash'})
@example(tool_name='bash\x00', denied_set={'bash'})
@example(tool_name='ba\u200bsh', denied_set={'bash'})
@example(tool_name='Bash-Tool', denied_set={'bash_tool'})
def test_preprocess_property_deny_iff_in_denied_set(tool_name, denied_set):
    """Invariant: a call is refused iff its canonical name is a canonical
    denied name, or the name cannot be a tool name; otherwise it returns
    None. A refusal is a dict with status='error'."""
    handler = GovernedToolHandler(denied_tools=set(denied_set))

    with patch('governed_tool_handler.write_finding') as mock_write:
        result = handler.preprocess({'name': tool_name, 'toolUseId': 'tu'})

    expect_deny = _cannot_be_tool_name(tool_name) or _canonical(tool_name) in {
        _canonical(d) for d in denied_set
    }
    if expect_deny:
        assert isinstance(result, dict)
        assert result['status'] == 'error'
    else:
        assert result is None

    # Exactly one finding written per invocation, regardless of decision.
    assert mock_write.call_count == 1


@pytest.mark.parametrize('tool_name', [
    '\x85bash', 'bash\x85', '\u2028bash', 'bash\u2029', '\u00a0bash\u00a0',
    '\x1fbash', 'bash\x1c', ' BASH ', 'Bash',
])
def test_name_differing_from_denied_name_only_by_white_space_or_case_is_refused(tool_name):
    handler = GovernedToolHandler(denied_tools={'bash'})
    with patch('governed_tool_handler.write_finding'):
        result = handler.preprocess({'name': tool_name, 'toolUseId': 'tu'})
    assert isinstance(result, dict) and result['status'] == 'error'


@pytest.mark.parametrize('tool_name', [
    'bash\x00', '\x00bash', 'ba\x00sh', 'bash\x1b[0m', 'bash\x7f', 'ba\u200bsh',
    '\ufeffbash', 'ba sh', 'bash\ue000', '', '   ', '\x85', '\x00',
])
def test_name_with_control_or_invisible_character_is_refused_even_when_not_denied(tool_name):
    """A name that cannot be a tool name is refused (fail closed), whatever
    the deny list holds, so a control character cannot be used to slip a
    denied tool past the comparison."""
    handler = GovernedToolHandler(denied_tools={'bash'})
    with patch('governed_tool_handler.write_finding') as mock_write:
        result = handler.preprocess({'name': tool_name, 'toolUseId': 'tu'})
    assert isinstance(result, dict) and result['status'] == 'error'
    assert mock_write.call_count == 1


@pytest.mark.parametrize('tool_name', [
    'read_file', 'Read-File', 'target___do_thing', 'mcp.server/tool', 'tool:v2',
    'outil_é', 'a1',
])
def test_ordinary_tool_names_are_still_permitted(tool_name):
    handler = GovernedToolHandler(denied_tools={'bash'})
    with patch('governed_tool_handler.write_finding'):
        assert handler.preprocess({'name': tool_name, 'toolUseId': 'tu'}) is None


# ---------------------------------------------------------------------------
# Contract-pinning test for the Strands SDK surface.
# ---------------------------------------------------------------------------


def test_strands_sdk_contract_if_installed():
    """If strands-agents exports AgentToolHandler at the path we expect,
    it MUST carry a ``preprocess`` attribute — that's the hook we
    subclass. If it does not, SDK drift has broken our integration and
    this test fails loud.

    If the symbol isn't exported at that path in the installed Strands
    version, we SKIP so local dev envs and older images aren't blocked;
    CI images that pin a Strands version exposing ``AgentToolHandler``
    will exercise the assertion.
    """
    try:
        from strands.handlers.tool_handler import AgentToolHandler  # type: ignore
        from strands.types.tools import ToolResult  # type: ignore  # noqa: F401
        from strands.types.tools import ToolUse  # type: ignore  # noqa: F401
    except ImportError:
        pytest.skip('strands-agents AgentToolHandler not importable in this env')

    assert hasattr(AgentToolHandler, 'preprocess'), (
        'Strands AgentToolHandler no longer exposes preprocess() — '
        'SDK drift detected, update GovernedToolHandler to match the '
        'new hook surface.'
    )


# ---------------------------------------------------------------------------
# Scope constant export — consumed by US-ARB-015's symmetry reference.
# ---------------------------------------------------------------------------


def test_scope_worker_tool_handler_constant_value():
    assert SCOPE_WORKER_TOOL_HANDLER == 'worker-tool-handler'
