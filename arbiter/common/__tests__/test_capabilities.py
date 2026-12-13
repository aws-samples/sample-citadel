"""CIT-784: ``common.capabilities``, the helper through which agent code calls
a platform capability broker (design 8ad07887, question C1 A).

The helper takes a role ARN and a function URL, so these tests pin what keeps
it from becoming a general signed HTTP client: only a ``citadel-int-<uuid>``
role and only a Lambda function URL are accepted, and every other input is
refused before any STS or HTTP call. No test reaches AWS: ``boto3`` and
``requests`` inside the module are replaced by mocks, and signing is local.
"""

from __future__ import annotations

import ast
import json
import os
import re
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

INTEGRATION_ID = "0b6f2f5e-3c1a-4d7e-9a52-6d1f0c8e4a17"
ROLE_ARN = f"arn:aws:iam::123456789012:role/citadel-int-{INTEGRATION_ID}"
URL = "https://abcdefghijklmnopqrstuvwxyz012345.lambda-url.eu-west-1.on.aws/"

ACCESS_KEY = "ASIAEXAMPLEEXAMPLE0"
SECRET_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
SESSION_TOKEN = "FwoGZXIvYXdzEXAMPLESESSIONTOKEN"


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
    """boto3 and requests of the module replaced; returns (sts, post)."""
    sts = MagicMock(name="sts")
    sts.assume_role.return_value = {
        "Credentials": {
            "AccessKeyId": ACCESS_KEY,
            "SecretAccessKey": SECRET_KEY,
            "SessionToken": SESSION_TOKEN,
        }
    }
    boto3_mock = MagicMock(name="boto3")
    boto3_mock.client.return_value = sts
    post = MagicMock(name="post", return_value=_Response())
    requests_mock = MagicMock(name="requests")
    requests_mock.post = post
    monkeypatch.setattr(capabilities, "boto3", boto3_mock)
    monkeypatch.setattr(capabilities, "requests", requests_mock)
    return boto3_mock, sts, post


def _nothing_was_sent(aws):
    boto3_mock, sts, post = aws
    assert boto3_mock.client.call_count == 0
    assert sts.assume_role.call_count == 0
    assert post.call_count == 0


class TestCall:
    def test_assumes_the_integration_role_in_the_region_of_the_url(self, aws):
        boto3_mock, sts, _ = aws
        call_capability(ROLE_ARN, URL, {"op": "x"})
        boto3_mock.client.assert_called_once_with("sts", region_name="eu-west-1")
        kwargs = sts.assume_role.call_args.kwargs
        assert kwargs["RoleArn"] == ROLE_ARN
        assert re.fullmatch(r"[\w+=,.@-]{2,64}", kwargs["RoleSessionName"])
        assert kwargs["DurationSeconds"] == 900

    def test_posts_the_json_body_once_to_the_url_without_redirects(self, aws):
        _, _, post = aws
        result = call_capability(ROLE_ARN, URL, {"endpoint": "crm", "path": "/a"})
        assert result == {"ok": True}
        assert post.call_count == 1
        args, kwargs = post.call_args
        assert args[0] == URL
        assert json.loads(kwargs["data"]) == {"endpoint": "crm", "path": "/a"}
        assert kwargs["allow_redirects"] is False
        assert kwargs["stream"] is True
        assert kwargs["timeout"] == 30.0

    def test_signs_with_sigv4_for_lambda_using_the_assumed_credentials(self, aws):
        _, _, post = aws
        call_capability(ROLE_ARN, URL, {"op": "x"})
        headers = post.call_args.kwargs["headers"]
        auth = headers["Authorization"]
        assert auth.startswith("AWS4-HMAC-SHA256 ")
        assert f"Credential={ACCESS_KEY}/" in auth
        assert "/eu-west-1/lambda/aws4_request" in auth
        assert headers["X-Amz-Security-Token"] == SESSION_TOKEN

    def test_signature_equals_the_one_botocore_makes_for_the_same_request(self, aws):
        _, _, post = aws
        call_capability(ROLE_ARN, URL, {"op": "x"})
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
        assert call_capability(ROLE_ARN, URL, {}) == {"items": [1, 2], "n": 2}

    def test_closes_the_response(self, aws):
        _, _, post = aws
        response = _Response()
        post.return_value = response
        call_capability(ROLE_ARN, URL, {})
        assert response.closed is True

    def test_session_names_differ_between_calls(self, aws):
        _, sts, _ = aws
        call_capability(ROLE_ARN, URL, {})
        call_capability(ROLE_ARN, URL, {})
        names = {c.kwargs["RoleSessionName"] for c in sts.assume_role.call_args_list}
        assert len(names) == 2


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

BAD_ROLES = [
    f"arn:aws:iam::123456789012:role/citadel-ds-{INTEGRATION_ID}",
    f"arn:aws:iam::123456789012:role/citadel-agent-{INTEGRATION_ID}",
    f"arn:aws:iam::123456789012:role/other/citadel-int-{INTEGRATION_ID}",
    f"arn:aws:iam::123456789012:role/citadel-int-{INTEGRATION_ID.upper()}",
    f"arn:aws:iam::123456789012:role/citadel-int-{INTEGRATION_ID}x",
    f"arn:aws:iam::123456789012:role/citadel-int-{INTEGRATION_ID}\n",
    f"arn:aws:iam::12345678901:role/citadel-int-{INTEGRATION_ID}",
    f"arn:aws:iam::\u0661\u0662\u0663\u0664\u0665\u0666\u0667\u0668\u0669\u0660\u0661\u0662:role/citadel-int-{INTEGRATION_ID}",
    f"arn:aws:iam::123456789012:user/citadel-int-{INTEGRATION_ID}",
    f"arn:aws:sts::123456789012:assumed-role/citadel-int-{INTEGRATION_ID}/s",
    "arn:aws:iam::123456789012:role/citadel-int-*",
    "arn:aws:iam::123456789012:role/citadel-int-",
    "arn:aws:iam::123456789012:role/Admin",
    f"citadel-int-{INTEGRATION_ID}",
    "",
    None,
    7,
]


class TestRefusalsBeforeAnySend:
    @pytest.mark.parametrize("url", BAD_URLS)
    def test_refuses_a_url_that_is_not_a_lambda_function_url(self, aws, url):
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, url, {})
        assert err.value.code == "invalid_url"
        _nothing_was_sent(aws)

    @pytest.mark.parametrize("role", BAD_ROLES)
    def test_refuses_a_role_that_is_not_an_integration_role(self, aws, role):
        with pytest.raises(CapabilityCallError) as err:
            call_capability(role, URL, {})
        assert err.value.code == "invalid_role"
        _nothing_was_sent(aws)

    @pytest.mark.parametrize(
        "request_body",
        [None, [], "text", 1, {"a": {1, 2}}, {"a": float("nan")}, {1: "x"}],
    )
    def test_refuses_a_request_that_is_not_a_json_object(self, aws, request_body):
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, URL, request_body)
        assert err.value.code == "invalid_request"
        _nothing_was_sent(aws)

    def test_refuses_a_request_above_the_broker_limit(self, aws):
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, URL, {"blob": "a" * (256 * 1024)})
        assert err.value.code == "request_too_large"
        _nothing_was_sent(aws)

    def test_accepts_a_request_just_below_the_broker_limit(self, aws):
        call_capability(ROLE_ARN, URL, {"blob": "a" * (256 * 1024 - 20)})
        assert aws[2].call_count == 1

    @pytest.mark.parametrize("timeout", [0, -1, 301, float("nan"), float("inf"), True, "5", None])
    def test_refuses_an_unusable_timeout(self, aws, timeout):
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, URL, {}, timeout=timeout)
        assert err.value.code == "invalid_timeout"
        _nothing_was_sent(aws)


class TestFailures:
    @pytest.mark.parametrize(
        "status,code",
        [(403, "forbidden"), (429, "rate_limited"), (429, "daily_cap"), (502, "capability_failed")],
    )
    def test_a_refusal_of_the_broker_raises_with_its_status_and_code(self, aws, status, code):
        aws[2].return_value = _Response(status, json.dumps({"error": code}).encode())
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, URL, {})
        assert (err.value.status, err.value.code) == (status, code)

    def test_a_failed_answer_without_a_usable_code_gets_a_fixed_code(self, aws):
        aws[2].return_value = _Response(500, b"<html>" + b"x" * 500)
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, URL, {})
        assert (err.value.status, err.value.code) == (500, "capability_error")

    def test_an_error_code_from_the_wire_is_cut_to_a_short_token(self, aws):
        aws[2].return_value = _Response(400, json.dumps({"error": "x y\nz" * 40}).encode())
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, URL, {})
        assert err.value.code == "capability_error"

    def test_an_answer_that_is_not_json_is_refused(self, aws):
        aws[2].return_value = _Response(200, b"not json")
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, URL, {})
        assert err.value.code == "bad_response"

    def test_an_answer_above_the_size_cap_is_refused(self, aws):
        aws[2].return_value = _Response(200, b'"' + b"a" * (6 * 1024 * 1024) + b'"')
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, URL, {})
        assert err.value.code == "response_too_large"

    def test_a_failed_role_assumption_sends_nothing(self, aws):
        _, sts, post = aws
        sts.assume_role.side_effect = RuntimeError(f"boom {SECRET_KEY}")
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, URL, {})
        assert err.value.code == "assume_role_failed"
        assert post.call_count == 0

    def test_a_transport_failure_is_a_fixed_code(self, aws):
        aws[2].side_effect = RuntimeError("connection reset")
        with pytest.raises(CapabilityCallError) as err:
            call_capability(ROLE_ARN, URL, {})
        assert err.value.code == "transport_failed"

    def test_no_error_carries_credentials(self, aws):
        _, sts, post = aws
        for setup in (
            lambda: setattr(sts.assume_role, "side_effect", RuntimeError(SECRET_KEY)),
            lambda: (
                setattr(sts.assume_role, "side_effect", None),
                setattr(post, "side_effect", RuntimeError(f"{SECRET_KEY} {SESSION_TOKEN}")),
            ),
        ):
            setup()
            with pytest.raises(CapabilityCallError) as err:
                call_capability(ROLE_ARN, URL, {})
            text = "".join(traceback.format_exception(err.value))
            assert SECRET_KEY not in text and SESSION_TOKEN not in text


class TestModuleSurface:
    """The validator admits this module to agent code, so what it binds counts."""

    def _imports(self):
        tree = ast.parse(open(capabilities.__file__, encoding="utf-8").read())
        found = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                found += [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                assert not node.level
                found.append(node.module)
        return found

    def test_every_import_is_one_the_validator_allows_in_agent_code(self):
        refused = [m for m in self._imports() if not code_validation._module_allowed(m)]
        assert refused == []

    def _identifiers(self):
        tree = ast.parse(open(capabilities.__file__, encoding="utf-8").read())
        names = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Name):
                names.add(node.id)
            elif isinstance(node, ast.Attribute):
                names.add(node.attr)
        return names

    def test_it_reads_no_environment_variable(self):
        assert not {"environ", "getenv", "os"} & self._identifiers()

    def test_it_names_no_file_or_process_facility(self):
        tree = ast.parse(open(capabilities.__file__, encoding="utf-8").read())
        called = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)}
        assert not {"open", "eval", "exec", "compile", "__import__"} & called
