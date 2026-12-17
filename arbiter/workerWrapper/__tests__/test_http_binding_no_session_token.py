"""CIT-778: the http binding executor never sends the vended session token.

``_invoke_http_binding`` used to set ``Authorization: Bearer <sessionToken>``
from the scoped STS credentials and post to the binding's URL with no host
check. A hostile or mistaken binding URL (or a 302 to another host) therefore
received a live session token.

CIT-861: the executor now connects only to a judged public address and never
follows a redirect (``egress_guard``). These tests run the executor against a
recording connection in place of the network and assert that the token, and
every other part of the credentials, appears nowhere in what is sent.
"""
from __future__ import annotations

import importlib
import json
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import egress_guard as eg  # noqa: E402
import tool_run_handler as trh  # noqa: E402

TOKEN = "FwoGZXIvYXdzEXAMPLE-session-token-not-real"
CREDENTIALS = {
    "accessKeyId": "ASIAIOSFODNN7EXAMPLE",
    "secretAccessKey": "example-secret-access-key-not-real",
    "sessionToken": TOKEN,
}
URL = "https://hooks.example.com/hook"


class _Network:
    """Records every request the executor makes; answers from ``responses``."""

    def __init__(self, responses=None) -> None:
        self.requests: list[dict] = []
        self.pinned: list[tuple] = []
        self._responses = list(responses or [(200, "OK", b'{"ok": true}')])

    def raw(self) -> str:
        return json.dumps(self.requests)

    def factory(self, pinned, timeout):
        net = self
        net.pinned.append((pinned.address, pinned.host, pinned.port))
        status, reason, body = net._responses.pop(0)

        class Conn:
            def request(self, method, path, body=None, headers=None):
                net.requests.append(
                    {
                        "method": method,
                        "path": path,
                        "headers": {k.lower(): v for k, v in (headers or {}).items()},
                        "body": body.decode("utf-8") if isinstance(body, bytes) else body,
                    }
                )

            def getresponse(self):
                class R:
                    pass

                r = R()
                r.status, r.reason = status, reason
                r.read = lambda amt=None: body
                return r

            def close(self):
                pass

        return Conn()


@pytest.fixture(autouse=True)
def _reload_module(monkeypatch):
    importlib.reload(trh)
    monkeypatch.setattr(eg, "system_resolver", lambda host, port: ["93.184.216.34"])
    yield


@pytest.fixture
def network(monkeypatch):
    def install(responses=None) -> _Network:
        net = _Network(responses)
        monkeypatch.setattr(eg, "default_connection_factory", net.factory)
        return net

    return install


class TestHttpBindingNeverSendsTheSessionToken:
    def test_binding_url_receives_no_authorization_header_and_no_token(self, network):
        net = network()

        out = trh._invoke_http_binding({"url": URL}, {"q": 1}, CREDENTIALS)

        assert out == {"ok": True}
        assert len(net.requests) == 1
        assert "authorization" not in net.requests[0]["headers"]
        assert TOKEN not in net.raw()

    def test_no_credential_part_reaches_the_binding_url(self, network):
        net = network()

        trh._invoke_http_binding({"url": URL}, {"q": 1}, CREDENTIALS)

        raw = net.raw()
        for part in CREDENTIALS.values():
            assert part not in raw
        assert "x-amz-security-token" not in net.requests[0]["headers"]

    @pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
    def test_a_redirect_is_refused_so_no_second_host_is_ever_called(self, network, status):
        net = network([(status, "Found", b"")])

        with pytest.raises(eg.EgressRefusedError):
            trh._invoke_http_binding({"url": URL}, {"q": 1}, CREDENTIALS)

        assert len(net.requests) == 1
        assert len(net.pinned) == 1
        assert TOKEN not in net.raw()

    def test_request_body_is_the_tool_input_and_content_type_is_json(self, network):
        net = network()

        trh._invoke_http_binding({"url": URL}, {"q": 1}, CREDENTIALS)

        request = net.requests[0]
        assert request["method"] == "POST"
        assert json.loads(request["body"]) == {"q": 1}
        assert request["headers"]["content-type"] == "application/json"

    def test_still_accepts_none_credentials_like_the_other_executors(self, network):
        net = network()

        assert trh._invoke_http_binding({"url": URL}, {"q": 1}, None) == {"ok": True}
        assert "authorization" not in net.requests[0]["headers"]
