"""CIT-665: ``load_config_from_dynamodb`` must read every page of the tools table.

Before the fix a single ``table.scan()`` page (at most 1 MB) was read, so once
the shared tools table outgrew one page, an organisation's active tools on
page two or later silently vanished from the fabricator's catalogue. The scan
now goes through the bounded shared paginator
(``common.dynamo_pagination.paginate_pages``). The table has no organisation
index, so the scan stays; organisation scoping still runs on every page's rows.
"""
from __future__ import annotations

import importlib
import json
import os
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("TOOL_CONFIG_TABLE", "fake-table")


def _fresh_tools_config():
    sys.modules.pop("tools_config", None)
    return importlib.import_module("tools_config")


def _row(tool_id: str, org_id: str, state: str = "active") -> dict:
    return {
        "toolId": tool_id,
        "orgId": org_id,
        "state": state,
        "config": json.dumps({
            "name": f"name-{tool_id}",
            "description": "ok",
            "schema": {"type": "object"},
        }),
    }


def _page(rows, last_key=None) -> dict:
    page = {"Items": rows}
    if last_key is not None:
        page["LastEvaluatedKey"] = last_key
    return page


def _load(tc, pages, org_id="org-a"):
    mock_table = MagicMock()
    mock_table.scan.side_effect = pages
    mock_resource = MagicMock()
    mock_resource.Table.return_value = mock_table
    with patch.object(tc, "_get_dynamodb", return_value=mock_resource), \
         patch.object(tc, "CONFIG_TABLE", "fake-tool-table"), \
         patch.object(tc, "_emit_sparse_metric"):
        result = tc.load_config_from_dynamodb(org_id=org_id)
    return result, mock_table


def _names(result) -> set[str]:
    return {t["name"] for t in result["tools"]}


class TestToolsScanPagination:
    def test_two_pages_return_every_item(self):
        tc = _fresh_tools_config()
        pages = [
            _page([_row("t1", "org-a"), _row("t2", "org-a")], {"toolId": "t2"}),
            _page([_row("t3", "org-a")]),
        ]
        result, table = _load(tc, pages)
        assert _names(result) == {"name-t1", "name-t2", "name-t3"}
        assert table.scan.call_count == 2

    def test_three_pages_return_every_item(self):
        tc = _fresh_tools_config()
        pages = [
            _page([_row("t1", "org-a")], {"toolId": "t1"}),
            _page([_row("t2", "org-a")], {"toolId": "t2"}),
            _page([_row("t3", "org-a")]),
        ]
        result, table = _load(tc, pages)
        assert _names(result) == {"name-t1", "name-t2", "name-t3"}
        assert table.scan.call_count == 3

    def test_each_page_resumes_from_previous_last_evaluated_key(self):
        tc = _fresh_tools_config()
        pages = [
            _page([_row("t1", "org-a")], {"toolId": "t1"}),
            _page([_row("t2", "org-a")], {"toolId": "t2"}),
            _page([_row("t3", "org-a")]),
        ]
        _, table = _load(tc, pages)
        calls = table.scan.call_args_list
        assert "ExclusiveStartKey" not in calls[0].kwargs
        assert calls[1].kwargs["ExclusiveStartKey"] == {"toolId": "t1"}
        assert calls[2].kwargs["ExclusiveStartKey"] == {"toolId": "t2"}

    def test_scan_arguments_other_than_start_key_are_identical_on_every_page(self):
        tc = _fresh_tools_config()
        pages = [
            _page([_row("t1", "org-a")], {"toolId": "t1"}),
            _page([_row("t2", "org-a")], {"toolId": "t2"}),
            _page([_row("t3", "org-a")]),
        ]
        _, table = _load(tc, pages)
        rest = [
            {k: v for k, v in c.kwargs.items() if k != "ExclusiveStartKey"}
            for c in table.scan.call_args_list
        ]
        assert rest[0] == rest[1] == rest[2]

    def test_org_scoping_applies_to_rows_from_every_page(self):
        tc = _fresh_tools_config()
        pages = [
            _page([_row("t1", "org-a"), _row("x1", "org-b")], {"toolId": "x1"}),
            _page([_row("x2", "org-b")], {"toolId": "x2"}),
            _page([_row("t2", "org-a"), _row("s1", "")]),
        ]
        result, _ = _load(tc, pages)
        assert _names(result) == {"name-t1", "name-t2"}

    def test_state_filter_applies_to_rows_from_every_page(self):
        tc = _fresh_tools_config()
        pages = [
            _page([_row("t1", "org-a", "inactive")], {"toolId": "t1"}),
            _page([_row("t2", "org-a", "active")]),
        ]
        result, _ = _load(tc, pages)
        assert _names(result) == {"name-t2"}

    def test_org_with_tools_only_on_a_later_page_is_not_missed(self):
        tc = _fresh_tools_config()
        pages = [
            _page([_row("x1", "org-b")], {"toolId": "x1"}),
            _page([_row("t1", "org-a")]),
        ]
        result, _ = _load(tc, pages)
        assert _names(result) == {"name-t1"}

    def test_empty_table_returns_no_tools(self):
        tc = _fresh_tools_config()
        result, table = _load(tc, [_page([])])
        assert result == {"tools": []}
        assert table.scan.call_count == 1

    def test_empty_first_page_with_key_still_reads_following_pages(self):
        tc = _fresh_tools_config()
        pages = [
            _page([], {"toolId": "x"}),
            _page([_row("t1", "org-a")]),
        ]
        result, _ = _load(tc, pages)
        assert _names(result) == {"name-t1"}

    def test_error_on_first_page_propagates(self):
        tc = _fresh_tools_config()
        with pytest.raises(RuntimeError, match="boom-first"):
            _load(tc, [RuntimeError("boom-first")])

    def test_error_on_later_page_propagates_instead_of_returning_partial_tools(self):
        tc = _fresh_tools_config()
        pages = [
            _page([_row("t1", "org-a")], {"toolId": "t1"}),
            RuntimeError("boom-later"),
        ]
        with pytest.raises(RuntimeError, match="boom-later"):
            _load(tc, pages)

    def test_unbounded_pagination_raises_instead_of_returning_partial_tools(self):
        from common.dynamo_pagination import PaginationPageCapExceeded

        tc = _fresh_tools_config()
        mock_table = MagicMock()
        mock_table.scan.return_value = _page([], {"toolId": "again"})
        mock_resource = MagicMock()
        mock_resource.Table.return_value = mock_table
        with patch.object(tc, "_get_dynamodb", return_value=mock_resource), \
             patch.object(tc, "CONFIG_TABLE", "fake-tool-table"), \
             patch.object(tc, "_TOOLS_MAX_PAGES", 3):
            with pytest.raises(PaginationPageCapExceeded):
                tc.load_config_from_dynamodb(org_id="org-a")
        assert mock_table.scan.call_count == 3
