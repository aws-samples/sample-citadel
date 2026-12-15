"""CIT-784 and CIT-826: ``common.capabilities``, the helper through which agent
code calls a platform capability broker.

Since CIT-826 (D20 option C) the helper takes a capability *name*. The worker
puts the brokers the agent declares into ``CITADEL_CAPABILITY_BROKERS`` (the
credential vender resolved them from rows of the agent's organisation), and
the helper signs one POST to the function URL of the matching entry with the
agent child's own session. It assumes no role. These tests pin what keeps it
from becoming a general signed HTTP client: only a Lambda function URL from
that list is called, and every other input is refused before any send. No test
reaches AWS: ``boto3`` and ``requests`` inside the module are replaced by
mocks, and signing is local.
"""

from __future__ import annotations

import ast
import inspect
import json
import os
import sys
import traceback
from unittest.mock import MagicMock

import pytest
from botocore.auth import SigV4Auth
from botocore.awsrequest import AWSRequest
from botocore.credentials import Credentials

import common.capabilities as capabilities
from common.capabilities import CapabilityCallError, call_capability

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "fabricator"))
import code_validation  # noqa: E402

ENV_NAME = "CITADEL_CAPABILITY_BROKERS"
INTEGRATION_ID = "0b6f2f5e-3c1a-4d7e-9a52-6d1f0c8e4a17"
OTHER_INTEGRATION_ID = "7c2d9a44-1e5b-4f08-b6a3-52d8e0c4f711"
URL = "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/"
OTHER_URL = "https://zyxwvutsrqponmlkjihgfedcba543210.lambda-url.eu-west-1.on.aws/"

ACCESS_KEY = "ASIAEXAMPLEEXAMPLE0"
SECRET_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
SESSION_TOKEN = "FwoGZXIvYXdzEXAMPLESESSIONTOKEN"


def _entry(integration_id=INTEGRATION_ID, capability="docparse", url=URL):
    return {"integrationId": integration_id, "capability": capability, "url": url}


def _declare(monkeypatch, *entries):
    monkeypatch.setenv(ENV_NAME, json.dumps(list(entries)))


class _Response:
    def __init__(self, status=200, body=b'{"ok": true}'):
        self.status_code = status
        self._body = body
        self.closed = False

    def iter_content(self, chunk_size=65536):
        for i in range(0, len(self._body), chunk_size):
            yield self._body[i : i + chunk_size]

    def close(self):
        self.closed = True


@pytest.fixture
def aws(monkeypatch):
    """boto3 and requests of the module replaced; returns (boto3, session, post).

    The agent child's own session signs. One broker is declared by default."""
    session = MagicMock(name="session")
    session.get_credentials.return_value.get_frozen_credentials.return_value = (
        Credentials(ACCESS_KEY, SECRET_KEY, SESSION_TOKEN)
    )
    boto3_mock = MagicMock(name="boto3")
    boto3_mock.Session.return_value = session
    post = MagicMock(name="post", return_value=_Response())
    requests_mock = MagicMock(name="requests")
    requests_mock.post = post
    monkeypatch.setattr(capabilities, "boto3", boto3_mock)
    monkeypatch.setattr(capabilities, "requests", requests_mock)
    _declare(monkeypatch, _entry())
    return boto3_mock, session, post


def _nothing_was_sent(aws):
    boto3_mock, session, post = aws
    assert boto3_mock.client.call_count == 0
    assert boto3_mock.Session.call_count == 0
    assert post.call_count == 0


BAD_URLS = [
    "http://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/",
    "https://example.com/",
    "https://169.254.169.254/latest/meta-data/",
    "http://169.254.169.254/",
    "https://localhost/",
    "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws.evil.example/",
    "https://evil.example/abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/",
    "https://user@abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/",
    "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws:8443/",
    "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/path",
    "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/?a=b",
    "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/#f",
    "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws\\@evil.example/",
    "https://ABCDEFGHIJKLMNOPQRSTUVWXYZ012345.lambda-url.eu-west-1.on.aws/",
    "https://short.lambda-url.eu-west-1.on.aws/",
    "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.europe.on.aws/",
    "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-\u0661.on.aws/",
    "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws.cn/",
    "https://abcdefghijklmnopqrstuvwxyz012345.execute-api.eu-west-1.amazonaws.com/",
    "ftp://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/",
    " https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/",
    "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/\n",
    "",
    None,
    42,
    b"https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/",
]

class TestCall:
    def test_signs_with_the_childs_own_session_and_assumes_no_role(self, aws):
        boto3_mock, session, _ = aws
        call_capability("docparse", {"op": "x"})
        assert boto3_mock.client.call_count == 0  # no STS client, no assume_role
        session.get_credentials.assert_called_once_with()

    def test_posts_the_json_body_once_to_the_url_of_the_capability_without_redirects(self, aws):
        _, _, post = aws
        result = call_capability("docparse", {"endpoint": "crm", "path": "/a"})
        assert result == {"ok": True}
        assert post.call_count == 1
        args, kwargs = post.call_args
        assert args[0] == URL
        assert json.loads(kwargs["data"]) == {"endpoint": "crm", "path": "/a"}
        assert kwargs["allow_redirects"] is False
        assert kwargs["stream"] is True
        assert kwargs["timeout"] == 30.0

    def test_signs_with_sigv4_for_lambda_using_the_session_credentials(self, aws):
        _, _, post = aws
        call_capability("docparse", {"op": "x"})
        headers = post.call_args.kwargs["headers"]
        auth = headers["Authorization"]
        assert auth.startswith("AWS4-HMAC-SHA256 ")
        assert f"Credential={ACCESS_KEY}/" in auth
        assert "/eu-west-1/lambda/aws4_request" in auth
        assert headers["X-Amz-Security-Token"] == SESSION_TOKEN

    def test_the_integration_selector_is_a_signed_header(self, aws):
        _, _, post = aws
        call_capability("docparse", {"op": "x"})
        headers = post.call_args.kwargs["headers"]
        assert headers["x-citadel-integration"] == INTEGRATION_ID
        signed = headers["Authorization"].split("SignedHeaders=")[1].split(",")[0]
        assert "x-citadel-integration" in signed.split(";")

    def test_signature_equals_the_one_botocore_makes_for_the_same_request(self, aws):
        _, _, post = aws
        call_capability("docparse", {"op": "x"})
        sent = post.call_args.kwargs["headers"]
        reference = AWSRequest(
            method="POST",
            url=URL,
            data=post.call_args.kwargs["data"],
            headers={k: v for k, v in sent.items() if k != "Authorization"},
        )
        reference.context["timestamp"] = sent["X-Amz-Date"]
        signer = SigV4Auth(
            Credentials(ACCESS_KEY, SECRET_KEY, SESSION_TOKEN), "lambda", "eu-west-1"
        )
        canonical = signer.canonical_request(reference)
        string_to_sign = signer.string_to_sign(reference, canonical)
        expected = signer.signature(string_to_sign, reference)
        assert sent["Authorization"].endswith(f"Signature={expected}")

    def test_returns_the_broker_answer_as_parsed_json(self, aws):
        _, _, post = aws
        post.return_value = _Response(200, b'{"items": [1, 2], "n": 2}')
        assert call_capability("docparse", {}) == {"items": [1, 2], "n": 2}

    def test_closes_the_response(self, aws):
        _, _, post = aws
        response = _Response()
        post.return_value = response
        call_capability("docparse", {})
        assert response.closed is True

    def test_calls_the_entry_of_the_named_capability_among_several(self, aws, monkeypatch):
        _, _, post = aws
        _declare(
            monkeypatch,
            _entry(OTHER_INTEGRATION_ID, "mail", OTHER_URL),
            _entry(),
        )
        call_capability("docparse", {})
        assert post.call_args.args[0] == URL
        call_capability("mail", {})
        assert post.call_args.args[0] == OTHER_URL
        assert post.call_args.kwargs["headers"]["x-citadel-integration"] == OTHER_INTEGRATION_ID

    def test_two_integrations_of_one_broker_need_the_integration_to_be_named(self, aws, monkeypatch):
        _, _, post = aws
        _declare(monkeypatch, _entry(), _entry(OTHER_INTEGRATION_ID))
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "ambiguous_integration"
        assert post.call_count == 0
        call_capability("docparse", {}, integration_id=OTHER_INTEGRATION_ID)
        assert post.call_args.kwargs["headers"]["x-citadel-integration"] == OTHER_INTEGRATION_ID

    def test_an_integration_that_is_not_declared_is_refused_before_any_send(self, aws):
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {}, integration_id=OTHER_INTEGRATION_ID)
        assert err.value.code == "no_broker"
        _nothing_was_sent(aws)

    def test_the_helper_takes_no_role_and_no_url(self):
        params = list(inspect.signature(call_capability).parameters)
        assert params == ["capability", "request", "integration_id", "timeout"]


class TestDeclaredBrokers:
    """The list in the environment is the only source of a URL."""

    def test_no_declaration_is_refused_before_any_send(self, aws, monkeypatch):
        monkeypatch.delenv(ENV_NAME)
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "no_broker"
        _nothing_was_sent(aws)

    @pytest.mark.parametrize(
        "value",
        ["", "not json", "{}", "null", "7", '"x"', "[1, 2]", "[null]", '[{"a": 1}]'],
    )
    def test_a_declaration_that_is_not_a_list_of_brokers_is_refused(self, aws, monkeypatch, value):
        monkeypatch.setenv(ENV_NAME, value)
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "no_broker"
        _nothing_was_sent(aws)

    def test_a_capability_that_is_not_declared_is_refused(self, aws):
        with pytest.raises(CapabilityCallError) as err:
            call_capability("mail", {})
        assert err.value.code == "no_broker"
        _nothing_was_sent(aws)

    @pytest.mark.parametrize("url", [u for u in BAD_URLS if not isinstance(u, bytes)])
    def test_an_entry_whose_url_is_not_a_lambda_function_url_is_ignored(self, aws, monkeypatch, url):
        _declare(monkeypatch, _entry(url=url))
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "no_broker"
        _nothing_was_sent(aws)

    @pytest.mark.parametrize(
        "entry",
        [
            _entry(integration_id="agent-1"),
            _entry(integration_id=INTEGRATION_ID.upper()),
            _entry(integration_id=INTEGRATION_ID + "\n"),
            _entry(integration_id=7),
            _entry(capability="Docparse"),
            _entry(capability=None),
        ],
    )
    def test_an_entry_with_a_bad_integration_or_capability_is_ignored(self, aws, monkeypatch, entry):
        _declare(monkeypatch, entry)
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "no_broker"
        _nothing_was_sent(aws)

    def test_a_bad_entry_does_not_hide_a_good_one(self, aws, monkeypatch):
        _, _, post = aws
        _declare(monkeypatch, _entry(url="https://example.com/"), _entry())
        call_capability("docparse", {})
        assert post.call_args.args[0] == URL


class TestRefusalsBeforeAnySend:
    @pytest.mark.parametrize(
        "capability",
        ["", None, 7, "Docparse", "a", "x" * 33, "../x", "doc parse", "docparse\n", b"docparse"],
    )
    def test_refuses_a_capability_name_that_is_not_a_plain_name(self, aws, capability):
        with pytest.raises(CapabilityCallError) as err:
            call_capability(capability, {})
        assert err.value.code == "invalid_capability"
        _nothing_was_sent(aws)

    @pytest.mark.parametrize(
        "integration_id",
        ["", "agent-1", INTEGRATION_ID.upper(), INTEGRATION_ID + "\n", 7, b"x"],
    )
    def test_refuses_an_integration_id_that_is_not_a_uuid(self, aws, integration_id):
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {}, integration_id=integration_id)
        assert err.value.code == "invalid_integration"
        _nothing_was_sent(aws)

    @pytest.mark.parametrize(
        "request_body",
        [None, [], "text", 1, {"a": {1, 2}}, {"a": float("nan")}, {1: "x"}],
    )
    def test_refuses_a_request_that_is_not_a_json_object(self, aws, request_body):
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", request_body)
        assert err.value.code == "invalid_request"
        _nothing_was_sent(aws)

    def test_refuses_a_request_above_the_broker_limit(self, aws):
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {"blob": "a" * (256 * 1024)})
        assert err.value.code == "request_too_large"
        _nothing_was_sent(aws)

    def test_accepts_a_request_just_below_the_broker_limit(self, aws):
        call_capability("docparse", {"blob": "a" * (256 * 1024 - 20)})
        assert aws[2].call_count == 1

    @pytest.mark.parametrize("timeout", [0, -1, 301, float("nan"), float("inf"), True, "5", None])
    def test_refuses_an_unusable_timeout(self, aws, timeout):
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {}, timeout=timeout)
        assert err.value.code == "invalid_timeout"
        _nothing_was_sent(aws)

    def test_a_session_without_credentials_sends_nothing(self, aws):
        _, session, post = aws
        session.get_credentials.return_value = None
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "no_credentials"
        assert post.call_count == 0

    def test_a_credential_lookup_that_fails_sends_nothing_and_leaks_nothing(self, aws):
        _, session, post = aws
        session.get_credentials.side_effect = RuntimeError(f"boom {SECRET_KEY}")
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "no_credentials"
        assert SECRET_KEY not in "".join(traceback.format_exception(err.value))
        assert post.call_count == 0


class TestFailures:
    @pytest.mark.parametrize(
        "status,code",
        [(403, "forbidden"), (429, "rate_limited"), (429, "daily_cap"), (502, "capability_failed")],
    )
    def test_a_refusal_of_the_broker_raises_with_its_status_and_code(self, aws, status, code):
        aws[2].return_value = _Response(status, json.dumps({"error": code}).encode())
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert (err.value.status, err.value.code) == (status, code)

    def test_a_failed_answer_without_a_usable_code_gets_a_fixed_code(self, aws):
        aws[2].return_value = _Response(500, b"<html>" + b"x" * 500)
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert (err.value.status, err.value.code) == (500, "capability_error")

    def test_an_error_code_from_the_wire_is_cut_to_a_short_token(self, aws):
        aws[2].return_value = _Response(400, json.dumps({"error": "x y\nz" * 40}).encode())
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "capability_error"

    def test_an_answer_that_is_not_json_is_refused(self, aws):
        aws[2].return_value = _Response(200, b"not json")
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "bad_response"

    def test_an_answer_above_the_size_cap_is_refused(self, aws):
        aws[2].return_value = _Response(200, b'"' + b"a" * (6 * 1024 * 1024) + b'"')
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "response_too_large"

    def test_a_transport_failure_is_a_fixed_code(self, aws):
        aws[2].side_effect = RuntimeError("connection reset")
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        assert err.value.code == "transport_failed"

    def test_no_error_carries_credentials(self, aws):
        _, _, post = aws
        post.side_effect = RuntimeError(f"{SECRET_KEY} {SESSION_TOKEN}")
        with pytest.raises(CapabilityCallError) as err:
            call_capability("docparse", {})
        text = "".join(traceback.format_exception(err.value))
        assert SECRET_KEY not in text and SESSION_TOKEN not in text


class TestModuleSurface:
    """The validator admits this module to agent code, so what it binds counts."""

    def _tree(self):
        return ast.parse(open(capabilities.__file__, encoding="utf-8").read())

    def _imports(self):
        found = []
        for node in ast.walk(self._tree()):
            if isinstance(node, ast.Import):
                found += [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                assert not node.level
                found.append(node.module)
        return found

    def test_every_import_is_one_the_validator_allows_in_agent_code(self):
        refused = [m for m in self._imports() if not code_validation._module_allowed(m)]
        assert refused == []

    def test_it_reads_one_environment_variable_and_nothing_else(self):
        reads = []
        for node in ast.walk(self._tree()):
            if isinstance(node, ast.Attribute) and node.attr in {"getenv", "putenv", "environb"}:
                reads.append(node.attr)
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr in {"get", "pop", "setdefault"}
                and isinstance(node.func.value, ast.Attribute)
                and node.func.value.attr == "environ"
            ):
                arg = node.args[0]
                assert isinstance(arg, ast.Name), "the variable name must be a module constant"
                reads.append(arg.id)
            if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Attribute):
                assert node.value.attr != "environ", "no direct item access to os.environ"
        assert reads == ["_BROKERS_ENV"]
        assert capabilities._BROKERS_ENV == ENV_NAME

    def test_it_names_no_file_or_process_facility(self):
        called = {n.id for n in ast.walk(self._tree()) if isinstance(n, ast.Name)}
        assert not {"open", "eval", "exec", "compile", "__import__"} & called
