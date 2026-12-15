"""CIT-784: the validator admits exactly one new module, ``common.capabilities``.

The allowlist stays an allowlist. The helper the agent code calls to reach a
capability broker is the only addition; everything that was refused before
(the stdlib network and mail modules, ``open``, the rest of ``common``) still
is, and so is every sibling or submodule spelling of the new entry.
"""

import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from code_validation import (  # noqa: E402
    ALLOWED_MODULES,
    GeneratedCodeRejected,
    validate_generated_code,
)

CALL = (
    "from common.capabilities import call_capability, CapabilityCallError\n"
    "def run(role_arn, url, payload):\n"
    "    try:\n"
    "        return call_capability(role_arn, url, payload, timeout=20)\n"
    "    except CapabilityCallError as exc:\n"
    "        return {'error': exc.code}\n"
)

ACCEPTED = [
    CALL,
    "import common.capabilities\nx = common.capabilities.call_capability",
    "import common.capabilities as cap\nx = cap.call_capability",
    "from common import capabilities\nx = capabilities.call_capability",
]

STILL_REFUSED = [
    "import urllib.request",
    "from urllib import request",
    "from urllib.request import urlopen",
    "import smtplib",
    "import imaplib",
    "import email",
    "import socket",
    "import io",
    "open('/etc/passwd').read()",
    "import subprocess",
    # the rest of the shared package and any spelling around the new entry
    "import common",
    "import common.tenant_guard",
    "from common.tenant_guard import require_same_org",
    "from common import tenant_guard",
    "import common.capabilities.sub",
    "import common.capabilities_extra",
    "from common.capabilities.sub import x",
    "import capabilities",
    "from common.capabilities import *",
    "from .capabilities import call_capability",
]


@pytest.mark.parametrize("source", ACCEPTED)
def test_code_that_imports_the_helper_validates(source):
    validate_generated_code(source)


@pytest.mark.parametrize("source", STILL_REFUSED)
def test_everything_else_is_still_refused(source):
    with pytest.raises(GeneratedCodeRejected):
        validate_generated_code(source)


def test_the_helper_is_the_only_common_module_besides_the_marshaller():
    common = {m for m in ALLOWED_MODULES if m == "common" or m.startswith("common.")}
    assert common == {"common.ddb_marshalling", "common.capabilities"}


def test_the_helper_is_an_exact_entry_not_a_package():
    from code_validation import _ALLOWED_PACKAGES

    assert "common.capabilities" in ALLOWED_MODULES
    assert "common" not in _ALLOWED_PACKAGES
    assert "common.capabilities" not in _ALLOWED_PACKAGES
