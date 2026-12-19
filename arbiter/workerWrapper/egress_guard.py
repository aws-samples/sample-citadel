"""Destination guard for the worker's tool-binding executors (CIT-861).

``_invoke_http_binding`` and ``_invoke_mcp_binding`` (``tool_run_handler.py``)
fetch a URL a stored tool binding names. Nothing checked that URL: the worker
runs with the platform's own egress (not a VPC), so a binding could reach the
Lambda Runtime API loopback, instance metadata, a private address, or redirect
there, and the worker would return whatever answered.

This module is a Python port of the backend's TypeScript destination guard
(``backend/src/utils/destination-guard.ts``, CIT-858) and the URL rules of
``backend/src/utils/url-safety.ts``: the same address classes and the same
fixed range tables (kept equal to the TypeScript ones by
``test_egress_guard.py::TestTablesAgreeWithTheTypeScriptGuard``), applied at
call time rather than at save time, because no save path here writes a typed
URL field to validate (the triage's D33 finding).

Order, for every destination:
  1. The host text is normalised (every IPv4 form refused unless canonical,
     IPv6 literal, brackets) and a literal is judged as parsed bytes.
  2. A name is resolved once; every answer is judged; the caller connects to
     the one validated address that was judged, never to the name again, so
     there is no second lookup for an attacker to rebind.
  3. Nothing opens a socket, and no secret or credential is attached to a
     request, before this has returned.

The worker carries no operator allowlist: every admissible (RFC 1918,
100.64.0.0/10, fc00::/7) and never (loopback, link-local/metadata, the rest)
address is refused outright, matching the TypeScript guard with an empty
allowlist. A refusal's message is always the fixed string ``"destination
refused"``; the reason is kept on the exception for server logs only, never
surfaced to a caller.
"""
from __future__ import annotations

import asyncio
import contextvars
import http.client
import ipaddress
import socket
import ssl
import time
import urllib.parse
from dataclasses import dataclass, field
from typing import Callable, Sequence

# ---------------------------------------------------------------------------
# Range tables — kept byte-for-byte equal to destination-guard.ts (see the
# cross-language test). A range added on one side and not the other is the
# drift this guard exists to prevent.
# ---------------------------------------------------------------------------

V4_NEVER: Sequence[tuple[str, int]] = (
    ("0.0.0.0", 8),
    ("127.0.0.0", 8),
    ("169.254.0.0", 16),
    ("192.0.0.0", 24),
    ("192.0.2.0", 24),
    ("192.88.99.0", 24),
    ("198.18.0.0", 15),
    ("198.51.100.0", 24),
    ("203.0.113.0", 24),
    ("224.0.0.0", 4),
    ("240.0.0.0", 4),
)

V4_ADMISSIBLE: Sequence[tuple[str, int]] = (
    ("10.0.0.0", 8),
    ("100.64.0.0", 10),
    ("172.16.0.0", 12),
    ("192.168.0.0", 16),
)

V6_NEVER_IN_GLOBAL: Sequence[tuple[str, int]] = (
    ("2001::", 32),
    ("2001:10::", 28),
    ("2001:20::", 28),
    ("2001:db8::", 32),
    ("2002::", 16),
    ("3fff::", 20),
)

V6_GLOBAL = ("2000::", 3)
V6_ULA = ("fc00::", 7)
V6_AWS_NITRO = ("fd00:ec2::254", 128)

_NEVER_V4_NETS = [ipaddress.ip_network(f"{a}/{b}") for a, b in V4_NEVER]
_ADMISSIBLE_V4_NETS = [ipaddress.ip_network(f"{a}/{b}") for a, b in V4_ADMISSIBLE]
_NEVER_V6_GLOBAL_NETS = [ipaddress.ip_network(f"{a}/{b}") for a, b in V6_NEVER_IN_GLOBAL]
_V6_GLOBAL_NET = ipaddress.ip_network(f"{V6_GLOBAL[0]}/{V6_GLOBAL[1]}")
_V6_ULA_NET = ipaddress.ip_network(f"{V6_ULA[0]}/{V6_ULA[1]}")
_V6_NITRO_ADDR = ipaddress.ip_address(V6_AWS_NITRO[0])

DEFAULT_BUDGET_SECONDS = 5.0
_OPAQUE_MESSAGE = "destination refused"


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------


class EgressRefusedError(Exception):
    """A refusal. The message is always the fixed opaque string; ``reason``
    is for server logs only and must never reach a caller."""

    def __init__(self, reason: str):
        super().__init__(_OPAQUE_MESSAGE)
        self.reason = reason

    def __str__(self) -> str:  # pragma: no cover - trivial
        return _OPAQUE_MESSAGE


class HttpStatusError(Exception):
    """Mirrors the text ``urllib.error.HTTPError`` used to raise, so a 4xx/5xx
    from a validated destination is reported the same way as before."""


def _refuse(reason: str):
    raise EgressRefusedError(reason)


# ---------------------------------------------------------------------------
# Address classification
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ParsedIp:
    family: int
    bytes_: bytes
    text: str


def parse_ip_literal(text: str) -> ParsedIp | None:
    """Parse a canonical IPv4 or IPv6 address, or return ``None``.

    Only the canonical textual form is accepted: a decimal, hex, octal or
    short IPv4 form does not round-trip through ``ipaddress`` back to the same
    text, so it is refused here exactly as ``parseV4``/``V4_RE`` in the
    TypeScript guard refuse it.
    """
    if not isinstance(text, str) or not text or len(text) > 45:
        return None
    if "%" in text:
        return None
    try:
        addr = ipaddress.ip_address(text)
    except ValueError:
        return None
    # ipaddress accepts some forms the TypeScript guard does not (e.g. it
    # never accepts shorthand/leading-zero IPv4 to begin with, since Python's
    # ipaddress module itself refuses those — this guards IPv6 compression
    # and case, which must match the text the caller gave for an IP literal
    # to be treated as that literal rather than a name).
    if addr.version == 4:
        if str(addr) != text:
            return None
        return ParsedIp(4, addr.packed, text)
    # IPv6: require the exact lower-case canonical form used throughout this
    # module (callers normalise to lower-case before calling).
    if text != text.lower():
        return None
    return ParsedIp(6, addr.packed, text)


def classify_address(ip: ParsedIp) -> str:
    """Return ``"public"``, ``"admissible"`` or ``"never"``."""
    addr = ipaddress.ip_address(ip.bytes_)
    if ip.family == 4:
        if any(addr in net for net in _NEVER_V4_NETS):
            return "never"
        if any(addr in net for net in _ADMISSIBLE_V4_NETS):
            return "admissible"
        return "public"
    if addr in _V6_GLOBAL_NET:
        return "never" if any(addr in net for net in _NEVER_V6_GLOBAL_NETS) else "public"
    if addr in _V6_ULA_NET:
        return "never" if addr == _V6_NITRO_ADDR else "admissible"
    return "never"


def is_public_ip(text: str) -> bool:
    ip = parse_ip_literal(text)
    return ip is not None and classify_address(ip) == "public"


# ---------------------------------------------------------------------------
# Host normalisation
# ---------------------------------------------------------------------------

_FORBIDDEN_HOST_CHARS = set(" \\/?#@%\t\n\r\x0b\x0c\x7f") | {chr(c) for c in range(0x00, 0x20)}
_V4_DOTTED_RE = __import__("re").compile(r"^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$")
_LABEL_RE = __import__("re").compile(r"^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$")


def _is_canonical_v4(text: str) -> bool:
    return bool(_V4_DOTTED_RE.match(text)) and all(int(p) <= 255 for p in text.split("."))


_ENDS_IN_NUMBER_RE = __import__("re").compile(r"^(?:[0-9]+|0[xX][0-9a-fA-F]*)$")


def _looks_like_ipv4_attempt(text: str) -> bool:
    """WHATWG's "ends in a number" test: every dot-separated part (1 to 4 of
    them) is entirely decimal digits or a (possibly empty-bodied, which is
    itself invalid) ``0x``/``0X`` hex literal. A host that matches this is
    parsed as an IPv4 attempt and, on failure, is an invalid URL — it is
    never treated as a DNS name."""
    parts = text.split(".")
    if not parts or not all(_ENDS_IN_NUMBER_RE.match(p) for p in parts):
        return False
    return True


def _whatwg_numeric_ipv4(text: str) -> str | None:
    """Mirror the WHATWG URL host parser's "ends in a number" IPv4 parse:
    each of 1-4 dot-separated parts may be decimal, ``0x``/``0X`` hex, or
    octal (a leading ``0``), the last part absorbs the remaining bits
    (``127.1`` -> ``127.0.0.1``), and the whole address must fit 32 bits.
    ``new URL("http://" + name).hostname`` in the TypeScript guard runs this
    parse before ``parseV4`` ever sees the canonical form, so a caller who
    types any of these numeric encodings is normalised to the dotted quad
    they stand for and then refused as non-canonical (``canonical !== name``)
    — this function exists so this guard refuses them for the same reason
    rather than falling through and accepting the raw text as a DNS name.
    Returns the canonical dotted quad, or ``None`` if ``text`` does not match
    this grammar at all (an ordinary DNS name).
    """
    if text == "":
        return None
    parts = text.split(".")
    if len(parts) > 4:
        return None
    numbers: list[int] = []
    for part in parts:
        if part == "":
            return None
        if not all(c in "0123456789abcdefABCDEFxX" for c in part):
            return None
        try:
            if part.lower().startswith("0x"):
                if len(part) == 2:
                    return None
                n = int(part[2:], 16)
            elif len(part) > 1 and part[0] == "0":
                n = int(part, 8)
            elif part.isdigit():
                n = int(part, 10)
            else:
                return None
        except ValueError:
            return None
        numbers.append(n)
    if any(n > 0xFFFFFFFF for n in numbers):
        return None
    if len(numbers) > 1 and any(n > 0xFF for n in numbers[:-1]):
        return None
    if len(numbers) > 1 and numbers[-1] >= 256 ** (5 - len(numbers)):
        return None
    total = numbers[-1]
    for i, n in enumerate(numbers[:-1]):
        total += n << (8 * (4 - i - 1))
    if total > 0xFFFFFFFF:
        return None
    return str(ipaddress.IPv4Address(total))


def normalise_host(raw_input) -> tuple[str, "object"]:
    """Mirror ``normaliseHost`` in destination-guard.ts.

    Returns ``("ip", ParsedIp)`` or ``("name", str)``; raises
    :class:`EgressRefusedError` for anything else.
    """
    if not isinstance(raw_input, str):
        _refuse("host is not a string")
    raw = raw_input.strip()
    if not raw or len(raw) > 255:
        _refuse("host length")
    if any(c in _FORBIDDEN_HOST_CHARS for c in raw) or "*" in raw:
        _refuse("host has a forbidden character")

    if raw.startswith("["):
        if not raw.endswith("]"):
            _refuse("unclosed bracket")
        inner = raw[1:-1]
        try:
            addr = ipaddress.IPv6Address(inner)
        except ValueError:
            _refuse("not an IPv6 literal")
        text = str(addr).lower()
        return "ip", ParsedIp(6, addr.packed, text)

    if ":" in raw:
        try:
            addr = ipaddress.IPv6Address(raw)
        except ValueError:
            _refuse("colon in a host that is not an IPv6 literal")
        return "ip", ParsedIp(6, addr.packed, str(addr).lower())

    name = raw.lower()
    if name.endswith("."):
        name = name[:-1]
    if not name:
        _refuse("empty host")

    canonical = _whatwg_numeric_ipv4(name)
    if canonical is not None:
        if canonical != name:
            _refuse("non-canonical IPv4 form")
        addr4 = ipaddress.IPv4Address(canonical)
        return "ip", ParsedIp(4, addr4.packed, canonical)
    if _looks_like_ipv4_attempt(name):
        _refuse("invalid numeric IPv4 form")

    if len(name) > 253:
        _refuse("name too long")
    labels = name.split(".")
    if not labels or not all(_LABEL_RE.match(label) for label in labels):
        _refuse("bad label")
    return "name", name


def parse_port(value) -> int:
    if isinstance(value, bool):
        _refuse("port type")
    if isinstance(value, int):
        n = value
    elif isinstance(value, str) and value.isdigit() and 1 <= len(value) <= 5:
        n = int(value)
    else:
        _refuse("port type")
    if not (1 <= n <= 65535):
        _refuse("port range")
    return n


# ---------------------------------------------------------------------------
# Resolution + judging
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Pinned:
    address: str
    family: int
    host: str
    port: int
    target: str = "/"


Resolver = Callable[[str, int], Sequence[str]]


def system_resolver(host: str, port: int) -> list[str]:
    """One lookup, every answer (A and AAAA), via the system resolver."""
    infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
    out: list[str] = []
    for family, _, _, _, sockaddr in infos:
        if family == socket.AF_INET:
            out.append(sockaddr[0])
        elif family == socket.AF_INET6:
            out.append(sockaddr[0].split("%")[0])
    return out


def _judge_answers(answers: Sequence[str]) -> ParsedIp:
    if not answers:
        _refuse("no answer")
    parsed: list[ParsedIp] = []
    for text in answers:
        ip = parse_ip_literal(text)
        if ip is None:
            _refuse("bad answer")
        parsed.append(ip)
    for ip in parsed:
        verdict = classify_address(ip)
        if verdict != "public":
            _refuse(f"{verdict} address {ip.text}")
    chosen = next((ip for ip in parsed if ip.family == 4), parsed[0])
    return chosen


def resolve_public(
    host_input,
    port_input,
    *,
    resolver: Resolver | None = None,
    budget_seconds: float = DEFAULT_BUDGET_SECONDS,
    target: str = "/",
) -> Pinned:
    """Validate one destination and return the address to connect to."""
    port = parse_port(port_input)
    kind, host = normalise_host(host_input)

    if kind == "ip":
        ip = host
        verdict = classify_address(ip)
        if verdict != "public":
            _refuse(f"{verdict} address {ip.text}")
        return Pinned(address=ip.text, family=ip.family, host=ip.text, port=port, target=target)

    lookup = resolver or system_resolver
    deadline = time.monotonic() + budget_seconds
    result: dict = {}

    def run():
        try:
            result["answers"] = list(lookup(host, port))
        except EgressRefusedError:
            raise
        except Exception:  # noqa: BLE001 - any lookup failure is opaque to the caller
            result["error"] = True

    import threading

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    thread.join(timeout=max(deadline - time.monotonic(), 0))
    if thread.is_alive():
        _refuse("lookup timed out")
    if "error" in result:
        _refuse("lookup failed")

    chosen = _judge_answers(result.get("answers", []))
    return Pinned(address=chosen.text, family=chosen.family, host=host, port=port, target=target)


async def resolve_public_async(
    host_input,
    port_input,
    *,
    resolver: Resolver | None = None,
    budget_seconds: float = DEFAULT_BUDGET_SECONDS,
    target: str = "/",
) -> Pinned:
    return await asyncio.to_thread(
        resolve_public, host_input, port_input,
        resolver=resolver, budget_seconds=budget_seconds, target=target,
    )


# ---------------------------------------------------------------------------
# URL parsing (mirrors url-safety.ts parsePublicHttpsUrl's shape of checks,
# extended to allow plain http for the worker's existing http-binding calls:
# the binding stores whatever scheme the operator typed, CIT-778 already
# accepted plain http for this path, and the guard's job is the destination,
# not the scheme).
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ParsedUrl:
    scheme: str
    host: str
    port: int
    target: str
    ip: ParsedIp | None


_ALLOWED_PORTS_BY_SCHEME = {"https": {443, 8443}, "http": {80}}


def parse_public_https_url(url, *, allow_http: bool = True) -> ParsedUrl:
    if not isinstance(url, str) or not url:
        _refuse("not a string")
    # eslint-disable-next-line no-control-regex (mirrors normaliseHost's own
    # character guard, applied here to the whole URL: whitespace and control
    # characters are never legitimate anywhere in a binding URL).
    if any(c in "\t\n\r\x0b\x0c\x7f " for c in url) or any(ord(c) < 0x20 for c in url):
        _refuse("url has a forbidden character")
    try:
        parsed = urllib.parse.urlsplit(url)
    except ValueError:
        _refuse("parse failure")
    scheme = parsed.scheme.lower()
    if scheme not in ("https", "http") or (scheme == "http" and not allow_http):
        _refuse("not https")
    if not parsed.netloc:
        _refuse("no authority")
    if parsed.username or parsed.password:
        _refuse("userinfo present")

    netloc = parsed.netloc
    host_part = netloc.rsplit("@", 1)[-1]
    if host_part.startswith("["):
        after_bracket = host_part[host_part.find("]") + 1 :]
        port_text = after_bracket[1:] if after_bracket.startswith(":") else (None if after_bracket == "" else "")
    else:
        colon_parts = host_part.split(":")
        port_text = colon_parts[1] if len(colon_parts) == 2 else ("" if len(colon_parts) > 2 else None)
    if port_text is not None and not port_text.isdigit():
        _refuse("bad port")

    try:
        hostname = parsed.hostname
    except ValueError:
        _refuse("bad host")
    if not hostname:
        _refuse("no host")

    try:
        port = parsed.port
    except ValueError:
        _refuse("bad port")
    default_port = 443 if scheme == "https" else 80
    if port is None:
        port = default_port
    elif port != default_port and port not in _ALLOWED_PORTS_BY_SCHEME[scheme]:
        _refuse("disallowed port")

    kind, host = normalise_host(f"[{hostname}]" if ":" in hostname else hostname)
    ip = host if kind == "ip" else None
    name = host.text if kind == "ip" else host
    if ip is not None and classify_address(ip) != "public":
        _refuse(f"literal IP is {classify_address(ip)}")

    target = parsed.path or "/"
    if parsed.query:
        target += "?" + parsed.query
    return ParsedUrl(scheme=scheme, host=name, port=port, target=target, ip=ip)


# ---------------------------------------------------------------------------
# Pinned connection + POST (replaces urllib.request.urlopen in
# _invoke_http_binding)
# ---------------------------------------------------------------------------

ConnectionFactory = Callable[[Pinned, float], object]


def default_connection_factory(pinned: Pinned, timeout: float):
    """An ``http.client``-shaped connection to the judged address, with TLS
    server-name verification against the original host when the scheme needs
    it. The caller (``post_json_pinned``) decides http vs https via the
    connection class it asks for; this factory is parametrised on that via a
    closure from ``post_json_pinned`` so tests can also use it directly for
    the https case (the common one for tool bindings declared with a secret).
    """
    context = ssl.create_default_context()
    conn = http.client.HTTPSConnection(
        pinned.address, port=pinned.port, timeout=timeout, context=context,
    )
    conn._context = context  # exposed for tests only  # noqa: SLF001
    conn.host = pinned.host  # restore so request() builds the right path/Host assumptions downstream

    def connect():
        sock = socket.socket(socket.AF_INET if pinned.family == 4 else socket.AF_INET6, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        sock.connect((pinned.address, pinned.port))
        conn.sock = context.wrap_socket(sock, server_hostname=pinned.host)

    conn.connect = connect
    return conn


def default_connection_factory_plain(pinned: Pinned, timeout: float):
    """The plain-http twin of :func:`default_connection_factory` (CIT-881).

    ``http.client.HTTPConnection.connect`` dials ``(self.host, self.port)``.
    ``conn.host`` is set back to the name so that the ``Host`` header keeps it,
    so the stock ``connect`` would resolve the name a second time and could
    reach an address the guard never judged. ``connect`` is replaced to dial
    ``pinned.address`` in the family the guard judged, and nothing else.
    """
    conn = http.client.HTTPConnection(pinned.address, port=pinned.port, timeout=timeout)
    conn.host = pinned.host

    def connect():
        sock = socket.socket(socket.AF_INET if pinned.family == 4 else socket.AF_INET6, socket.SOCK_STREAM)
        try:
            sock.settimeout(timeout)
            sock.connect((pinned.address, pinned.port))
        except BaseException:
            sock.close()
            raise
        conn.sock = sock

    conn.connect = connect
    return conn


def post_json_pinned(
    url: str,
    body: bytes,
    *,
    timeout: float,
    resolver: Resolver | None = None,
    connection_factory: ConnectionFactory | None = None,
) -> bytes | None:
    """POST ``body`` as JSON to ``url``'s judged, pinned address.

    Connects to the address :func:`resolve_public` returned, with the
    ``Host`` header and (for https) the TLS server name kept as the original
    name. A 3xx response is refused, never followed. Raises
    :class:`EgressRefusedError` for any destination refusal, and
    :class:`HttpStatusError` for a non-2xx/3xx response, matching the text
    ``urllib.error.HTTPError`` used to produce.
    """
    parsed = parse_public_https_url(url)
    pinned_host = parsed.ip.text if parsed.ip is not None else parsed.host
    pinned = resolve_public(pinned_host, parsed.port, resolver=resolver, target=parsed.target)

    factory = connection_factory or (
        default_connection_factory if parsed.scheme == "https" else default_connection_factory_plain
    )
    conn = factory(pinned, timeout)
    try:
        conn.request(
            "POST", pinned.target, body=body,
            headers={"Content-Type": "application/json"},
        )
        resp = conn.getresponse()
        status = resp.status
        payload = resp.read()
        if 300 <= status < 400:
            _refuse(f"redirect refused ({status})")
        if status >= 400:
            raise HttpStatusError(f"HTTP Error {status}: {resp.reason}")
        return payload if payload else None
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Guarded httpx transport for the MCP client (streamable-http and SSE both
# go through this; every request the SDK makes, not only the first, is
# judged and pinned independently).
# ---------------------------------------------------------------------------


@dataclass
class RefusalLog:
    refused: bool = False
    reasons: list = field(default_factory=list)


refusal_log: "contextvars.ContextVar[RefusalLog | None]" = contextvars.ContextVar(
    "egress_guard_refusal_log", default=None
)


def _record_refusal(err: EgressRefusedError) -> None:
    log = refusal_log.get()
    if log is not None:
        log.refused = True
        log.reasons.append(err.reason)


def httpx_module():
    """The httpx flavour the installed ``mcp`` package actually imports.
    mcp 1.x depends on ``httpx``; the pinned mcp==2.3.0 depends on ``httpx2``
    (the worker's requirements.txt pin). Preferring the newer name keeps this
    guard correct after the dependency bump the pin already made."""
    try:
        import httpx2 as _httpx  # type: ignore[import-not-found]

        return _httpx
    except ImportError:
        import httpx as _httpx  # type: ignore[import-not-found]

        return _httpx


def new_inner_transport(httpx_module_):
    """The real network transport the guard dials through: no keep-alive, no
    retries, no HTTP/2 (one short-lived call per session), and no trust of
    proxy environment variables (a binding's destination must be judged, not
    silently re-routed through an operator's ambient proxy config)."""
    limits = httpx_module_.Limits(max_keepalive_connections=0, max_connections=1)
    return httpx_module_.AsyncHTTPTransport(limits=limits, retries=0, http2=False, trust_env=False)


def guarded_client_factory(*, resolver: Resolver | None = None, inner_transport=None):
    """Return a factory matching the MCP SDK's ``httpx_client_factory``
    signature: ``(headers=None, timeout=None, auth=None) -> AsyncClient``.
    """
    httpx = httpx_module()
    lookup = resolver or system_resolver

    class _GuardedTransport(httpx.AsyncBaseTransport):
        def __init__(self):
            self._inner = inner_transport or new_inner_transport(httpx)

        async def handle_async_request(self, request):
            url = request.url
            try:
                if url.scheme != "https":
                    _refuse("not https")
                if url.username or url.password:
                    _refuse("userinfo present")
                port = url.port or 443
                if port != 443 and port not in (8443,):
                    _refuse("disallowed port")
                pinned = await resolve_public_async(str(url.host), port, resolver=lookup)
            except EgressRefusedError as err:
                _record_refusal(err)
                raise
            headers = request.headers.copy()
            host_value = pinned.host if pinned.port in (443, 80) else f"{pinned.host}:{pinned.port}"
            headers["host"] = host_value
            pinned_url = url.copy_with(host=pinned.address)
            pinned_request = httpx.Request(
                request.method, pinned_url, headers=headers,
                stream=request.stream, extensions={**request.extensions, "sni_hostname": pinned.host},
            )
            return await self._inner.handle_async_request(pinned_request)

        async def aclose(self):
            await self._inner.aclose()

    def factory(headers=None, timeout=None, auth=None):
        kwargs: dict = {
            "transport": _GuardedTransport(),
            "follow_redirects": False,
            "trust_env": False,
        }
        if headers is not None:
            kwargs["headers"] = headers
        if timeout is not None:
            kwargs["timeout"] = timeout
        if auth is not None:
            kwargs["auth"] = auth
        return httpx.AsyncClient(**kwargs)

    return factory
