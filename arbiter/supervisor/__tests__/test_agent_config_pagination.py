"""CIT-480: ``load_config_from_dynamodb`` must read every page of the shared
agents table before filtering by organisation.

Before the fix a single ``table.scan()`` page (at most 1 MB) was read and the
organisation filter ran afterwards, so once the shared catalogue outgrew one
page, an organisation's active agents on page two or later silently vanished
from the supervisor's tool list. The scan now goes through the bounded shared
paginator (``common.dynamo_pagination.paginate_pages``). No organisation index
exists on the agents table, so a scan is still required.
"""
from __future__ import annotations

import importlib
import json
import os
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("AGENT_CONFIG_TABLE", "fake-table")
os.environ.setdefault("APPS_TABLE", "fake-apps-table")


def _fresh_agent_config():
    sys.modules.pop("agent_config", None)
    return importlib.import_module("agent_config")


def _row(agent_id: str, org_id: str, state: str = "active") -> dict:
    return {
        "agentId": agent_id,
        "orgId": org_id,
        "state": state,
        "config": {
            "name": f"name-{agent_id}",
            "description": "ok",
            "schema": {"type": "object"},
        },
    }


def _load(ac, pages, org_id="org-a"):
    mock_table = MagicMock()
    mock_table.scan.side_effect = pages
    mock_resource = MagicMock()
    mock_resource.Table.return_value = mock_table
    with patch.object(ac, "dynamodb", mock_resource):
        result = ac.load_config_from_dynamodb(org_id=org_id)
    return result, mock_table


def _page_log(out: str) -> dict:
    for raw in out.splitlines():
        raw = raw.strip()
        if not raw.startswith("{"):
            continue
        try:
            entry = json.loads(raw)
        except ValueError:
            continue
        if entry.get("action") == "agent_catalogue_pages_read":
            return entry
    raise AssertionError("no agent_catalogue_pages_read log line")


class TestLoadConfigPagination:
    def test_agent_on_a_later_page_is_loaded(self):
        ac = _fresh_agent_config()
        pages = [
            {
                "Items": [_row("a1", "org-a")],
                "LastEvaluatedKey": {"agentId": "a1"},
            },
            {"Items": [_row("a2", "org-a")]},
        ]

        result, table = _load(ac, pages)

        assert sorted(a["agentId"] for a in result["agents"]) == ["a1", "a2"]
        assert table.scan.call_count == 2

    def test_last_evaluated_key_is_threaded_as_exclusive_start_key(self):
        ac = _fresh_agent_config()
        key = {"agentId": "a1"}
        pages = [
            {"Items": [_row("a1", "org-a")], "LastEvaluatedKey": key},
            {"Items": []},
        ]

        _, table = _load(ac, pages)

        assert "ExclusiveStartKey" not in table.scan.call_args_list[0].kwargs
        assert table.scan.call_args_list[1].kwargs["ExclusiveStartKey"] == key

    def test_organisation_filter_still_applies_across_pages(self):
        ac = _fresh_agent_config()
        pages = [
            {"Items": [_row("b1", "org-b")], "LastEvaluatedKey": {"agentId": "b1"}},
            {"Items": [_row("a1", "org-a"), _row("b2", "org-b")]},
        ]

        result, _ = _load(ac, pages, org_id="org-a")

        assert [a["agentId"] for a in result["agents"]] == ["a1"]

    def test_inactive_rows_on_later_pages_are_still_skipped(self):
        ac = _fresh_agent_config()
        pages = [
            {"Items": [_row("a1", "org-a")], "LastEvaluatedKey": {"agentId": "a1"}},
            {"Items": [_row("a2", "org-a", state="inactive")]},
        ]

        result, _ = _load(ac, pages)

        assert [a["agentId"] for a in result["agents"]] == ["a1"]

    def test_without_org_id_every_page_is_returned(self):
        ac = _fresh_agent_config()
        pages = [
            {"Items": [_row("a1", "org-a")], "LastEvaluatedKey": {"agentId": "a1"}},
            {"Items": [_row("b1", "org-b")]},
        ]

        result, _ = _load(ac, pages, org_id=None)

        assert sorted(a["agentId"] for a in result["agents"]) == ["a1", "b1"]

    def test_page_count_is_logged_without_agent_content(self, capsys):
        ac = _fresh_agent_config()
        pages = [
            {"Items": [_row("a1", "org-a")], "LastEvaluatedKey": {"agentId": "a1"}},
            {"Items": [_row("a2", "org-a")], "LastEvaluatedKey": {"agentId": "a2"}},
            {"Items": [_row("a3", "org-a")]},
        ]

        _load(ac, pages)

        out = capsys.readouterr().out
        entry = _page_log(out)
        assert entry["pages"] == 3
        assert entry["itemsRead"] == 3
        assert "name-a1" not in json.dumps(entry)

    def test_single_page_reports_one_page(self, capsys):
        ac = _fresh_agent_config()

        _load(ac, [{"Items": [_row("a1", "org-a")]}])

        assert _page_log(capsys.readouterr().out)["pages"] == 1

    def test_page_cap_fails_loudly_instead_of_returning_a_partial_catalogue(self):
        ac = _fresh_agent_config()
        endless = {
            "Items": [_row("a1", "org-a")],
            "LastEvaluatedKey": {"agentId": "a1"},
        }
        mock_table = MagicMock()
        mock_table.scan.return_value = endless
        mock_resource = MagicMock()
        mock_resource.Table.return_value = mock_table

        with patch.object(ac, "dynamodb", mock_resource), patch.object(
            ac, "_CATALOGUE_MAX_PAGES", 3
        ):
            with pytest.raises(Exception, match="page cap"):
                ac.load_config_from_dynamodb(org_id="org-a")

        assert mock_table.scan.call_count == 3
