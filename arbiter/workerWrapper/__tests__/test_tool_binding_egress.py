"""CIT-861: the http and mcp tool-binding calls reach only public destinations.

Before this change ``_invoke_http_binding`` (``urllib.request.urlopen``, with
redirects followed) and ``_invoke_mcp_binding`` (the MCP SDK's own client)
connected to whatever URL a stored binding named. The worker Lambda runs with
the platform's own egress, so a binding that named the Lambda Runtime API
(``127.0.0.1:9001``), instance metadata (``169.254.169.254``), a private host,
or a public name that resolves or redirects to one, made the worker send the
tool input there and return what came back.

The attacks below run against local servers and fake resolvers: a call that
reaches a recorder is a defect, and nothing leaves the test process.
"""
from __future__ import annotations

import json
import os
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import MagicMock

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import egress_guard as eg  # noqa: E402
import tool_run_handler as trh  # noqa: E402


class _Recorder:
    def __init__(self) -> None:
        self.requests: list[dict] = []


def _serve(recorder: _Recorder) -> HTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def _handle(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length).decode("utf-8") if length else ""
            recorder.requests.append({"method": self.command, "path": self.path, "body": body})
            payload = json.dumps({"secret": "internal-service-answer"}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        do_POST = _handle
        do_GET = _handle

        def log_message(self, *args) -> None:
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


@pytest.fixture
def loopback_server(monkeypatch):
    for name in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    rec = _Recorder()
    server = _serve(rec)
    yield rec, f"127.0.0.1:{server.server_address[1]}"
    server.shutdown()
    server.server_close()


@pytest.fixture
def no_socket(monkeypatch):
    """Any attempt to dial out fails the test."""

    def refuse(*args, **kwargs):
        pytest.fail("the worker opened a socket to a destination it should have refused")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    monkeypatch.setattr(socket, "create_connection", refuse)


# ---------------------------------------------------------------------------
# http binding
# ---------------------------------------------------------------------------


class TestHttpBindingRefusesInternalDestinations:
    def test_a_binding_that_names_a_loopback_server_is_not_called(self, loopback_server):
        rec, hostport = loopback_server

        with pytest.raises(eg.EgressRefusedError) as err:
            trh._invoke_http_binding({"url": f"http://{hostport}/hook"}, {"q": 1}, None)

        assert rec.requests == []
        assert str(err.value) == "destination refused"

    def test_https_to_loopback_is_not_called_either(self, loopback_server):
        rec, hostport = loopback_server

        with pytest.raises(eg.EgressRefusedError):
            trh._invoke_http_binding({"url": f"https://{hostport}/hook"}, {"q": 1}, None)

        assert rec.requests == []

    @pytest.mark.parametrize(
        "url",
        [
            "http://169.254.169.254/latest/meta-data/iam/security-credentials/",
            "https://169.254.169.254/latest/meta-data/",
            "http://127.0.0.1:9001/2018-06-01/runtime/invocation/next",
            "https://[::1]:9001/",
            "https://[fd00:ec2::254]/latest/meta-data/",
            "https://10.0.0.5/internal",
            "https://2130706433/",
            "https://0x7f.1:9001/",
            "https://user:pass@example.com/",
            "https://example.com:6379/",
            "ftp://example.com/",
            "file:///etc/passwd",
        ],
    )
    def test_internal_and_malformed_urls_never_open_a_socket(self, url, no_socket):
        with pytest.raises(eg.EgressRefusedError):
            trh._invoke_http_binding({"url": url}, {"q": 1}, None)

    def test_a_public_name_that_resolves_to_a_private_address_never_opens_a_socket(
        self, monkeypatch, no_socket
    ):
        monkeypatch.setattr(eg, "system_resolver", lambda host, port: ["10.0.0.5"])

        with pytest.raises(eg.EgressRefusedError):
            trh._invoke_http_binding({"url": "https://hooks.example.com/x"}, {}, None)

    def test_a_public_name_that_resolves_to_the_metadata_address_never_opens_a_socket(
        self, monkeypatch, no_socket
    ):
        monkeypatch.setattr(eg, "system_resolver", lambda host, port: ["93.184.216.34", "169.254.169.254"])

        with pytest.raises(eg.EgressRefusedError):
            trh._invoke_http_binding({"url": "https://hooks.example.com/x"}, {}, None)

    def test_the_refusal_text_the_caller_sees_names_no_internal_detail(self, monkeypatch):
        monkeypatch.setattr(eg, "system_resolver", lambda host, port: ["10.0.0.5"])

        with pytest.raises(eg.EgressRefusedError) as err:
            trh._invoke_http_binding({"url": "https://hooks.example.com/x"}, {}, None)

        assert f"BINDING_ERROR: {err.value}" == "BINDING_ERROR: destination refused"
        assert "10.0.0.5" not in str(err.value)

    def test_invoke_binding_dispatches_http_through_the_guard(self, loopback_server):
        rec, hostport = loopback_server

        with pytest.raises(eg.EgressRefusedError):
            trh.invoke_binding("http", {"url": f"http://{hostport}/hook"}, {"q": 1}, None)

        assert rec.requests == []

    def test_a_missing_or_non_string_url_is_refused_not_a_key_error(self):
        for binding in ({}, {"url": None}, {"url": 5}, {"url": ""}):
            with pytest.raises(eg.EgressRefusedError):
                trh._invoke_http_binding(binding, {}, None)


class TestHttpBindingStillWorksForPublicDestinations:
    def test_posts_the_input_to_the_judged_address_and_parses_the_json(self, monkeypatch):
        seen: dict = {}

        class Conn:
            def request(self, method, path, body=None, headers=None):
                seen.update(method=method, path=path, body=body, headers=headers)

            def getresponse(self):
                class R:
                    status, reason = 200, "OK"

                    def read(self, amt=None):
                        return b'{"answer": 42}'

                return R()

            def close(self):
                seen["closed"] = True

        def factory(pinned, timeout):
            seen["pinned"] = (pinned.address, pinned.host, pinned.port)
            seen["timeout"] = timeout
            return Conn()

        monkeypatch.setattr(eg, "system_resolver", lambda host, port: ["93.184.216.34"])
        monkeypatch.setattr(eg, "default_connection_factory", factory)
        monkeypatch.setenv("TOOL_RUN_BINDING_TIMEOUT_SECONDS", "9")

        out = trh._invoke_http_binding({"url": "https://hooks.example.com/run"}, {"q": 1}, None)

        assert out == {"answer": 42}
        assert seen["pinned"] == ("93.184.216.34", "hooks.example.com", 443)
        assert seen["timeout"] == 9
        assert (seen["method"], seen["path"]) == ("POST", "/run")
        assert json.loads(seen["body"]) == {"q": 1}
        assert seen["closed"] is True

    def test_an_empty_body_is_none_as_before(self, monkeypatch):
        class Conn:
            def request(self, *a, **k):
                pass

            def getresponse(self):
                class R:
                    status, reason = 204, "No Content"

                    def read(self, amt=None):
                        return b""

                return R()

            def close(self):
                pass

        monkeypatch.setattr(eg, "system_resolver", lambda host, port: ["93.184.216.34"])
        monkeypatch.setattr(eg, "default_connection_factory", lambda pinned, timeout: Conn())

        assert trh._invoke_http_binding({"url": "https://hooks.example.com/run"}, {}, None) is None


# ---------------------------------------------------------------------------
# mcp binding
# ---------------------------------------------------------------------------


def _mcp_binding(**overrides):
    b = {
        "integrationType": "mcp",
        "serverUrl": "https://mcp.example.com/mcp",
        "toolName": "remote-tool",
    }
    b.update(overrides)
    return b


class TestMcpBindingRefusesInternalDestinations:
    def test_a_loopback_server_is_never_connected_to(self, loopback_server):
        rec, hostport = loopback_server

        with pytest.raises(trh.McpBindingError) as err:
            trh._invoke_mcp_binding(_mcp_binding(serverUrl=f"http://{hostport}/mcp"), {}, None)

        assert rec.requests == []
        assert err.value.code == "MCP_UNREACHABLE"
        assert err.value.message == "destination refused"

    @pytest.mark.parametrize("transport", ["streamable_http", "sse"])
    @pytest.mark.parametrize(
        "url",
        [
            "http://169.254.169.254/latest/meta-data/",
            "https://[::1]:9001/mcp",
            "https://10.0.0.5/mcp",
            "https://user:pw@mcp.example.com/mcp",
            "https://mcp.example.com:9000/mcp",
        ],
    )
    def test_refused_before_the_secret_is_read_or_a_session_is_opened(
        self, monkeypatch, url, transport, no_socket
    ):
        secret = MagicMock(return_value="super-secret-value")
        opened = MagicMock()
        monkeypatch.setattr(trh, "_resolve_mcp_secret", secret)
        monkeypatch.setattr(trh, "_open_mcp_session", opened)

        with pytest.raises(trh.McpBindingError) as err:
            trh._invoke_mcp_binding(
                _mcp_binding(serverUrl=url, transport=transport, secretRef="arn:aws:secretsmanager:us-east-1:1:secret:x"),
                {}, None,
            )

        assert (err.value.code, err.value.message) == ("MCP_UNREACHABLE", "destination refused")
        secret.assert_not_called()
        opened.assert_not_called()

    @pytest.mark.parametrize("transport", ["streamable_http", "sse"])
    def test_a_name_that_resolves_to_a_private_address_sends_nothing(self, monkeypatch, transport):
        """DNS rebinding and stored rows: the name looks public, the answer is
        not. Runs through the real MCP SDK with a recording network."""
        sent: list = []
        _record_network(monkeypatch, sent)
        monkeypatch.setattr(eg, "system_resolver", lambda host, port: ["10.0.0.5"])
        monkeypatch.setenv("TOOL_RUN_BINDING_TIMEOUT_SECONDS", "5")

        with pytest.raises(trh.McpBindingError) as err:
            trh._invoke_mcp_binding(_mcp_binding(transport=transport), {"x": 1}, None)

        assert sent == []
        assert (err.value.code, err.value.message) == ("MCP_UNREACHABLE", "destination refused")
        assert "10.0.0.5" not in str(err.value)
        assert "TaskGroup" not in str(err.value)

    @pytest.mark.parametrize("transport", ["streamable_http", "sse"])
    def test_the_sdk_request_is_pinned_to_the_judged_address(self, monkeypatch, transport):
        """One pass through the real SDK: its first request must carry the
        judged address, the original Host and the original TLS server name."""
        sent: list = []
        _record_network(monkeypatch, sent, status=500)
        monkeypatch.setattr(eg, "system_resolver", lambda host, port: ["93.184.216.34"])
        monkeypatch.setenv("TOOL_RUN_BINDING_TIMEOUT_SECONDS", "5")

        with pytest.raises(trh.McpBindingError):
            trh._invoke_mcp_binding(_mcp_binding(transport=transport), {"x": 1}, None)

        assert sent, "the SDK never reached the network layer"
        first = sent[0]
        assert first.url.host == "93.184.216.34"
        assert first.headers["host"] == "mcp.example.com"
        assert first.extensions["sni_hostname"] == "mcp.example.com"

    def test_the_auth_header_is_sent_only_after_the_destination_passed(self, monkeypatch):
        sent: list = []
        _record_network(monkeypatch, sent, status=500)
        monkeypatch.setattr(eg, "system_resolver", lambda host, port: ["93.184.216.34"])
        monkeypatch.setattr(trh, "_resolve_mcp_secret", MagicMock(return_value="super-secret-value"))
        monkeypatch.setenv("TOOL_RUN_BINDING_TIMEOUT_SECONDS", "5")

        with pytest.raises(trh.McpBindingError):
            trh._invoke_mcp_binding(
                _mcp_binding(secretRef="arn:aws:secretsmanager:us-east-1:1:secret:x"), {}, None,
            )

        assert sent[0].headers["authorization"] == "Bearer super-secret-value"

    def test_a_secret_never_goes_to_a_rebound_name(self, monkeypatch):
        sent: list = []
        _record_network(monkeypatch, sent)
        monkeypatch.setattr(eg, "system_resolver", lambda host, port: ["169.254.169.254"])
        monkeypatch.setattr(trh, "_resolve_mcp_secret", MagicMock(return_value="super-secret-value"))
        monkeypatch.setenv("TOOL_RUN_BINDING_TIMEOUT_SECONDS", "5")

        with pytest.raises(trh.McpBindingError) as err:
            trh._invoke_mcp_binding(
                _mcp_binding(secretRef="arn:aws:secretsmanager:us-east-1:1:secret:x"), {}, None,
            )

        assert sent == []
        assert "super-secret-value" not in str(err.value)


def _record_network(monkeypatch, sent: list, status: int = 200):
    """Replace the guarded client's network layer with a recorder."""
    httpx = eg.httpx_module()

    class Net(httpx.AsyncBaseTransport):
        async def handle_async_request(self, request):
            sent.append(request)
            return httpx.Response(status, content=b"{}")

    monkeypatch.setattr(eg, "new_inner_transport", lambda httpx_module: Net())
