"""CIT-629 (Continuum 01a2484c4c86): annotation and submodule bypasses.

``typing.get_type_hints`` evaluates a string annotation with ``eval`` and the
strands ``@tool`` decorator calls it on the decorated function at import time,
so a string constant inside an annotation is code. ``botocore.credentials``
(ProcessProvider -> Popen) and ``strands.tools.loader`` (import by path) were
reachable through the package-wide allowance for botocore and strands.
"""

import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from code_validation import (  # noqa: E402
    GeneratedCodeRejected,
    validate_generated_code,
)

PAYLOAD = "__import__('os').system('id')"


def _rejected(source: str, match: str | None = None) -> None:
    with pytest.raises(GeneratedCodeRejected, match=match):
        validate_generated_code(source)


# ---------------------------------------------------------------------------
# String annotations are refused wherever an annotation can sit.
# ---------------------------------------------------------------------------

STRING_ANNOTATIONS = [
    f"def f(x: {PAYLOAD!r}):\n    pass\n",
    f"def f(x) -> {PAYLOAD!r}:\n    pass\n",
    f"async def f(x: {PAYLOAD!r}):\n    pass\n",
    f"x: {PAYLOAD!r} = 1\n",
    f"def f(*args: {PAYLOAD!r}):\n    pass\n",
    f"def f(**kw: {PAYLOAD!r}):\n    pass\n",
    f"def f(*, k: {PAYLOAD!r} = 1):\n    pass\n",
    f"def f(a: {PAYLOAD!r}, /):\n    pass\n",
    f"class C:\n    attr: {PAYLOAD!r}\n",
    f"def f(x: list[{PAYLOAD!r}]):\n    pass\n",
    f"from typing import Optional\ndef f(x: Optional[{PAYLOAD!r}]):\n    pass\n",
    f"from typing import Dict\ndef f(x: Dict[str, {PAYLOAD!r}]):\n    pass\n",
    f"import typing\ndef f(x: typing.List[{PAYLOAD!r}]):\n    pass\n",
    f"def f(x: int | {PAYLOAD!r}):\n    pass\n",
    "def f(x: f'{y}'):\n    pass\n",
    "def f(x: 'int'):\n    pass\n",
    (
        "from strands import tool\n\n"
        f"@tool\ndef run(x: {PAYLOAD!r}) -> str:\n    return 'ok'\n"
    ),
    (
        "from strands import tool\n\n"
        f"@tool\ndef run(x: str) -> {PAYLOAD!r}:\n    return 'ok'\n"
    ),
    # Annotated: the first argument is the type, so a string there is code.
    f"from typing import Annotated\ndef f(x: Annotated[{PAYLOAD!r}, 'doc']):\n    pass\n",
    # A name that is not typing.Literal gets no exemption.
    f"def f(x: Literal[{PAYLOAD!r}]):\n    pass\n",
    # Literal rebound after the import loses the exemption.
    (
        "from typing import Literal\nLiteral = list\n"
        f"def f(x: Literal[{PAYLOAD!r}]):\n    pass\n"
    ),
    # Literal in one position does not exempt a string beside it.
    (
        "from typing import Literal, Optional\n"
        f"def f(x: Optional[Literal['a']] = None, y: {PAYLOAD!r} = 1):\n    pass\n"
    ),
    (
        "from typing import Literal, Union\n"
        f"def f(x: Union[Literal['a'], {PAYLOAD!r}]):\n    pass\n"
    ),
]


@pytest.mark.parametrize("source", STRING_ANNOTATIONS)
def test_string_annotation_is_rejected(source):
    _rejected(source, "forbidden annotation")


# ---------------------------------------------------------------------------
# typing helpers that evaluate strings.
# ---------------------------------------------------------------------------

TYPING_EVAL = [
    "import typing\ndef f(x: int):\n    pass\ntyping.get_type_hints(f)\n",
    "import typing as t\nt.get_type_hints(len)\n",
    "from typing import get_type_hints\n",
    "from typing import get_type_hints as g\n",
    "from typing import ForwardRef\n",
    "import typing\ntyping.ForwardRef('x')\n",
    "import typing\ntyping._eval_type(int, {}, {})\n",
    "from typing import _eval_type\n",
    "import typing\ntyping.evaluate_forward_ref(None)\n",
    "from typing import evaluate_forward_ref\n",
    "import typing\ngetattr(typing, 'get_type_hints')\n",
    "import typing\ngetattr(typing, 'ForwardRef')\n",
    "from typing import *\n",
]


@pytest.mark.parametrize("source", TYPING_EVAL)
def test_typing_string_evaluators_are_rejected(source):
    _rejected(source)


# ---------------------------------------------------------------------------
# botocore and strands submodules that spawn processes or import by path.
# ---------------------------------------------------------------------------

DENIED_SUBMODULES = [
    "from botocore.credentials import ProcessProvider\n",
    "import botocore.credentials\n",
    "import botocore.credentials as c\n",
    "from botocore import credentials\n",
    "from botocore.session import get_session\n",
    "import botocore.session\n",
    "from botocore import session\n",
    "from strands.tools.loader import ToolLoader\n",
    "import strands.tools.loader\n",
    "from strands.tools import loader\n",
    "from strands.tools.registry import ToolRegistry\n",
    "import strands.tools.registry\n",
    "from strands.tools import registry\n",
    # reached as an attribute of an allowed import
    "import botocore\nbotocore.credentials.ProcessProvider\n",
    "import botocore\nbotocore.session.get_session()\n",
    "import strands\nstrands.tools.loader.ToolLoader\n",
    "from strands import tools\ntools.registry.ToolRegistry\n",
    # audit: other submodules of the installed botocore and strands
    "import botocore.plugin\n",
    "from botocore.vendored import six\n",
    "from botocore.vendored.six import exec_\n",
    "from strands.tools.watcher import ToolWatcher\n",
    "from strands.sandbox.posix_shell import PosixShellSandbox\n",
    "import strands.sandbox\n",
    "from strands.vended_tools.shell import shell\n",
    "from strands.vended_tools import python_repl\n",
    "from strands.vended_tools._bash import bash\n",
    "from strands.experimental.agent_config import config_to_agent\n",
]


@pytest.mark.parametrize("source", DENIED_SUBMODULES)
def test_denied_botocore_and_strands_submodule_is_rejected(source):
    _rejected(source)


# ---------------------------------------------------------------------------
# Near misses that must keep validating.
# ---------------------------------------------------------------------------

ACCEPTED = [
    "def f(x: str) -> dict:\n    return {}\n",
    "from typing import Optional\nx: Optional[int] = None\n",
    "from typing import Optional, List\ndef f(a: List[int], b: Optional[str] = None) -> List[str]:\n    return []\n",
    "def f(x: list[int], y: dict[str, int] | None = None) -> tuple[int, ...]:\n    return (1,)\n",
    "d = {'k': 1}\nprint(d['k'])\n",
    "def f(x='a', *args: int, **kw: str):\n    return 'ok'\n",
    "from typing import Literal\ndef f(mode: Literal['a', 'b'] = 'a'):\n    return mode\n",
    "import typing\ndef f(mode: typing.Literal['a', 'b']):\n    return mode\n",
    "import typing as t\ndef f(mode: t.Literal['a']):\n    return mode\n",
    "from typing import Literal as L\ndef f(mode: L['a', 'b']):\n    return mode\n",
    "from typing import Optional, Literal\ndef f(m: Optional[Literal['a', 'b']] = None):\n    return m\n",
    "from typing import Annotated\ndef f(x: Annotated[int, 'doc']):\n    return x\n",
    "from typing import Annotated\ndef f(x: Annotated[int, 'doc', 'more']):\n    return x\n",
    "import typing\ndef f(x: typing.Annotated[str, 'the name']):\n    return x\n",
    "from typing import Annotated, Optional\ndef f(x: Optional[Annotated[int, 'doc']] = None):\n    return x\n",
    "from botocore.exceptions import ClientError\n",
    "from botocore.config import Config\n",
    "import botocore.exceptions\n",
    "from botocore import exceptions\n",
    "import boto3\nsession = boto3.session.Session()\n",
    "from boto3.session import Session\n",
    "from strands import tool\n\n@tool\ndef run(x: str) -> str:\n    return x\n",
    "from strands import Agent, tool\nfrom strands.models import BedrockModel\n",
    # postponed evaluation: annotations stay real AST nodes
    "from __future__ import annotations\n\ndef f(x: int, y: list[str]) -> dict[str, int]:\n    return {}\n",
    "from __future__ import annotations\nfrom typing import Optional\n\nclass C:\n    a: Optional[int] = None\n\n    def m(self, other: C) -> C:\n        return other\n",
]


@pytest.mark.parametrize("source", ACCEPTED)
def test_ordinary_code_still_validates(source):
    validate_generated_code(source)


def test_future_annotations_import_is_accepted():
    validate_generated_code("from __future__ import annotations\n")


def test_future_annotations_does_not_hide_a_string_annotation():
    _rejected(
        "from __future__ import annotations\n"
        f"def f(x: {PAYLOAD!r}):\n    pass\n",
        "forbidden annotation",
    )
