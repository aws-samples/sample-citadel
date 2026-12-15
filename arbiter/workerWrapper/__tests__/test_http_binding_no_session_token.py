"""CIT-778: the http binding executor never sends the vended session token.

``_invoke_http_binding`` used to set ``Authorization: Bearer <sessionToken>``
from the scoped STS credentials and post to the binding's URL with no host
check. A hostile or mistaken binding URL (or a 302 to another host) therefore
received a live session token. These tests perform the call against local
servers that record every request line and header, and assert the token
appears nowhere.
"""
from __future__ import annotations

import importlib
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import tool_run_handler as trh  # noqa: E402

TOKEN = "FwoGZXIvYXdzEXAMPLE-session-token-not-real"
CREDENTIALS = {
    "accessKeyId": "ASIAIOSFODNN7EXAMPLE",
    "secretAccessKey": "example-secret-access-key-not-real",
    "sessionToken": TOKEN,
}


class _Recorder:
    def __init__(self) -> None:
        self.requests: list[dict] = []

    def raw(self) -> str:
        return json.dumps(self.requests)


def _serve(recorder: _Recorder, redirect_to: str | None = None) -> HTTPServer:
    class Handler(BaseHTTPRequestHandler):
        def _handle(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length).decode("utf-8") if length else ""
            recorder.requests.append(
                {
                    "method": self.command,
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                    "body": body,
                }
            )
            if redirect_to:
                self.send_response(302)
                self.send_header("Location", redirect_to)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            payload = json.dumps({"ok": True}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        do_POST = _handle
        do_GET = _handle

        def log_message(self, *args) -> None:  # keep pytest output quiet
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


@pytest.fixture(autouse=True)
def _reload_module_and_bypass_proxies(monkeypatch):
    importlib.reload(trh)
    for name in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    monkeypatch.setenv("no_proxy", "127.0.0.1")
    yield


@pytest.fixture
def servers():
    started: list[HTTPServer] = []

    def start(recorder: _Recorder, redirect_to: str | None = None) -> str:
        server = _serve(recorder, redirect_to)
        started.append(server)
        return f"http://127.0.0.1:{server.server_address[1]}/hook"

    yield start
    for server in started:
        server.shutdown()
        server.server_close()


class TestHttpBindingNeverSendsTheSessionToken:
    def test_binding_url_receives_no_authorization_header_and_no_token(self, servers):
        rec = _Recorder()
        url = servers(rec)

        out = trh._invoke_http_binding({"url": url}, {"q": 1}, CREDENTIALS)

        assert out == {"ok": True}
        assert len(rec.requests) == 1
        assert "authorization" not in rec.requests[0]["headers"]
        assert TOKEN not in rec.raw()

    def test_no_credential_part_reaches_the_binding_url(self, servers):
        rec = _Recorder()
        url = servers(rec)

        trh._invoke_http_binding({"url": url}, {"q": 1}, CREDENTIALS)

        raw = rec.raw()
        for part in CREDENTIALS.values():
            assert part not in raw
        assert "x-amz-security-token" not in rec.requests[0]["headers"]

    def test_redirect_to_a_second_host_carries_no_token(self, servers):
        second = _Recorder()
        second_url = servers(second)
        first = _Recorder()
        first_url = servers(first, redirect_to=second_url)

        try:
            trh._invoke_http_binding({"url": first_url}, {"q": 1}, CREDENTIALS)
        except Exception:
            # Whether the redirect is followed is not under test here; what
            # either server saw is.
            pass

        assert TOKEN not in first.raw()
        assert TOKEN not in second.raw()
        for rec in (first, second):
            for request in rec.requests:
                assert "authorization" not in request["headers"]

    def test_request_body_is_the_tool_input_and_content_type_is_json(self, servers):
        rec = _Recorder()
        url = servers(rec)

        trh._invoke_http_binding({"url": url}, {"q": 1}, CREDENTIALS)

        request = rec.requests[0]
        assert request["method"] == "POST"
        assert json.loads(request["body"]) == {"q": 1}
        assert request["headers"]["content-type"] == "application/json"

    def test_still_accepts_none_credentials_like_the_other_executors(self, servers):
        rec = _Recorder()
        url = servers(rec)

        assert trh._invoke_http_binding({"url": url}, {"q": 1}, None) == {"ok": True}
        assert "authorization" not in rec.requests[0]["headers"]
