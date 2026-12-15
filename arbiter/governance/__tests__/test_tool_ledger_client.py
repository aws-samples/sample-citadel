"""CIT-834: the ledger transport of the agent child.

``CITADEL_LEDGER_BROKER_URL`` is the whole switch. Set, every ledger step
(reserve, get, finalize, release) is one SigV4-signed request to the broker and
the table is never touched; unset, the module uses the table as before. A value
that is set but unusable is a ledger error, never a fallback to the table.
"""
from __future__ import annotations

import http.server
import json
import os
import sys
import threading

import pytest

_ARBITER = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
if _ARBITER not in sys.path:
    sys.path.append(_ARBITER)

from governance import tool_execution_ledger as tel  # noqa: E402
from governance import tool_ledger_client as client  # noqa: E402

URL = "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-west-2.on.aws/"
PK = "org-a#exec-1"
SK = "n1#0#t#" + "a" * 64


class _Response:
    def __init__(self, status=200, body=None, raw=None):
        self.status_code = status
        self._raw = raw if raw is not None else json.dumps(body if body is not None else {}).encode()
        self.sent = False


@pytest.fixture
def child(monkeypatch):
    monkeypatch.setenv("CITADEL_LEDGER_BROKER_URL", URL)
    monkeypatch.setenv("CITADEL_EXECUTION_ID", "exec-1")
    monkeypatch.setenv("CITADEL_NODE_ID", "n1")
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "ASIACHILDSESSION")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "secret")
    monkeypatch.setenv("AWS_SESSION_TOKEN", "token")
    monkeypatch.setenv("AWS_DEFAULT_REGION", "us-west-2")
    monkeypatch.delenv("AWS_PROFILE", raising=False)
    monkeypatch.delenv("TOOL_EXECUTION_LEDGER_TABLE", raising=False)
    calls = []
    answers = []

    def fake_send(url, body, headers):
        calls.append({"url": url, "body": json.loads(body), "headers": dict(headers)})
        answer = answers.pop(0) if answers else _Response(200, {})
        answer.sent = True
        return answer.status_code, answer._raw

    monkeypatch.setattr(client, "_send", fake_send)

    def no_table():
        raise AssertionError("the child touched the ledger table")

    monkeypatch.setattr(tel, "_get_dynamodb_resource", no_table)
    return type("Child", (), {"calls": calls, "answers": answers})


class TestSwitch:
    def test_unset_means_the_table(self, monkeypatch):
        monkeypatch.delenv("CITADEL_LEDGER_BROKER_URL", raising=False)
        assert tel._remote() is None

    def test_empty_means_the_table(self, monkeypatch):
        monkeypatch.setenv("CITADEL_LEDGER_BROKER_URL", "")
        assert tel._remote() is None

    def test_set_means_the_broker(self, child):
        assert tel._remote() is client

    @pytest.mark.parametrize("value", [
        "http://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-west-2.on.aws/",
        "https://example.com/",
        "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-west-2.on.aws/x",
        "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.us-west-2.on.aws.evil.com/",
        "not a url",
    ])
    def test_a_value_that_is_not_a_function_url_is_a_ledger_error_not_a_fallback(self, child, value, monkeypatch):
        monkeypatch.setenv("CITADEL_LEDGER_BROKER_URL", value)
        with pytest.raises(tel.LedgerError, match="not a usable function URL"):
            tel.get(PK, SK)
        assert child.calls == []


class TestRequest:
    def test_the_call_is_signed_with_the_session_for_the_lambda_service(self, child):
        child.answers.append(_Response(200, {"row": None}))
        assert tel.get(PK, SK) is None
        sent = child.calls[0]
        auth = sent["headers"]["Authorization"]
        assert auth.startswith("AWS4-HMAC-SHA256 Credential=ASIACHILDSESSION/")
        assert "/us-west-2/lambda/aws4_request" in auth
        assert sent["headers"]["X-Amz-Security-Token"] == "token"
        assert sent["url"] == URL

    def test_the_body_carries_the_run_and_the_key_but_no_partition_key_or_identity(self, child):
        tel.get(PK, SK)
        assert child.calls[0]["body"] == {
            "op": "get", "executionId": "exec-1", "nodeId": "n1", "sk": SK,
        }

    def test_no_session_credentials_is_a_ledger_error(self, child, monkeypatch):
        for name in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"):
            monkeypatch.delenv(name)
        monkeypatch.setenv("AWS_SHARED_CREDENTIALS_FILE", os.devnull)
        monkeypatch.setenv("AWS_CONFIG_FILE", os.devnull)
        monkeypatch.setenv("AWS_EC2_METADATA_DISABLED", "true")
        with pytest.raises(tel.LedgerError, match="no session credentials"):
            tel.get(PK, SK)
        assert child.calls == []

    def test_the_run_ids_are_needed_for_a_step_without_them_in_its_arguments(self, child, monkeypatch):
        monkeypatch.delenv("CITADEL_NODE_ID")
        with pytest.raises(tel.LedgerError, match="execution and node ids"):
            tel.release(PK, SK)
        assert child.calls == []


class TestSteps:
    def test_reserve_maps_the_outcome_and_the_row(self, child):
        child.answers.append(_Response(200, {"outcome": "hit_completed", "reclaimed": False,
                                             "row": {"status": "completed", "result": "{\"a\":1}"}}))
        out = tel.reserve(PK, SK, tool_name="t", dispatch_generation=3,
                          execution_id="exec-1", node_id="n1")
        assert out.outcome == tel.ReserveOutcome.HIT_COMPLETED
        assert tel._recorded_result(out.row, PK) == {"a": 1}
        assert child.calls[0]["body"] == {
            "op": "reserve", "executionId": "exec-1", "nodeId": "n1", "sk": SK, "generation": 3}

    def test_reserve_is_never_unfenced(self, child):
        with pytest.raises(tel.LedgerError, match="dispatch generation"):
            tel.reserve(PK, SK, tool_name="t", dispatch_generation=None,
                        execution_id="exec-1", node_id="n1")
        assert child.calls == []

    def test_reserve_unknown_outcome_is_a_ledger_error(self, child):
        child.answers.append(_Response(200, {"outcome": "maybe"}))
        with pytest.raises(tel.LedgerError, match="unknown outcome"):
            tel.reserve(PK, SK, tool_name="t", dispatch_generation=1,
                        execution_id="exec-1", node_id="n1")

    def test_a_409_stale_worker_is_the_ledgers_own_fence_error(self, child):
        child.answers.append(_Response(409, {"error": "stale_worker"}))
        with pytest.raises(tel.StaleWorkerFencedError):
            tel.reserve(PK, SK, tool_name="t", dispatch_generation=1,
                        execution_id="exec-1", node_id="n1")

    def test_finalize_success_sends_the_result(self, child):
        tel.finalize_success(PK, SK, result={"markerId": "m"})
        assert child.calls[0]["body"]["result"] == {"markerId": "m"}
        assert child.calls[0]["body"]["op"] == "finalize_success"

    def test_finalize_failure_sends_its_flags(self, child):
        tel.finalize_failure(PK, SK, error_type="E", retryable=False, outcome_indeterminate=True)
        body = child.calls[0]["body"]
        assert (body["op"], body["errorType"], body["retryable"], body["outcomeIndeterminate"]) == (
            "finalize_failure", "E", False, True)

    def test_release_is_one_call(self, child):
        tel.release(PK, SK)
        assert [c["body"]["op"] for c in child.calls] == ["release"]

    def test_wait_for_terminal_polls_through_the_broker(self, child):
        child.answers.extend([
            _Response(200, {"row": {"status": "in_flight"}}),
            _Response(200, {"row": {"status": "completed", "result": "1"}}),
        ])
        row = tel.wait_for_terminal(PK, SK, timeout=5, interval=0, sleep=lambda _s: None)
        assert row["status"] == "completed"
        assert [c["body"]["op"] for c in child.calls] == ["get", "get"]


class TestFailClosed:
    @pytest.mark.parametrize("status,body", [
        (403, {"error": "forbidden"}),
        (400, {"error": "invalid_request"}),
        (502, {"error": "ledger_error"}),
        (500, {"error": "internal"}),
        (409, {"error": "other"}),
        (429, None),
    ])
    def test_a_refusal_is_a_ledger_error_with_its_code(self, child, status, body):
        child.answers.append(_Response(status, body))
        with pytest.raises(tel.LedgerError) as err:
            tel.get(PK, SK)
        assert not isinstance(err.value, tel.StaleWorkerFencedError)
        assert str(status) in str(err.value)

    @pytest.mark.parametrize("raw", [b"not json", b"[]", b"7"])
    def test_an_unreadable_answer_is_a_ledger_error(self, child, raw):
        child.answers.append(_Response(200, raw=raw))
        with pytest.raises(tel.LedgerError):
            tel.get(PK, SK)

    def test_a_malformed_row_is_a_ledger_error(self, child):
        child.answers.append(_Response(200, {"row": "x"}))
        with pytest.raises(tel.LedgerError, match="malformed row"):
            tel.get(PK, SK)

    def test_a_transport_failure_is_a_ledger_error_without_its_text(self, child, monkeypatch):
        def boom(*_a, **_k):
            raise ConnectionError("connect to secret-host failed")

        monkeypatch.setattr(client, "_send", boom)
        with pytest.raises(tel.LedgerError) as err:
            tel.get(PK, SK)
        assert "secret-host" not in str(err.value)

    def test_a_result_that_is_not_json_is_a_ledger_error_before_any_call(self, child):
        class Odd:
            def __repr__(self):
                raise ValueError("no repr")

            __str__ = __repr__

        with pytest.raises(tel.LedgerError):
            tel.finalize_success(PK, SK, result={"x": Odd()})
        assert child.calls == []


class _Handler(http.server.BaseHTTPRequestHandler):
    seen: list = []

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length)
        _Handler.seen.append({"path": self.path, "headers": dict(self.headers), "body": body})
        route = self.path
        if route == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/ok")
            self.end_headers()
            return
        if route == "/forbidden":
            payload = b'{"error":"forbidden"}'
            self.send_response(403)
        elif route == "/big":
            payload = b"x" * 200
            self.send_response(200)
        else:
            payload = b'{"row":null}'
            self.send_response(200)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *_a):
        pass


@pytest.fixture
def server():
    httpd = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    _Handler.seen = []
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_address[1]}"
    finally:
        httpd.shutdown()
        httpd.server_close()


class TestTransport:
    def test_a_post_carries_the_body_and_the_signed_headers(self, server):
        status, raw = client._send(server + "/ok", b'{"op":"get"}', {"Authorization": "AWS4 x", "Content-Type": "application/json"})
        assert (status, raw) == (200, b'{"row":null}')
        sent = _Handler.seen[0]
        assert sent["body"] == b'{"op":"get"}'
        assert sent["headers"]["Authorization"] == "AWS4 x"

    def test_an_error_status_is_returned_with_its_body(self, server):
        assert client._send(server + "/forbidden", b"{}", {}) == (403, b'{"error":"forbidden"}')

    def test_a_redirect_is_not_followed(self, server):
        status, _ = client._send(server + "/redirect", b"{}", {})
        assert status == 302
        assert [r["path"] for r in _Handler.seen] == ["/redirect"]

    def test_an_answer_over_the_limit_is_a_ledger_error(self, server, monkeypatch):
        monkeypatch.setattr(client, "_MAX_RESPONSE_BYTES", 100)
        with pytest.raises(tel.LedgerError, match="too large"):
            client._send(server + "/big", b"{}", {})

    def test_a_proxy_in_the_environment_is_ignored(self, server, monkeypatch):
        monkeypatch.setenv("HTTP_PROXY", "http://127.0.0.1:9")
        monkeypatch.setenv("http_proxy", "http://127.0.0.1:9")
        assert client._send(server + "/ok", b"{}", {})[0] == 200

    def test_the_module_needs_no_http_client_outside_the_standard_library(self):
        source = open(client.__file__).read()
        assert "import requests" not in source and "import httpx" not in source
