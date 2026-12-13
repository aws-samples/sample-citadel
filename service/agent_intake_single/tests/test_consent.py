"""Tests for the consent gate (tools/consent.py).

Contract:
- require_consent raises ConsentRequired when no record exists.
- require_consent succeeds and deletes (consumes) a valid record.
- require_consent raises ConsentRequired for an expired record.
- Consent for session A cannot be used by session B.
- Consent for action X cannot be used for action Y.
- Non-privileged actions pass through without checking.

Run with:
    PYTHONPATH=. ../../.venv/bin/python -m pytest tests/test_consent.py -q
from the service/agent_intake_single directory.
"""
import json
import os
import sys
import time
from unittest import mock

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import request_context

os.environ.setdefault("APPSYNC_GRAPHQL_URL", "https://test.example/graphql")
os.environ.setdefault("SESSION_MEMORY_TABLE", "test-session-memory")

from tools.consent import require_consent, consume_consent, ConsentRequired, PRIVILEGED_ACTIONS
from tools import consent as _consent_module


@pytest.fixture(autouse=True)
def _restore_real_consent(monkeypatch):
    """Override the conftest bypass — these tests need the REAL require_consent."""
    monkeypatch.setattr(_consent_module, "require_consent", require_consent)


@pytest.fixture
def mock_table(monkeypatch):
    """Provides a mock DynamoDB table with configurable get_item / delete_item."""
    table = mock.MagicMock()
    table.get_item.return_value = {}
    table.delete_item.return_value = {}

    from tools import consent
    monkeypatch.setenv("SESSION_MEMORY_TABLE", "test-session-memory")
    monkeypatch.setattr(consent, "_table", lambda: table)
    return table


class TestConsentRequired:
    """No consent record → refused."""

    def test_missing_record_raises(self, mock_table):
        mock_table.get_item.return_value = {}  # no Item key
        with pytest.raises(ConsentRequired, match="missing"):
            require_consent("sess-1", "activate_agents")

    def test_expired_record_raises(self, mock_table):
        mock_table.get_item.return_value = {
            "Item": {
                "p_key": "sess-1",
                "s_key": "consent#activate_agents",
                "ttl": int(time.time()) - 60,  # expired
            }
        }
        with pytest.raises(ConsentRequired, match="expired"):
            require_consent("sess-1", "activate_agents")


class TestConsentGranted:
    """Valid consent record → proceed and consume."""

    def test_valid_consent_proceeds(self, mock_table):
        mock_table.get_item.return_value = {
            "Item": {
                "p_key": "sess-1",
                "s_key": "consent#activate_agents",
                "ttl": int(time.time()) + 600,
                "grantedBy": "user-1",
            }
        }
        # Should not raise
        require_consent("sess-1", "activate_agents")

    def test_consent_is_consumed(self, mock_table):
        mock_table.get_item.return_value = {
            "Item": {
                "p_key": "sess-1",
                "s_key": "consent#activate_agents",
                "ttl": int(time.time()) + 600,
                "grantedBy": "user-1",
            }
        }
        handle = require_consent("sess-1", "activate_agents")
        # require_consent no longer deletes — call consume_consent
        mock_table.delete_item.assert_not_called()
        consume_consent(handle)
        mock_table.delete_item.assert_called_once_with(
            Key={"p_key": "sess-1", "s_key": "consent#activate_agents"},
            ConditionExpression="grantedBy = :u",
            ExpressionAttributeValues={":u": "user-1"},
        )

    def test_consent_is_single_use(self, mock_table):
        """After consumption, a second call fails."""
        valid_item = {
            "Item": {
                "p_key": "sess-1",
                "s_key": "consent#activate_agents",
                "ttl": int(time.time()) + 600,
                "grantedBy": "user-1",
            }
        }
        mock_table.get_item.return_value = valid_item

        handle = require_consent("sess-1", "activate_agents")  # first call: OK
        consume_consent(handle)  # consume the consent

        # Now the record is consumed (deleted); simulate empty response
        mock_table.get_item.return_value = {}
        with pytest.raises(ConsentRequired, match="missing"):
            require_consent("sess-1", "activate_agents")


class TestConsentIsolation:
    """Consent is scoped to session + action."""

    def test_consent_for_different_session_not_found(self, mock_table):
        """Consent written for sess-1 cannot be used by sess-2."""
        # The mock returns empty for sess-2's key
        mock_table.get_item.return_value = {}
        with pytest.raises(ConsentRequired, match="missing"):
            require_consent("sess-2", "activate_agents")

    def test_consent_for_different_action_not_found(self, mock_table):
        """Consent for activate_agents cannot satisfy create_agent_app."""
        mock_table.get_item.return_value = {}
        with pytest.raises(ConsentRequired, match="missing"):
            require_consent("sess-1", "create_agent_app")


class TestNonPrivilegedActions:
    """Actions not in ACTION_CATALOGUE are now rejected."""

    def test_non_privileged_action_rejected(self, mock_table):
        # Unknown actions raise ConsentRequired with unknown_action reason
        with pytest.raises(ConsentRequired, match="unknown_action"):
            require_consent("sess-1", "check_fabrication_status")
        mock_table.get_item.assert_not_called()


class TestAllPrivilegedActions:
    """Every privileged action is checked."""

    @pytest.mark.parametrize("action", sorted(PRIVILEGED_ACTIONS))
    def test_each_privileged_action_checked(self, action, mock_table):
        mock_table.get_item.return_value = {}
        with pytest.raises(ConsentRequired):
            require_consent("sess-1", action)


def _row(action, granted_by="user-1", ttl_offset=600, **extra):
    item = {
        "p_key": "sess-1",
        "s_key": f"consent#{action}",
        "ttl": int(time.time()) + ttl_offset,
    }
    if granted_by is not None:
        item["grantedBy"] = granted_by
    item.update(extra)
    return {"Item": item}


def _bind(user_id):
    request_context.bind_request({
        "session_id": "sess-1",
        "sessionAttributes": {"userId": user_id, "org": "org-1"},
    })


class TestConsentBoundToGrantor:
    """A consent row is redeemed and consumed only by the user who granted it."""

    @pytest.mark.parametrize("action", sorted(PRIVILEGED_ACTIONS))
    def test_other_user_cannot_redeem(self, action, mock_table):
        mock_table.get_item.return_value = _row(action, granted_by="architect-1")
        _bind("developer-1")
        with pytest.raises(ConsentRequired, match="other_user") as exc:
            require_consent("sess-1", action)
        assert exc.value.reason == "other_user"

    @pytest.mark.parametrize("action", sorted(PRIVILEGED_ACTIONS))
    def test_grantor_can_redeem(self, action, mock_table):
        mock_table.get_item.return_value = _row(action, granted_by="architect-1")
        _bind("architect-1")
        handle = require_consent("sess-1", action)
        assert handle.user_id == "architect-1"

    def test_row_without_grantor_is_refused(self, mock_table):
        mock_table.get_item.return_value = _row("activate_agents", granted_by=None)
        with pytest.raises(ConsentRequired, match="no_grantor"):
            require_consent("sess-1", "activate_agents")

    def test_row_with_empty_grantor_is_refused(self, mock_table):
        mock_table.get_item.return_value = _row("activate_agents", granted_by="")
        _bind("")
        with pytest.raises(ConsentRequired, match="no_grantor"):
            require_consent("sess-1", "activate_agents")

    def test_turn_without_user_is_refused(self, mock_table):
        mock_table.get_item.return_value = _row("activate_agents", granted_by="user-1")
        _bind("")
        with pytest.raises(ConsentRequired, match="no_grantor"):
            require_consent("sess-1", "activate_agents")

    def test_call_outside_request_scope_is_refused(self, mock_table):
        mock_table.get_item.return_value = _row("activate_agents", granted_by="user-1")
        request_context.clear()
        with pytest.raises(ConsentRequired, match="no_grantor"):
            require_consent("sess-1", "activate_agents")

    def test_expiry_is_reported_before_the_grantor_check(self, mock_table):
        mock_table.get_item.return_value = _row(
            "activate_agents", granted_by="architect-1", ttl_offset=-60,
        )
        _bind("developer-1")
        with pytest.raises(ConsentRequired, match="expired"):
            require_consent("sess-1", "activate_agents")

    def test_consume_by_another_user_is_a_refusal(self, mock_table):
        from botocore.exceptions import ClientError
        mock_table.get_item.return_value = _row("activate_agents", granted_by="architect-1")
        _bind("architect-1")
        handle = require_consent("sess-1", "activate_agents")
        mock_table.delete_item.side_effect = ClientError(
            {"Error": {"Code": "ConditionalCheckFailedException", "Message": "x"}},
            "DeleteItem",
        )
        with pytest.raises(ConsentRequired, match="other_user"):
            consume_consent(handle)

    def test_consume_other_error_stays_consume_failed(self, mock_table):
        mock_table.get_item.return_value = _row("activate_agents", granted_by="user-1")
        handle = require_consent("sess-1", "activate_agents")
        mock_table.delete_item.side_effect = RuntimeError("ddb down")
        with pytest.raises(ConsentRequired, match="consume_failed"):
            consume_consent(handle)

    def test_consume_sends_the_grantor_condition(self, mock_table):
        mock_table.get_item.return_value = _row("activate_agents", granted_by="user-1")
        handle = require_consent("sess-1", "activate_agents")
        consume_consent(handle)
        kwargs = mock_table.delete_item.call_args.kwargs
        assert kwargs["ConditionExpression"] == "grantedBy = :u"
        assert kwargs["ExpressionAttributeValues"] == {":u": "user-1"}

    def test_consume_with_a_handle_without_user_never_deletes(self, mock_table):
        from tools.consent import ConsentHandle
        with pytest.raises(ConsentRequired, match="no_grantor"):
            consume_consent(ConsentHandle(session_id="sess-1", action="activate_agents"))
        mock_table.delete_item.assert_not_called()
