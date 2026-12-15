"""CIT-821: one consent click authorises one run, even for concurrent calls.

Attack: the model issues several privileged tool calls in the same turn. Each
call used to read the consent row (``get_item``) and only the first successful
one deleted it afterwards, so all of them passed the check and one click
authorised several runs.

Contract (option A of the finding):
- ``require_consent`` claims the row atomically (conditional update that sets
  an in-flight marker with a short TTL). Of N concurrent callers exactly one
  holds the claim; the others get ``ConsentRequired`` (``claim_refused``).
- ``consume_consent`` deletes the row after the work, as before.
- A failed or abandoned run releases its claim, so a retry within the consent
  TTL needs no new click (CIT-334).
- An expired claim can be taken again (a crashed container cannot lock the
  row for the whole consent TTL).

The fake table below evaluates the ConditionExpression and UpdateExpression
the code sends, atomically, like DynamoDB does.

Run with:
    PYTHONPATH=. python -m pytest tests/test_consent_claim.py -q
from the service/agent_intake_single directory.
"""
import ast
import json
import os
import re
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

import pytest
from botocore.exceptions import ClientError

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import request_context

os.environ.setdefault("APPSYNC_GRAPHQL_URL", "https://test.example/graphql")
os.environ.setdefault("SESSION_MEMORY_TABLE", "test-session-memory")

import tools.consent as consent
import tools.fabricate as fabricate
import tools.postfab as postfab
from tools.appsync_client import AppSyncError
from tools.consent import ConsentRequired

_REAL_REQUIRE = consent.require_consent
_REAL_CONSUME = consent.consume_consent

SESSION = "sess-1"
KEY = (SESSION, "consent#activate_agents")


# ── A DynamoDB table that evaluates the expressions the code sends ──────────


def _cond_failed(op):
    return ClientError(
        {"Error": {"Code": "ConditionalCheckFailedException", "Message": "x"}}, op,
    )


_TOKEN = re.compile(r"\s*(attribute_not_exists|attribute_exists|AND|OR|\(|\)|,|=|<|:\w+|\w+)")


def _tokens(expr):
    out, pos = [], 0
    expr = expr.strip()
    while pos < len(expr):
        m = _TOKEN.match(expr, pos)
        assert m, f"cannot parse {expr!r} at {pos}"
        out.append(m.group(1))
        pos = m.end()
    return out


def _evaluate(expr, item, values):
    toks = _tokens(expr)
    pos = 0

    def peek():
        return toks[pos] if pos < len(toks) else None

    def take(expected=None):
        nonlocal pos
        tok = toks[pos]
        if expected is not None:
            assert tok == expected, f"expected {expected} got {tok} in {expr!r}"
        pos += 1
        return tok

    def operand():
        tok = take()
        return values[tok] if tok.startswith(":") else item.get(tok)

    def primary():
        tok = peek()
        if tok == "(":
            take("(")
            val = disjunction()
            take(")")
            return val
        if tok in ("attribute_exists", "attribute_not_exists"):
            take()
            take("(")
            name = take()
            take(")")
            return (name in item) if tok == "attribute_exists" else (name not in item)
        left = operand()
        op = take()
        right = operand()
        if op == "=":
            return name_present(left) and left == right
        assert op == "<", op
        return name_present(left) and left < right

    def name_present(value):
        return value is not None

    def conjunction():
        val = primary()
        while peek() == "AND":
            take("AND")
            rhs = primary()
            val = val and rhs
        return val

    def disjunction():
        val = conjunction()
        while peek() == "OR":
            take("OR")
            rhs = conjunction()
            val = val or rhs
        return val

    result = disjunction()
    assert pos == len(toks), f"trailing tokens in {expr!r}"
    return result


class FakeConsentTable:
    """get_item / update_item / delete_item with atomic conditional writes."""

    def __init__(self):
        self.items = {}
        self._lock = threading.Lock()
        self.get_barrier = None
        self.update_calls = []
        self.delete_calls = []

    def put(self, item):
        with self._lock:
            self.items[(item["p_key"], item["s_key"])] = dict(item)

    def row(self, key=KEY):
        with self._lock:
            row = self.items.get(key)
            return dict(row) if row else None

    def get_item(self, Key, **_):
        with self._lock:
            item = self.items.get((Key["p_key"], Key["s_key"]))
            snapshot = {"Item": dict(item)} if item else {}
        if self.get_barrier is not None:
            self.get_barrier.wait(timeout=5)
        return snapshot

    def update_item(self, Key, UpdateExpression, ConditionExpression=None,
                    ExpressionAttributeValues=None, **_):
        values = ExpressionAttributeValues or {}
        key = (Key["p_key"], Key["s_key"])
        with self._lock:
            self.update_calls.append(UpdateExpression)
            item = self.items.get(key)
            if ConditionExpression and not _evaluate(ConditionExpression, item or {}, values):
                raise _cond_failed("UpdateItem")
            item = self.items.setdefault(key, dict(zip(("p_key", "s_key"), key)))
            expr = UpdateExpression.strip()
            if expr.startswith("SET "):
                for part in expr[4:].split(","):
                    name, _, ref = part.partition("=")
                    item[name.strip()] = values[ref.strip()]
            elif expr.startswith("REMOVE "):
                for name in expr[7:].split(","):
                    item.pop(name.strip(), None)
            else:
                raise AssertionError(f"unsupported UpdateExpression {expr!r}")
        return {}

    def delete_item(self, Key, ConditionExpression=None,
                    ExpressionAttributeValues=None, **_):
        key = (Key["p_key"], Key["s_key"])
        with self._lock:
            self.delete_calls.append(key)
            item = self.items.get(key)
            if ConditionExpression and not _evaluate(
                ConditionExpression, item or {}, ExpressionAttributeValues or {},
            ):
                raise _cond_failed("DeleteItem")
            self.items.pop(key, None)
        return {}


def _grant(table, action="activate_agents", user="user-1", ttl_offset=600, **extra):
    row = {
        "p_key": SESSION,
        "s_key": f"consent#{action}",
        "ttl": int(time.time()) + ttl_offset,
        "grantedBy": user,
    }
    row.update(extra)
    table.put(row)


def _bind(user="user-1"):
    request_context.bind_request({
        "session_id": SESSION,
        "sessionAttributes": {"userId": user, "org": "org-1"},
    })


@pytest.fixture
def table(monkeypatch):
    fake = FakeConsentTable()
    monkeypatch.setenv("SESSION_MEMORY_TABLE", "test-session-memory")
    monkeypatch.setattr(consent, "_table", lambda: fake)
    # The suite-wide bypass stubs the tools' consent functions: use the real ones.
    for mod in (postfab, fabricate):
        monkeypatch.setattr(mod, "require_consent", _REAL_REQUIRE)
        monkeypatch.setattr(mod, "consume_consent", _REAL_CONSUME)
    return fake


# ── consent level ───────────────────────────────────────────────────────────


def test_concurrent_callers_only_one_gets_the_claim(table):
    _grant(table)
    table.get_barrier = threading.Barrier(2)  # both pass the read before either claims

    def attempt():
        _bind()
        try:
            return _REAL_REQUIRE(SESSION, "activate_agents")
        except ConsentRequired as exc:
            return exc

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: attempt(), range(2)))

    handles = [r for r in results if isinstance(r, consent.ConsentHandle)]
    refusals = [r for r in results if isinstance(r, ConsentRequired)]
    assert len(handles) == 1
    assert len(refusals) == 1
    assert refusals[0].reason == "claim_refused"


def test_many_concurrent_callers_still_one_claim(table):
    _grant(table)
    table.get_barrier = threading.Barrier(8)

    def attempt(_):
        _bind()
        try:
            return _REAL_REQUIRE(SESSION, "activate_agents")
        except ConsentRequired:
            return None

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(attempt, range(8)))

    assert len([r for r in results if r is not None]) == 1


def test_claim_is_written_on_the_row_with_a_short_ttl(table, monkeypatch):
    _grant(table)
    monkeypatch.setattr(consent.time, "time", lambda: 1_000_000.0)
    table.items[KEY]["ttl"] = 1_000_600
    _bind()
    handle = _REAL_REQUIRE(SESSION, "activate_agents")
    row = table.row()
    assert handle.claim_id and row["claimId"] == handle.claim_id
    assert 0 < row["claimUntil"] - 1_000_000 <= 300


def test_claimed_row_is_refused_to_a_second_caller(table):
    _grant(table)
    _bind()
    _REAL_REQUIRE(SESSION, "activate_agents")
    with pytest.raises(ConsentRequired) as exc:
        _REAL_REQUIRE(SESSION, "activate_agents")
    assert exc.value.reason == "claim_refused"


def test_expired_claim_can_be_taken_again(table, monkeypatch):
    _grant(table, ttl_offset=3600)
    clock = {"now": 2_000_000.0}
    monkeypatch.setattr(consent.time, "time", lambda: clock["now"])
    table.items[KEY]["ttl"] = 2_003_600
    _bind()
    first = _REAL_REQUIRE(SESSION, "activate_agents")
    clock["now"] += 3600 - 1  # past the claim, inside the consent TTL
    second = _REAL_REQUIRE(SESSION, "activate_agents")
    assert second.claim_id and second.claim_id != first.claim_id


def test_release_lets_the_next_caller_claim(table):
    _grant(table)
    _bind()
    handle = _REAL_REQUIRE(SESSION, "activate_agents")
    consent.release_consent(handle)
    assert "claimId" not in table.row() and "claimUntil" not in table.row()
    assert _REAL_REQUIRE(SESSION, "activate_agents").claim_id


def test_a_stale_handle_cannot_release_another_callers_claim(table, monkeypatch):
    _grant(table, ttl_offset=3600)
    clock = {"now": 3_000_000.0}
    monkeypatch.setattr(consent.time, "time", lambda: clock["now"])
    table.items[KEY]["ttl"] = 3_003_600
    _bind()
    stale = _REAL_REQUIRE(SESSION, "activate_agents")
    clock["now"] += 1000
    current = _REAL_REQUIRE(SESSION, "activate_agents")
    consent.release_consent(stale)
    assert table.row()["claimId"] == current.claim_id


def test_release_never_raises(table):
    _grant(table)
    _bind()
    handle = _REAL_REQUIRE(SESSION, "activate_agents")
    table.update_item = mock.MagicMock(side_effect=RuntimeError("ddb down"))
    consent.release_consent(handle)  # logs, does not raise


def test_consume_still_deletes_the_claimed_row(table):
    _grant(table)
    _bind()
    handle = _REAL_REQUIRE(SESSION, "activate_agents")
    _REAL_CONSUME(handle)
    assert table.row() is None
    with pytest.raises(ConsentRequired, match="missing"):
        _REAL_REQUIRE(SESSION, "activate_agents")


def test_a_new_grant_after_a_claim_is_claimable(table):
    """A fresh click rewrites the row without a claim: it authorises one more run."""
    _grant(table)
    _bind()
    _REAL_REQUIRE(SESSION, "activate_agents")
    _grant(table)  # the user clicks again
    assert _REAL_REQUIRE(SESSION, "activate_agents").claim_id


def test_claim_error_fails_closed(table):
    _grant(table)
    table.update_item = mock.MagicMock(side_effect=RuntimeError("ddb down"))
    _bind()
    with pytest.raises(ConsentRequired) as exc:
        _REAL_REQUIRE(SESSION, "activate_agents")
    assert exc.value.reason == "claim_failed"


def test_claim_is_conditioned_on_the_grantor(table):
    """A row replaced by another user's grant between read and claim is refused."""
    _grant(table, user="user-1")
    _bind("user-1")
    real_get = table.get_item

    def swap_after_read(Key, **kw):
        out = real_get(Key, **kw)
        _grant(table, user="user-2")
        return out

    table.get_item = swap_after_read
    with pytest.raises(ConsentRequired) as exc:
        _REAL_REQUIRE(SESSION, "activate_agents")
    assert exc.value.reason == "claim_refused"


def test_claim_does_not_create_a_row_that_was_consumed_after_the_read(table):
    _grant(table)
    _bind()
    real_get = table.get_item

    def delete_after_read(Key, **kw):
        out = real_get(Key, **kw)
        table.items.pop(KEY, None)
        return out

    table.get_item = delete_after_read
    with pytest.raises(ConsentRequired):
        _REAL_REQUIRE(SESSION, "activate_agents")
    assert table.row() is None


# ── decorator ───────────────────────────────────────────────────────────────


def _wrapped(body):
    @consent.releases_unconsumed_consent
    def tool():
        return body()
    return tool


def test_decorator_releases_the_claim_when_the_work_returns_an_error(table):
    _grant(table)
    _bind()

    def body():
        _REAL_REQUIRE(SESSION, "activate_agents")
        return "error result"

    assert _wrapped(body)() == "error result"
    assert "claimId" not in table.row()


def test_decorator_releases_the_claim_when_the_work_raises(table):
    _grant(table)
    _bind()

    def body():
        _REAL_REQUIRE(SESSION, "activate_agents")
        raise RuntimeError("boom")

    with pytest.raises(RuntimeError):
        _wrapped(body)()
    assert "claimId" not in table.row()
    assert _REAL_REQUIRE(SESSION, "activate_agents").claim_id


def test_decorator_does_not_release_a_consumed_claim(table):
    _grant(table)
    _bind()

    def body():
        _REAL_CONSUME(_REAL_REQUIRE(SESSION, "activate_agents"))
        return "ok"

    before = len(table.update_calls)
    assert _wrapped(body)() == "ok"
    assert table.update_calls[before:] == ["SET claimId = :c, claimUntil = :until"]
    assert table.row() is None


def test_decorator_keeps_the_signature_and_docstring():
    @consent.releases_unconsumed_consent
    def sample(a: int, b: str = "x") -> str:
        """Doc."""
        return b

    import inspect
    assert list(inspect.signature(sample).parameters) == ["a", "b"]
    assert sample.__doc__ == "Doc."
    assert sample.__name__ == "sample"


def test_every_tool_that_requires_consent_is_wrapped():
    """A new privileged tool cannot forget the release."""
    root = os.path.join(os.path.dirname(__file__), "..", "tools")
    missing = []
    seen = 0
    for fname in ("postfab.py", "fabricate.py"):
        tree = ast.parse(open(os.path.join(root, fname)).read())
        for node in ast.walk(tree):
            if not isinstance(node, ast.FunctionDef):
                continue
            calls = any(
                isinstance(n, ast.Call) and getattr(n.func, "id", "") == "require_consent"
                for n in ast.walk(node)
            )
            if not calls:
                continue
            seen += 1
            names = {getattr(d, "id", getattr(d, "attr", "")) for d in node.decorator_list}
            if "releases_unconsumed_consent" not in names:
                missing.append(f"{fname}:{node.name}")
    assert seen == 7
    assert missing == []


# ── the privileged tools ────────────────────────────────────────────────────


@pytest.fixture
def activation(monkeypatch, table):
    store = {SESSION: {"stage": "built"}}
    monkeypatch.setattr(postfab, "get_postfab_marker", lambda sid: dict(store.get(sid, {})))
    monkeypatch.setattr(
        postfab, "set_postfab_marker",
        lambda sid, **upd: store.setdefault(sid, {}).update(upd) or dict(store[sid]),
    )
    monkeypatch.setattr(postfab, "_propose_app_name", lambda sid: "Acme Claims")
    # The success path writes progress through boto3: keep every test off AWS.
    monkeypatch.setattr(postfab, "_internal_update_progress", lambda *a, **k: "")
    return mock.MagicMock()


_OK = {"intakeActivateProjectAgents": {
    "activated": ["A"], "failed": [], "alreadyActive": [], "matchedBy": "sessionId",
}}


def test_parallel_tool_calls_run_the_privileged_mutation_once(table, activation, monkeypatch):
    """The attack: one click, N concurrent activate_agents calls in one turn."""
    _grant(table)
    table.get_barrier = threading.Barrier(3)
    running = threading.Event()

    def execute(*_a, **_kw):
        running.set()
        time.sleep(0.2)  # the work is still running when the others arrive
        return _OK

    activation.side_effect = execute
    monkeypatch.setattr(postfab.appsync_client, "execute", activation)

    def call(_):
        _bind()
        try:
            return json.loads(postfab.activate_agents())
        except ConsentRequired:
            return {"raised": True}  # a run that was not refused fails at consume

    with ThreadPoolExecutor(max_workers=3) as pool:
        results = list(pool.map(call, range(3)))

    assert activation.call_count == 1
    assert sum(1 for r in results if r.get("ok")) == 1
    assert sum(1 for r in results if r.get("status") == "consent_required") == 2
    assert table.row() is None  # the one run consumed the click


def test_failed_run_releases_the_claim_and_the_retry_needs_no_new_click(
    table, activation, monkeypatch,
):
    _grant(table)
    activation.side_effect = [AppSyncError("Unavailable", "boom"), _OK]
    monkeypatch.setattr(postfab.appsync_client, "execute", activation)
    _bind()

    first = json.loads(postfab.activate_agents())
    assert first["ok"] is False and first["status"] != "consent_required"
    assert table.row() is not None and "claimId" not in table.row()

    second = json.loads(postfab.activate_agents())
    assert second["ok"] is True
    assert activation.call_count == 2
    assert table.row() is None


def test_a_run_that_raises_releases_the_claim(table, activation, monkeypatch):
    _grant(table)
    activation.side_effect = [RuntimeError("boom"), _OK]
    monkeypatch.setattr(postfab.appsync_client, "execute", activation)
    _bind()

    with pytest.raises(RuntimeError):
        postfab.activate_agents()
    assert "claimId" not in table.row()
    assert json.loads(postfab.activate_agents())["ok"] is True


def test_wrapping_does_not_change_the_tool_specs():
    names = {
        "activate_agents": postfab, "create_agent_app": postfab,
        "generate_process_blueprint": postfab, "import_blueprint_to_app": postfab,
        "plan_fabrication": fabricate, "confirm_fabrication_plan": fabricate,
        "retry_failed_fabrication": fabricate,
    }
    for name, mod in names.items():
        spec = getattr(mod, name).tool_spec
        assert spec["name"] == name
        assert spec["description"]
        assert "inputSchema" in spec
