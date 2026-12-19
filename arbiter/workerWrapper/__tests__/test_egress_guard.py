"""CIT-861: the destination guard of the worker's tool-binding calls.

``egress_guard`` is the Python port of ``backend/src/utils/destination-guard.ts``
and the URL rules of ``backend/src/utils/url-safety.ts`` (CIT-858). These tests
pin: every refused address class and bypass form, the URL rules, that a name is
resolved once and the call connects to the address that was judged, that a
redirect is never followed, and that the Python range tables equal the
TypeScript ones.
"""
from __future__ import annotations

import ipaddress
import os
import re
import sys

import pytest
from hypothesis import given, settings
from hypothesis import strategies as st

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import egress_guard as eg  # noqa: E402

_REPO = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
_TS_GUARD = os.path.join(_REPO, "backend", "src", "utils", "destination-guard.ts")

NEVER_V4 = [
    "0.0.0.0", "0.255.255.255", "127.0.0.1", "127.255.255.255",
    "169.254.169.254", "169.254.0.1", "169.254.170.2", "192.0.0.1",
    "192.0.0.255", "192.0.2.1", "192.88.99.1", "198.18.0.0",
    "198.19.255.255", "198.51.100.7", "203.0.113.9", "224.0.0.1",
    "239.255.255.255", "240.0.0.1", "255.255.255.255",
]
ADMISSIBLE_V4 = [
    "10.0.0.1", "10.255.255.255", "100.64.0.1", "100.127.255.255",
    "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.255.255",
]
PUBLIC_V4 = [
    "1.1.1.1", "8.8.8.8", "9.255.255.255", "11.0.0.0", "100.63.255.255",
    "100.128.0.0", "126.255.255.255", "128.0.0.0", "169.253.255.255",
    "169.255.0.0", "172.15.255.255", "172.32.0.0", "192.167.255.255",
    "192.169.0.0", "198.17.255.255", "198.20.0.0", "223.255.255.255",
    "192.0.1.1", "192.0.3.1", "192.88.98.1", "192.88.100.1", "198.51.99.1",
    "198.51.101.1", "203.0.112.1", "203.0.114.1",
]
NEVER_V6 = [
    "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:7f00:1",
    "::ffff:8.8.8.8", "64:ff9b::7f00:1", "64:ff9b::a00:1", "2002:7f00:1::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2", "fe80::1", "ff02::1",
    "fd00:ec2::254", "2001:db8::1", "2001:10::1", "2001:20::1", "3fff::1",
    "100::1", "4000::1", "::7f00:1",
]
ADMISSIBLE_V6 = ["fc00::1", "fdff::1", "fd12:3456::1"]
PUBLIC_V6 = [
    "2606:4700:4700::1111", "2001:4860:4860::8888", "2a00:1450:4001:81b::200e",
    "2001:db7::1",
]


def _verdict(text: str) -> str:
    ip = eg.parse_ip_literal(text)
    assert ip is not None, text
    return eg.classify_address(ip)


class TestClassification:
    @pytest.mark.parametrize("text", NEVER_V4 + NEVER_V6)
    def test_never_addresses_are_never_public(self, text):
        assert _verdict(text) == "never"
        assert eg.is_public_ip(text) is False

    @pytest.mark.parametrize("text", ADMISSIBLE_V4 + ADMISSIBLE_V6)
    def test_private_addresses_are_not_public_and_the_worker_has_no_allowlist(self, text):
        assert _verdict(text) == "admissible"
        assert eg.is_public_ip(text) is False

    @pytest.mark.parametrize("text", PUBLIC_V4 + PUBLIC_V6)
    def test_public_neighbours_of_every_range_stay_public(self, text):
        assert _verdict(text) == "public"
        assert eg.is_public_ip(text) is True

    @pytest.mark.parametrize(
        "text",
        ["", "1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4", "1.2.3.04",
         "1.2.3.-4", "::g", ":::", "1::2::3", "12345::1", "1.2.3.4 ",
         "1.2.3.4\n", "１２７.0.0.1", "0x7f.0.0.1", "2130706433",
         "fe80::1%eth0", "a" * 46],
    )
    def test_text_that_is_not_a_canonical_literal_does_not_parse(self, text):
        assert eg.parse_ip_literal(text) is None
        assert eg.is_public_ip(text) is False


def _ranges_from_tables():
    never = [ipaddress.ip_network(f"{a}/{b}") for a, b in eg.V4_NEVER]
    admissible = [ipaddress.ip_network(f"{a}/{b}") for a, b in eg.V4_ADMISSIBLE]
    return never, admissible


class TestClassificationProperties:
    @settings(max_examples=300)
    @given(st.integers(min_value=0, max_value=2**32 - 1))
    def test_every_ipv4_address_is_judged_like_an_independent_range_model(self, n):
        never, admissible = _ranges_from_tables()
        addr = ipaddress.IPv4Address(n)
        expected = (
            "never" if any(addr in net for net in never)
            else "admissible" if any(addr in net for net in admissible)
            else "public"
        )
        assert _verdict(str(addr)) == expected

    @settings(max_examples=100)
    @given(
        st.sampled_from(
            [ipaddress.ip_network(f"{a}/{b}") for a, b in eg.V4_NEVER]
        ),
        st.integers(min_value=0),
    )
    def test_a_random_address_inside_a_denied_range_is_refused(self, net, k):
        addr = ipaddress.IPv4Address(int(net.network_address) + k % net.num_addresses)
        assert eg.is_public_ip(str(addr)) is False

    @settings(max_examples=200)
    @given(st.integers(min_value=0, max_value=2**128 - 1))
    def test_an_ipv6_address_is_public_only_inside_the_global_block(self, n):
        addr = ipaddress.IPv6Address(n)
        text = addr.exploded
        verdict = _verdict(text)
        if not (n >> 125) == 0b001:  # outside 2000::/3
            assert verdict in ("never", "admissible")
        if verdict == "public":
            assert (n >> 125) == 0b001


class TestTablesAgreeWithTheTypeScriptGuard:
    """A range added on one side and not the other is the drift that fails the
    tool-binding guard open (or closed) without any test noticing."""

    @staticmethod
    def _ts_table(name: str) -> list[tuple[str, int]]:
        with open(_TS_GUARD, encoding="utf-8") as fh:
            source = fh.read()
        m = re.search(
            rf"const {name}: readonly Cidr\[\] = \[(.*?)\n\];", source, re.S
        )
        assert m, f"{name} not found in destination-guard.ts"
        rows = re.findall(r'\["([0-9a-fA-F:.]+)",\s*(\d+)\]', m.group(1))
        assert rows, name
        return [(a, int(b)) for a, b in rows]

    @pytest.mark.parametrize(
        "name", ["V4_NEVER", "V4_ADMISSIBLE", "V6_NEVER_IN_GLOBAL"]
    )
    def test_range_table_equals_the_typescript_table(self, name):
        assert list(getattr(eg, name)) == self._ts_table(name)

    def test_the_fixed_ipv6_blocks_equal_the_typescript_ones(self):
        with open(_TS_GUARD, encoding="utf-8") as fh:
            source = fh.read()
        for literal in ('parseV6("2000::")', 'parseV6("fc00::")', 'parseV6("fd00:ec2::254")'):
            assert literal in source
        assert (eg.V6_GLOBAL, eg.V6_ULA, eg.V6_AWS_NITRO) == (
            ("2000::", 3), ("fc00::", 7), ("fd00:ec2::254", 128),
        )


class TestNormaliseHost:
    @pytest.mark.parametrize(
        "host",
        ["", " ", "a" * 256, "exa mple.com", "ex\tample.com",
         "example.com/", "example.com?x", "example.com#x", "user@example.com",
         "example.com\\", "*.example.com", "exam%70le.com", "-bad.example.com",
         "bad-.example.com", "a..b", "ex_ample..com", "münchen.example",
         "２２.example.com", "2130706433", "0x7f000001", "0x7f.1", "0177.0.0.1",
         "127.1", "127.0.1", "1.2.3", "08.8.8.8", "[::1", "::1]", "[1.2.3.4]",
         "fe80::1%eth0", "::ffff:127.0.0.1:80", "example.com:443", "[::1]:443"],
    )
    def test_refuses_every_bypass_form_whatever_it_stands_for(self, host):
        with pytest.raises(eg.EgressRefusedError):
            eg.normalise_host(host)

    def test_a_name_is_lowercased_and_loses_one_trailing_dot(self):
        assert eg.normalise_host("Example.COM.") == ("name", "example.com")

    def test_a_canonical_ipv4_literal_is_an_ip(self):
        kind, ip = eg.normalise_host("8.8.8.8")
        assert kind == "ip" and ip.family == 4

    def test_a_bracketed_and_a_bare_ipv6_literal_are_the_same_ip(self):
        a = eg.normalise_host("[2606:4700:4700::1111]")[1]
        b = eg.normalise_host("2606:4700:4700::1111")[1]
        assert a.bytes_ == b.bytes_ and a.family == 6

    def test_a_non_string_is_refused(self):
        with pytest.raises(eg.EgressRefusedError):
            eg.normalise_host(None)  # type: ignore[arg-type]


class TestParsePublicHttpsUrl:
    @pytest.mark.parametrize(
        "url",
        [
            "ftp://example.com/", "file:///etc/passwd",
            "//example.com/", "example.com/x", "https:///x", "https://",
            "https://user:pw@example.com/", "https://user@example.com/",
            "https://example.com@127.0.0.1/", "https://127.0.0.1#@example.com/",
            "https://example.com\\@127.0.0.1/", "https://example.com:22/",
            "https://example.com:0/", "https://example.com:65536/",
            "https://example.com:/", "https://example.com:44a/",
            "https://127.0.0.1/", "https://127.0.0.1:8443/",
            "https://[::1]/", "https://[::ffff:127.0.0.1]/",
            "https://169.254.169.254/latest/meta-data/",
            "https://[fd00:ec2::254]/", "https://10.0.0.5/",
            "https://2130706433/", "https://0x7f.1/", "https://0177.0.0.1/",
            "https://127.1/", "https://[fe80::1%25eth0]/",
            "https://１２７.0.0.1/", " https://example.com/",
            "https://example.com/ ", "https://exa\tmple.com/",
            "https://example.com/\n", "https://example.com/\x00",
            "https://exa mple.com/", "https://example.com:443:443/",
            "", "https:example.com",
        ],
    )
    def test_refuses_the_url(self, url):
        with pytest.raises(eg.EgressRefusedError):
            eg.parse_public_https_url(url)

    def test_http_is_refused_when_the_caller_opts_out_of_it(self):
        with pytest.raises(eg.EgressRefusedError):
            eg.parse_public_https_url("http://example.com/", allow_http=False)

    def test_http_is_accepted_by_default_for_the_existing_binding_scheme(self):
        t = eg.parse_public_https_url("http://example.com/x")
        assert (t.scheme, t.port) == ("http", 80)

    def test_refuses_a_non_string(self):
        with pytest.raises(eg.EgressRefusedError):
            eg.parse_public_https_url(None)  # type: ignore[arg-type]
        with pytest.raises(eg.EgressRefusedError):
            eg.parse_public_https_url(b"https://example.com/")  # type: ignore[arg-type]

    def test_accepts_a_public_https_name_with_the_default_port(self):
        t = eg.parse_public_https_url("https://Example.COM./hook?x=1#frag")
        assert (t.host, t.port, t.target) == ("example.com", 443, "/hook?x=1")
        assert t.ip is None

    def test_accepts_the_one_extra_port_the_url_guard_allows(self):
        assert eg.parse_public_https_url("https://example.com:8443/x").port == 8443

    def test_an_empty_path_is_a_slash(self):
        assert eg.parse_public_https_url("https://example.com").target == "/"

    def test_accepts_public_ip_literals(self):
        v4 = eg.parse_public_https_url("https://8.8.8.8/x")
        v6 = eg.parse_public_https_url("https://[2606:4700:4700::1111]/x")
        assert v4.ip is not None and v6.ip is not None and v6.ip.family == 6


def _resolver(*answers: str, calls: list | None = None):
    def resolve(host: str, port: int) -> list[str]:
        if calls is not None:
            calls.append((host, port))
        return list(answers)

    return resolve


class TestResolvePublic:
    def test_returns_the_judged_address_and_resolves_once(self):
        calls: list = []
        pinned = eg.resolve_public("example.com", 443, resolver=_resolver("93.184.216.34", calls=calls))
        assert (pinned.address, pinned.family, pinned.host, pinned.port) == (
            "93.184.216.34", 4, "example.com", 443,
        )
        assert calls == [("example.com", 443)]

    def test_one_private_answer_among_public_ones_refuses_the_whole_name(self):
        with pytest.raises(eg.EgressRefusedError):
            eg.resolve_public("example.com", 443, resolver=_resolver("93.184.216.34", "10.0.0.5"))

    @pytest.mark.parametrize("answer", NEVER_V4 + ADMISSIBLE_V4 + NEVER_V6 + ADMISSIBLE_V6)
    def test_a_name_that_resolves_to_a_denied_address_is_refused(self, answer):
        with pytest.raises(eg.EgressRefusedError):
            eg.resolve_public("rebind.example.com", 443, resolver=_resolver(answer))

    @pytest.mark.parametrize("answers", [[], ["not-an-ip"], ["8.8.8.8", "fe80::1%eth0"], ["8.8.8.8", "127.1"]])
    def test_no_answer_or_an_unparseable_answer_is_refused(self, answers):
        with pytest.raises(eg.EgressRefusedError):
            eg.resolve_public("example.com", 443, resolver=_resolver(*answers))

    def test_a_failing_lookup_is_refused_with_the_fixed_message(self):
        def boom(host, port):
            raise OSError("[Errno -2] Name or service not known: internal-detail")

        with pytest.raises(eg.EgressRefusedError) as err:
            eg.resolve_public("example.com", 443, resolver=boom)
        assert str(err.value) == "destination refused"
        assert "internal-detail" not in str(err.value)

    def test_prefers_an_ipv4_answer_over_an_earlier_ipv6_one(self):
        pinned = eg.resolve_public(
            "example.com", 443,
            resolver=_resolver("2606:4700:4700::1111", "93.184.216.34"),
        )
        assert (pinned.address, pinned.family) == ("93.184.216.34", 4)

    def test_uses_the_ipv6_answer_when_there_is_no_ipv4_one(self):
        pinned = eg.resolve_public("example.com", 443, resolver=_resolver("2606:4700:4700::1111"))
        assert pinned.family == 6

    def test_an_ip_literal_is_judged_without_a_lookup(self):
        calls: list = []
        pinned = eg.resolve_public("8.8.8.8", 443, resolver=_resolver("10.0.0.1", calls=calls))
        assert pinned.address == "8.8.8.8" and calls == []
        with pytest.raises(eg.EgressRefusedError):
            eg.resolve_public("127.0.0.1", 443, resolver=_resolver("8.8.8.8", calls=calls))
        assert calls == []

    def test_refusal_message_is_fixed_and_the_reason_is_kept_for_logs(self):
        with pytest.raises(eg.EgressRefusedError) as err:
            eg.resolve_public("example.com", 443, resolver=_resolver("169.254.169.254"))
        assert str(err.value) == "destination refused"
        assert "169.254.169.254" in err.value.reason

    def test_a_slow_lookup_is_cut_off(self):
        import time

        def slow(host, port):
            time.sleep(2)
            return ["8.8.8.8"]

        with pytest.raises(eg.EgressRefusedError):
            eg.resolve_public("example.com", 443, resolver=slow, budget_seconds=0.1)

    def test_the_async_variant_judges_the_same_way(self):
        import asyncio

        ok = asyncio.run(eg.resolve_public_async("example.com", 443, resolver=_resolver("93.184.216.34")))
        assert ok.address == "93.184.216.34"
        with pytest.raises(eg.EgressRefusedError):
            asyncio.run(eg.resolve_public_async("example.com", 443, resolver=_resolver("10.1.2.3")))


class _FakeResponse:
    def __init__(self, status=200, reason="OK", body=b'{"ok": true}'):
        self.status, self.reason, self._body = status, reason, body

    def read(self, amt=None):
        return self._body


class _FakeConnection:
    def __init__(self, response):
        self.response = response
        self.requests: list[dict] = []
        self.closed = False

    def request(self, method, path, body=None, headers=None):
        self.requests.append({"method": method, "path": path, "body": body, "headers": dict(headers or {})})

    def getresponse(self):
        return self.response

    def close(self):
        self.closed = True


def _factory(response, made: list):
    def make(pinned, timeout):
        conn = _FakeConnection(response)
        made.append({"pinned": pinned, "timeout": timeout, "conn": conn})
        return conn

    return make


class TestPostJsonPinned:
    def test_connects_to_the_judged_address_with_the_name_kept(self):
        made: list = []
        out = eg.post_json_pinned(
            "https://example.com/hook?x=1", b'{"q": 1}', timeout=7,
            resolver=_resolver("93.184.216.34"),
            connection_factory=_factory(_FakeResponse(), made),
        )
        assert out == b'{"ok": true}'
        (one,) = made
        assert (one["pinned"].address, one["pinned"].host, one["pinned"].port) == ("93.184.216.34", "example.com", 443)
        assert one["timeout"] == 7
        (req,) = one["conn"].requests
        assert (req["method"], req["path"], req["body"]) == ("POST", "/hook?x=1", b'{"q": 1}')
        assert req["headers"] == {"Content-Type": "application/json"}
        assert one["conn"].closed is True

    def test_dns_rebinding_the_second_answer_is_never_asked_for(self):
        answers = iter([["93.184.216.34"], ["169.254.169.254"]])
        calls: list = []

        def rebinding(host, port):
            calls.append(host)
            return next(answers)

        made: list = []
        eg.post_json_pinned(
            "https://rebind.example.com/", b"{}", timeout=5,
            resolver=rebinding, connection_factory=_factory(_FakeResponse(), made),
        )
        assert calls == ["rebind.example.com"]
        assert made[0]["pinned"].address == "93.184.216.34"

    @pytest.mark.parametrize("url", ["https://127.0.0.1/", "https://[::1]/", "https://169.254.169.254/x"])
    def test_a_refused_destination_never_reaches_the_connection_factory(self, url):
        made: list = []
        with pytest.raises(eg.EgressRefusedError):
            eg.post_json_pinned(
                url, b"{}", timeout=5, resolver=_resolver("8.8.8.8"),
                connection_factory=_factory(_FakeResponse(), made),
            )
        assert made == []

    def test_a_private_dns_answer_never_reaches_the_connection_factory(self):
        made: list = []
        with pytest.raises(eg.EgressRefusedError):
            eg.post_json_pinned(
                "https://internal.example.com/", b"{}", timeout=5,
                resolver=_resolver("10.0.0.5"),
                connection_factory=_factory(_FakeResponse(), made),
            )
        assert made == []

    @pytest.mark.parametrize("status", [301, 302, 303, 307, 308])
    def test_a_redirect_is_refused_and_not_followed(self, status):
        made: list = []
        resp = _FakeResponse(status=status, reason="Found", body=b"")
        with pytest.raises(eg.EgressRefusedError) as err:
            eg.post_json_pinned(
                "https://example.com/", b"{}", timeout=5,
                resolver=_resolver("93.184.216.34"),
                connection_factory=_factory(resp, made),
            )
        assert str(err.value) == "destination refused"
        assert len(made) == 1 and len(made[0]["conn"].requests) == 1

    def test_an_error_status_keeps_the_text_the_old_executor_gave(self):
        resp = _FakeResponse(status=500, reason="Internal Server Error", body=b"")
        with pytest.raises(eg.HttpStatusError) as err:
            eg.post_json_pinned(
                "https://example.com/", b"{}", timeout=5,
                resolver=_resolver("93.184.216.34"),
                connection_factory=_factory(resp, []),
            )
        assert str(err.value) == "HTTP Error 500: Internal Server Error"

    def test_the_connection_is_closed_when_the_request_fails(self):
        made: list = []

        def factory(pinned, timeout):
            conn = _FakeConnection(_FakeResponse())

            def boom(*a, **k):
                raise OSError("connection reset")

            conn.request = boom  # type: ignore[method-assign]
            made.append(conn)
            return conn

        with pytest.raises(OSError):
            eg.post_json_pinned(
                "https://example.com/", b"{}", timeout=5,
                resolver=_resolver("93.184.216.34"), connection_factory=factory,
            )
        assert made[0].closed is True


class TestPinnedConnection:
    """The default connection: it must dial the judged address, verify the
    certificate against the name, and never look the name up itself."""

    def test_dials_the_address_and_verifies_against_the_name(self, monkeypatch):
        import socket
        import ssl

        dialled: list = []
        wrapped: list = []

        class FakeSock:
            def settimeout(self, t):
                self.timeout = t

            def connect(self, addr):
                dialled.append(addr)

        def fake_socket(family, kind):
            dialled.append(("family", family))
            return FakeSock()

        class FakeContext:
            check_hostname = True
            verify_mode = ssl.CERT_REQUIRED

            def wrap_socket(self, sock, server_hostname=None):
                wrapped.append(server_hostname)
                return sock

        monkeypatch.setattr(socket, "socket", fake_socket)
        monkeypatch.setattr(
            socket, "getaddrinfo",
            lambda *a, **k: pytest.fail("the connection must not look the name up"),
        )
        monkeypatch.setattr(eg.ssl, "create_default_context", lambda: FakeContext())

        pinned = eg.Pinned(address="93.184.216.34", family=4, host="example.com", port=443)
        conn = eg.default_connection_factory(pinned, 9)
        conn.connect()

        assert ("family", socket.AF_INET) in dialled
        assert ("93.184.216.34", 443) in dialled
        assert wrapped == ["example.com"]
        assert conn.host == "example.com"

    def test_the_default_context_verifies_certificates(self):
        pinned = eg.Pinned(address="93.184.216.34", family=4, host="example.com", port=443)
        conn = eg.default_connection_factory(pinned, 9)
        ctx = conn._context  # noqa: SLF001
        import ssl

        assert ctx.verify_mode == ssl.CERT_REQUIRED and ctx.check_hostname is True


_OK_RESPONSE = b'HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{"ok":true}'
_FOUND_RESPONSE = b"HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"


class _RecordedNetwork:
    """What a plain-http call did on the network, with no real socket opened.

    ``dials`` holds ``(family, address)`` for every socket that was connected
    to an address. ``name_dials`` holds ``(host, port)`` for every call of
    ``socket.create_connection``: that is what ``http.client`` does when it
    connects by itself, and it looks the name up again.
    """

    def __init__(self, response: bytes):
        self.response = response
        self.dials: list = []
        self.name_dials: list = []
        self.sent: list = []
        self.timeouts: list = []


def _record_network(monkeypatch, response: bytes = _OK_RESPONSE) -> _RecordedNetwork:
    import io
    import socket

    net = _RecordedNetwork(response)

    class RecordingSocket:
        def __init__(self, family=None, kind=None, *args, **kwargs):
            self.family = family

        def settimeout(self, value):
            net.timeouts.append(value)

        def setsockopt(self, *args):
            pass

        def connect(self, addr):
            net.dials.append((self.family, addr))

        def sendall(self, data):
            net.sent.append(bytes(data))

        def makefile(self, *args, **kwargs):
            return io.BytesIO(net.response)

        def close(self):
            pass

    def create_connection(address, timeout=None, source_address=None, **kwargs):
        net.name_dials.append(tuple(address))
        sock = RecordingSocket()
        net.timeouts.append(timeout)
        return sock

    monkeypatch.setattr(socket, "socket", RecordingSocket)
    monkeypatch.setattr(socket, "create_connection", create_connection)
    monkeypatch.setattr(
        socket, "getaddrinfo",
        lambda *a, **k: pytest.fail("the connection must not look the name up"),
    )
    return net


class TestPlainHttpPinnedConnection:
    """CIT-881: the plain-http connection dials the address that was judged.

    ``http.client.HTTPConnection.connect`` dials ``(self.host, self.port)``, so
    a connection whose ``host`` was set back to the name resolved the name a
    second time. Each test runs the whole ``post_json_pinned`` with the default
    plain factory and records what reached the socket layer.
    """

    def test_an_ipv4_answer_is_dialled_by_address_not_by_name(self, monkeypatch):
        import socket

        net = _record_network(monkeypatch)
        out = eg.post_json_pinned(
            "http://rebind.example.com/x?y=1", b'{"q": 1}', timeout=7,
            resolver=_resolver("93.184.216.34"),
        )
        assert out == b'{"ok":true}'
        assert net.dials == [(socket.AF_INET, ("93.184.216.34", 80))]
        assert net.name_dials == []

    def test_an_ipv6_answer_is_dialled_with_an_ipv6_socket(self, monkeypatch):
        import socket

        net = _record_network(monkeypatch)
        eg.post_json_pinned(
            "http://rebind.example.com/x", b"{}", timeout=7,
            resolver=_resolver("2606:4700:4700::1111"),
        )
        assert net.dials == [(socket.AF_INET6, ("2606:4700:4700::1111", 80))]
        assert net.name_dials == []

    def test_the_host_header_and_the_path_keep_the_original_name(self, monkeypatch):
        net = _record_network(monkeypatch)
        eg.post_json_pinned(
            "http://rebind.example.com/x?y=1", b'{"q": 1}', timeout=7,
            resolver=_resolver("93.184.216.34"),
        )
        request = b"".join(net.sent)
        assert request.startswith(b"POST /x?y=1 HTTP/1.1\r\nHost: rebind.example.com\r\n")
        assert b"Content-Type: application/json" in request
        assert request.endswith(b'{"q": 1}')

    def test_a_name_that_answers_differently_the_second_time_is_never_asked_again(self, monkeypatch):
        import socket

        net = _record_network(monkeypatch)
        answers = iter([["93.184.216.34"], ["169.254.169.254"]])
        calls: list = []

        def rebinding(host, port):
            calls.append(host)
            return next(answers)

        eg.post_json_pinned(
            "http://rebind.example.com/", b"{}", timeout=5, resolver=rebinding,
        )
        assert calls == ["rebind.example.com"]
        assert net.dials == [(socket.AF_INET, ("93.184.216.34", 80))]
        assert net.name_dials == []

    def test_an_ip_literal_url_dials_that_address_with_the_literal_as_host(self, monkeypatch):
        import socket

        net = _record_network(monkeypatch)
        eg.post_json_pinned("http://[2606:4700:4700::1111]/x", b"{}", timeout=5)
        assert net.dials == [(socket.AF_INET6, ("2606:4700:4700::1111", 80))]
        assert b"".join(net.sent).startswith(b"POST /x HTTP/1.1\r\nHost: [2606:4700:4700::1111]\r\n")

    def test_the_timeout_applies_to_the_dial(self, monkeypatch):
        net = _record_network(monkeypatch)
        eg.post_json_pinned(
            "http://example.com/", b"{}", timeout=7, resolver=_resolver("93.184.216.34"),
        )
        assert net.timeouts == [7]

    def test_a_redirect_is_still_refused_and_not_followed(self, monkeypatch):
        net = _record_network(monkeypatch, _FOUND_RESPONSE)
        with pytest.raises(eg.EgressRefusedError) as err:
            eg.post_json_pinned(
                "http://example.com/", b"{}", timeout=5, resolver=_resolver("93.184.216.34"),
            )
        assert str(err.value) == "destination refused"
        assert len(net.dials) == 1 and net.name_dials == []

    def test_a_private_answer_opens_no_socket(self, monkeypatch):
        net = _record_network(monkeypatch)
        with pytest.raises(eg.EgressRefusedError):
            eg.post_json_pinned(
                "http://internal.example.com/", b"{}", timeout=5, resolver=_resolver("10.0.0.5"),
            )
        assert net.dials == [] and net.name_dials == []

    def test_the_connection_keeps_the_name_for_the_host_header(self):
        pinned = eg.Pinned(address="93.184.216.34", family=4, host="example.com", port=80)
        conn = eg.default_connection_factory_plain(pinned, 9)
        assert conn.host == "example.com"
