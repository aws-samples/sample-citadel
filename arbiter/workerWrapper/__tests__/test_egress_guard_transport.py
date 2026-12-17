"""CIT-861: the guarded httpx client that the MCP binding connects through.

The MCP SDK opens its own HTTP requests (the POSTs, the SSE stream, the message
endpoint an SSE server announces). Every one of them goes through the guarded
transport, which judges the host of THAT request, resolves it once, and sends it
to the judged address with the name kept for the Host header and the TLS
server name. The tests run against the httpx flavour the installed ``mcp``
package uses (``httpx`` for mcp 1.x, ``httpx2`` for the pinned mcp 2.x).
"""
from __future__ import annotations

import asyncio
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import egress_guard as eg  # noqa: E402

httpx = eg.httpx_module()


class _Inner(httpx.AsyncBaseTransport):
    """Stands in for the network: records what the guard let through."""

    def __init__(self, status: int = 200, headers: dict | None = None):
        self.requests: list = []
        self._status = status
        self._headers = headers or {}

    async def handle_async_request(self, request):
        self.requests.append(request)
        return httpx.Response(self._status, headers=self._headers, content=b"{}")


def _answers(*addresses: str, calls: list | None = None):
    def resolve(host: str, port: int) -> list[str]:
        if calls is not None:
            calls.append((host, port))
        return list(addresses)

    return resolve


def _client(inner, resolver, **kwargs):
    factory = eg.guarded_client_factory(resolver=resolver, inner_transport=inner)
    return factory(**kwargs)


async def _post(client, url, **kwargs):
    async with client:
        return await client.post(url, content=b"{}", **kwargs)


class TestPinning:
    def test_the_request_goes_to_the_judged_address_with_the_name_kept(self):
        inner = _Inner()
        client = _client(inner, _answers("93.184.216.34"))

        resp = asyncio.run(_post(client, "https://mcp.example.com/mcp?x=1"))

        assert resp.status_code == 200
        (req,) = inner.requests
        assert req.url.host == "93.184.216.34"
        assert req.url.path == "/mcp" and req.url.query == b"x=1"
        assert req.headers["host"] == "mcp.example.com"
        assert req.extensions["sni_hostname"] == "mcp.example.com"

    def test_an_ipv6_answer_is_pinned_and_the_host_header_keeps_the_name(self):
        inner = _Inner()
        client = _client(inner, _answers("2606:4700:4700::1111"))

        asyncio.run(_post(client, "https://mcp.example.com/mcp"))

        (req,) = inner.requests
        assert req.url.host == "2606:4700:4700::1111"
        assert req.headers["host"] == "mcp.example.com"

    def test_a_non_default_allowed_port_is_kept_in_the_host_header(self):
        inner = _Inner()
        client = _client(inner, _answers("93.184.216.34"))

        asyncio.run(_post(client, "https://mcp.example.com:8443/mcp"))

        (req,) = inner.requests
        assert req.url.port == 8443
        assert req.headers["host"] == "mcp.example.com:8443"

    def test_the_name_is_resolved_once_per_request(self):
        calls: list = []
        inner = _Inner()
        client = _client(inner, _answers("93.184.216.34", calls=calls))

        asyncio.run(_post(client, "https://mcp.example.com/mcp"))

        assert calls == [("mcp.example.com", 443)]

    def test_the_auth_header_reaches_a_validated_destination(self):
        inner = _Inner()
        client = _client(
            inner, _answers("93.184.216.34"),
            headers={"Authorization": "Bearer s3cret"},
        )

        asyncio.run(_post(client, "https://mcp.example.com/mcp"))

        assert inner.requests[0].headers["authorization"] == "Bearer s3cret"


class TestRefusals:
    @pytest.mark.parametrize(
        "url",
        [
            "http://mcp.example.com/mcp",
            "https://mcp.example.com:22/mcp",
            "https://mcp.example.com:9000/mcp",
            "https://user:pw@mcp.example.com/mcp",
            "https://127.0.0.1/mcp",
            "https://[::1]/mcp",
            "https://169.254.169.254/latest/meta-data/",
            "https://10.0.0.5/mcp",
            "https://2130706433/mcp",
        ],
    )
    def test_a_refused_url_never_reaches_the_network(self, url):
        inner = _Inner()
        client = _client(inner, _answers("93.184.216.34"))

        with pytest.raises(eg.EgressRefusedError):
            asyncio.run(_post(client, url))

        assert inner.requests == []

    @pytest.mark.parametrize("answer", ["127.0.0.1", "10.0.0.5", "169.254.169.254", "fe80::1", "::ffff:10.0.0.5"])
    def test_a_name_that_resolves_to_a_denied_address_never_reaches_the_network(self, answer):
        inner = _Inner()
        client = _client(inner, _answers(answer))

        with pytest.raises(eg.EgressRefusedError) as err:
            asyncio.run(_post(client, "https://rebind.example.com/mcp"))

        assert inner.requests == []
        assert str(err.value) == "destination refused"

    def test_every_request_is_judged_not_only_the_first(self):
        """An SSE server announces a message endpoint; if it names another
        host the POST to it is judged on its own."""
        inner = _Inner()
        resolver = {"mcp.example.com": ["93.184.216.34"], "other.example.com": ["10.1.1.1"]}
        client = _client(inner, lambda host, port: resolver[host])

        async def run():
            async with client:
                await client.post("https://mcp.example.com/mcp", content=b"{}")
                with pytest.raises(eg.EgressRefusedError):
                    await client.post("https://other.example.com/messages", content=b"{}")

        asyncio.run(run())
        assert len(inner.requests) == 1

    def test_a_refusal_is_recorded_for_the_caller(self):
        inner = _Inner()
        client = _client(inner, _answers("10.0.0.5"))
        log = eg.RefusalLog()
        token = eg.refusal_log.set(log)
        try:
            with pytest.raises(eg.EgressRefusedError):
                asyncio.run(_post(client, "https://rebind.example.com/mcp"))
        finally:
            eg.refusal_log.reset(token)

        assert log.refused is True
        assert "10.0.0.5" in log.reasons[0]


class TestClientConfiguration:
    def test_redirects_are_not_followed_by_the_client(self):
        inner = _Inner(status=302, headers={"location": "https://169.254.169.254/x"})
        client = _client(inner, _answers("93.184.216.34"))

        assert client.follow_redirects is False
        resp = asyncio.run(_post(client, "https://mcp.example.com/mcp"))

        assert resp.status_code == 302
        assert len(inner.requests) == 1

    def test_environment_proxies_are_ignored(self, monkeypatch):
        monkeypatch.setenv("HTTPS_PROXY", "http://proxy.invalid:3128")
        monkeypatch.setenv("ALL_PROXY", "http://proxy.invalid:3128")
        client = _client(_Inner(), _answers("93.184.216.34"))

        assert not client._mounts  # noqa: SLF001

    def test_the_inner_transport_keeps_no_connection_alive_and_trusts_no_env(self, monkeypatch):
        captured: dict = {}

        class Capture:
            def __init__(self, **kwargs):
                captured.update(kwargs)

        monkeypatch.setattr(httpx, "AsyncHTTPTransport", Capture)
        eg.new_inner_transport(httpx)

        assert captured["limits"].max_keepalive_connections == 0
        assert captured["trust_env"] is False
        assert captured.get("retries", 0) == 0
        assert captured.get("http2", False) is False

    def test_the_timeout_and_headers_given_by_the_sdk_are_used(self):
        client = _client(
            _Inner(), _answers("93.184.216.34"),
            headers={"x-api-key": "k"}, timeout=httpx.Timeout(3.0),
        )
        assert client.headers["x-api-key"] == "k"
        assert client.timeout.connect == 3.0
