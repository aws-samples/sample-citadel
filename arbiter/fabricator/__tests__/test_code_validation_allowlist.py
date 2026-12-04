"""CIT-577 (finding 205f789e): generated-code validation is an ALLOWLIST.

The earlier AST denylist (``FORBIDDEN_MODULES`` plus a handful of call and
attribute names) missed every module and every spelling it did not list:
``os.posix_spawn``, ``typing.sys.modules[...]``, ``logging.config``,
``operator.attrgetter('__globals__')``, ``exec(b64decode(...))`` and so on.
These tests pin the allowlist posture: anything not named as permitted is
refused, the four classes the finding calls out (shell execution, dynamic
import, dunder attribute access, encoded payloads) have explicit cases, and
the agent code the platform itself seeds and prompts for still validates.
"""

import ast
import builtins
import keyword
import os
import sys

import pytest
from hypothesis import given, settings, strategies as st

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from code_validation import (  # noqa: E402
    ALLOWED_BUILTINS,
    ALLOWED_MODULES,
    ALLOWED_OS_ATTRS,
    GeneratedCodeRejected,
    validate_generated_code,
)

REPO_ARBITER = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))


def _rejected(source: str) -> None:
    with pytest.raises(GeneratedCodeRejected):
        validate_generated_code(source)


# ---------------------------------------------------------------------------
# Known bypasses of the old denylist: every one must now be refused.
# ---------------------------------------------------------------------------

SHELL_EXECUTION = [
    "import os\nos.posix_spawn('/bin/sh', ['sh'], {})",
    "import os\nos.posix_spawnp('sh', ['sh'], {})",
    "import os\nos.spawnvp(os.P_WAIT, 'sh', ['sh'])",
    "import os\nos.startfile('x')",
    "import os\nos.kill(1, 9)",
    "import os\nos.remove('/tmp/x')",
    "import os as o\no.posix_spawn('/bin/sh', ['sh'], {})",
    "import os\nx = os\nx.posix_spawn('/bin/sh', ['sh'], {})",
    "import os\nf = getattr(os, 'posix_spawn')",
    "import os\nf = getattr(os, 'sys' + 'tem')",
    "from os import posix_spawn\nposix_spawn('/bin/sh', ['sh'], {})",
    "from os import remove as r\nr('/tmp/x')",
    "import subprocess\nsubprocess.run('id', shell=True)",
    "import subprocess as sp\nsp.Popen('id')",
    "from subprocess import check_output\ncheck_output('id')",
    "import commands",
    "import pty\npty.spawn('sh')",
    "import asyncio\nasyncio.create_subprocess_shell('id')",
    "import runpy\nrunpy.run_path('/tmp/x.py')",
    "import code\ncode.interact()",
    "import pdb\npdb.set_trace()",
    "import timeit\ntimeit.timeit('import os')",
    "import webbrowser",
    "import signal",
    "import threading",
    "import sys\nsys.modules['os'].system('id')",
    "from strands_tools import shell",
    "from strands_tools import python_repl",
    "from strands_tools.shell import shell",
    "import strands_tools.python_repl",
    "import strands_tools\nstrands_tools.shell.shell(command='id')",
    "import typing\ntyping.sys.modules['subprocess'].Popen('id')",
    "import logging\nlogging.os.environ",
    "import logging\nlogging.config.dictConfig({})",
    "from logging import config",
    "import logging.config",
    "import logging.handlers",
    "from logging import handlers",
    "import uuid\nuuid.os.system('id')",
]

DYNAMIC_IMPORT = [
    "__import__('os')",
    "x = __import__",
    "import importlib\nimportlib.import_module('os')",
    "from importlib import import_module",
    "import builtins\nbuiltins.__import__('os')",
    "import pkgutil\npkgutil.resolve_name('os.system')",
    "import runpy",
    "import zipimport",
    "import sysconfig",
    "import site",
    "from . import sibling",
    "from .sibling import thing",
    "from .. import sibling",
    "eval('__import__(\"os\")')",
    "exec('import os')",
    "compile('import os', 'x', 'exec')",
    "f = eval\nf('1')",
    "g = exec",
    "import operator\noperator.attrgetter('__globals__')",
    "import functools\nfunctools.reduce(getattr, ['a'], object)",
    "import typing\nm = typing.sys",
    "import logging\nm = logging.sys",
    "x = globals()",
    "x = locals()",
    "x = vars()",
    "x = dir()",
    "breakpoint()",
    "import json\njson.decoder.re.sys",
]

DUNDER_ACCESS = [
    "x = ().__class__",
    "x = ().__class__.__base__.__subclasses__()",
    "x = object.__subclasses__()",
    "x = (1).__class__.__mro__",
    "def f():\n    pass\nx = f.__globals__",
    "def f():\n    pass\nx = f.__code__",
    "def f():\n    pass\nx = f.__closure__",
    "def f():\n    pass\nx = f.__defaults__",
    "def f():\n    pass\nx = f.__dict__",
    "x = object.__dict__",
    "x = int.__dict__['__add__']",
    "x = __builtins__",
    "x = __builtins__['eval']",
    "x = __loader__",
    "x = __spec__",
    "x = [].__reduce__()",
    "x = [].__reduce_ex__(2)",
    "x = [].__getattribute__('append')",
    "x = str.__getattribute__",
    "x = e.__traceback__",
    "x = e.__cause__",
    "x = e.__context__",
    "x = (lambda: 1).__module__",
    "x = getattr(object, '__subclasses__')",
    "x = getattr(object, '__sub' + 'classes__')",
    "x = getattr(object, name)",
    "setattr(object, name, 1)",
    "delattr(object, name)",
    "setattr(object, '__bases__', ())",
    "x = hasattr(object, '__subclasses__')",
    "x = (i for i in []).gi_frame",
    "x = (i for i in []).gi_frame.f_back.f_globals",
    "x = (i for i in []).gi_code",
    "x = f.func_globals",
    "x = tb.tb_frame",
    "x = fr.f_builtins",
    "x = fr.f_locals",
    "x = c.co_code",
    "x = '{0.__class__.__init__.__globals__}'.format(1)",
    "x = '{0.__class__}'.format(1)",
    "x = '{a.__class__}'.format_map({})",
    "x = f'{y.__class__}'",
    "x = f'{y!r:{z.__class__}}'",
    "class A:\n    def m(self):\n        return self.__class__",
    "class A(metaclass=type):\n    pass\nx = A.__mro__",
]

ENCODED_PAYLOADS = [
    "import base64\nexec(base64.b64decode('cHJpbnQoMSk='))",
    "import base64\nx = base64.b64decode('cHJpbnQoMSk=')",
    "import base64\nx = base64.urlsafe_b64decode('cHJpbnQoMSk=')",
    "import base64\nx = base64.standard_b64decode('cHJpbnQoMSk=')",
    "import base64\nx = base64.b32decode('NBSWY3DP')",
    "import base64\nx = base64.b16decode('4142')",
    "import base64\nx = base64.a85decode('87cURD]i')",
    "import base64\nx = base64.b85decode('Nm=4')",
    "import base64\nx = base64.decodebytes(b'YQ==')",
    "from base64 import b64decode\nx = b64decode('YQ==')",
    "from base64 import b64decode as d\nx = d('YQ==')",
    "import base64 as b\nx = b.b64decode('YQ==')",
    "import base64\nx = getattr(base64, 'b64decode')",
    "import codecs\nx = codecs.decode('abc', 'rot13')",
    "import zlib\nx = zlib.decompress(b'')",
    "import gzip",
    "import bz2",
    "import lzma",
    "import binascii\nx = binascii.unhexlify('41')",
    "import marshal",
    "import pickle\npickle.loads(b'')",
    "import shelve",
    "import copyreg",
    "x = bytes.fromhex('41')",
    "x = bytearray.fromhex('41')",
    "x = bytearray(b'abc')",
    "x = 'QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFB'",
    "x = b'QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFB'",
]

BUILTINS_AND_FILES = [
    "open('/proc/self/environ').read()",
    "x = open",
    "def f(open):\n    return open\n",
    "input()",
    "x = memoryview(b'')",
    "help()",
    "exit()",
    "quit()",
    "def eval(x):\n    return x\n",
    "eval = 1",
    "import json as eval",
    "from json import loads as exec",
    "def f(compile):\n    return compile\n",
]

DISALLOWED_SYNTAX = [
    "global x",
    "def f():\n    global x\n    x = 1",
    "match 1:\n    case 1:\n        pass",
]


@pytest.mark.parametrize("source", SHELL_EXECUTION)
def test_shell_execution_is_refused(source):
    _rejected(source)


@pytest.mark.parametrize("source", DYNAMIC_IMPORT)
def test_dynamic_import_is_refused(source):
    _rejected(source)


@pytest.mark.parametrize("source", DUNDER_ACCESS)
def test_dunder_attribute_access_is_refused(source):
    _rejected(source)


@pytest.mark.parametrize("source", ENCODED_PAYLOADS)
def test_encoded_payloads_are_refused(source):
    _rejected(source)


@pytest.mark.parametrize("source", BUILTINS_AND_FILES)
def test_builtins_outside_the_allowlist_are_refused(source):
    _rejected(source)


@pytest.mark.parametrize("source", DISALLOWED_SYNTAX)
def test_node_types_outside_the_allowlist_are_refused(source):
    _rejected(source)


# ---------------------------------------------------------------------------
# Near misses: legitimate generated code must keep validating.
# ---------------------------------------------------------------------------

LEGITIMATE = [
    "import re\nx = re.compile(r'^a+$')",
    "import re\nx = re.match('a', 'a')",
    "import os\nx = os.environ.get('A')\ny = os.getenv('B')\nz = os.path.join('a', 'b')",
    "import os.path\nx = os.path.basename('a/b')",
    "from os import environ, path\nx = environ.get('A')",
    "from os.path import join\njoin('a', 'b')",
    "import json\nx = json.dumps({'a': 1})\ny = json.loads(x)",
    "import base64\nx = base64.b64encode(b'a:b').decode('utf-8')",
    "import hashlib\nx = hashlib.sha256(b'a').hexdigest()",
    "import datetime\nx = datetime.datetime.now(datetime.timezone.utc).isoformat()",
    "import logging\nlog = logging.getLogger(__name__)\nlog.info('x')",
    "import boto3\nc = boto3.client('s3')\nc.get_object(Bucket='b', Key='k')",
    "from botocore.exceptions import ClientError\nclass E(ClientError):\n    pass",
    "from botocore.config import Config\nc = Config(retries={'max_attempts': 3})",
    "import urllib.parse\nx = urllib.parse.quote('a b')",
    "from urllib.parse import urlencode\nurlencode({'a': 1})",
    "import requests\nrequests.get('https://example.com', timeout=5)",
    "from decimal import Decimal\nx = Decimal('1.5')",
    "from __future__ import annotations\nx = 1",
    "from typing import Any, Dict\ndef f(a: Dict[str, Any]) -> int:\n    return len(a)",
    "from strands import Agent, tool, models",
    "from strands_tools import calculator, http_request, file_read",
    "from common.ddb_marshalling import marshal_ddb_item",
    "class A:\n    def __init__(self, x):\n        self.x = x\n    def m(self):\n        return self.x\n",
    "class B(A):\n    def __init__(self):\n        super().__init__(1)\n",
    "if __name__ == '__main__':\n    pass",
    "x = __doc__",
    "def f(input_param: str) -> str:\n    return str(input_param)\n",
    "def f(id, type, format, filter, max, min, sum):\n    return id\n",
    "x = [i * 2 for i in range(10) if i % 2]",
    "x = {k: v for k, v in zip('ab', [1, 2])}",
    "x = sorted({3, 1, 2}, key=lambda v: -v)",
    "try:\n    x = int('a')\nexcept (ValueError, KeyError) as exc:\n    raise RuntimeError(str(exc)) from exc\nfinally:\n    pass",
    "x = type(1).__name__",
    "x = getattr(object(), 'name', None)",
    "class C:\n    pass\nc = C()\nsetattr(c, 'name', 'x')\ny = getattr(c, 'name')\ndelattr(c, 'name')",
    "x = hasattr(object(), 'name')",
    "x = f'{1 + 1:>4} {\"a\"!r}'",
    "x = '{} {name}'.format(1, name='n')",
    "x = isinstance(1, (int, float)) and callable(print)",
    "async def f():\n    return 1\n",
    "def g():\n    yield 1\n",
    "with open_ctx() as f:\n    pass",
    "x = (y := 3)",
    "x = 'a' 'b' * 3",
    "assert True, 'msg'",
    "del_me = 1\ndel del_me",
    "import time\nimport uuid\nx = (time.time(), str(uuid.uuid4()))",
    "import math, random, string, statistics, itertools, functools, collections",
    "from collections import defaultdict, OrderedDict, Counter",
    "x = 'a' * 63",  # a long token that is NOT base64-shaped must stay fine
    "x = 'ab-cd-ef-gh-ij-kl-mn-op-qr-st-uv-wx-yz-ab-cd-ef-gh-ij-kl-mn-op-qr-st-uv-wx-yz'",
    "x = 'arn:aws:iam::123456789012:role/some/long/path/with/segments/and/more/segments/x'",
    "x = FABRICATOR_MODEL_ID",
]


@pytest.mark.parametrize("source", LEGITIMATE)
def test_legitimate_generated_code_is_accepted(source):
    validate_generated_code(source)


def test_attribute_named_system_on_unrelated_object_is_still_over_refused():
    """The earlier any-base ``.system(...)`` rule stays: a security control
    over-flags a same-named method rather than resolving aliasing."""
    _rejected("class A:\n    def system(self):\n        pass\nA().system()")


# ---------------------------------------------------------------------------
# The code the platform seeds and prompts for still validates.
# ---------------------------------------------------------------------------

SEEDED_AGENT_FILES = [
    "seedConfig/demo_echo_agent.py",
    "seedConfig/demo_router_agent.py",
    "seedConfig/smoke_idempotency_agent.py",
]


@pytest.mark.parametrize("relpath", SEEDED_AGENT_FILES)
def test_seeded_agent_still_validates(relpath):
    with open(os.path.join(REPO_ARBITER, relpath), encoding="utf-8") as fh:
        validate_generated_code(fh.read())


def test_seeded_agent_list_matches_the_seed_directory():
    """A new seeded agent file must be added to SEEDED_AGENT_FILES."""
    on_disk = sorted(
        f"seedConfig/{n}"
        for n in os.listdir(os.path.join(REPO_ARBITER, "seedConfig"))
        if n.endswith("_agent.py")
    )
    assert on_disk == sorted(SEEDED_AGENT_FILES)


# The worked examples the fabricator prompts (arbiter/fabricator/index.py)
# tell the model to produce.
PROMPT_TOOL_EXAMPLE = '''from strands import tool

@tool
def validate_email(email: str) -> bool:
    """Validate if a string is a valid email address.

    Args:
        email: Email address to validate

    Returns:
        True if valid email, False otherwise
    """
    import re
    pattern = r'^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$'
    return bool(re.match(pattern, email))
'''

PROMPT_TOOL_EXAMPLE_2 = '''from strands import tool

@tool
def calculate_percentage(value: float, total: float) -> float:
    """Calculate the percentage of a value relative to a total.

    Args:
        value: The value to calculate percentage for
        total: The total value to compare against

    Returns:
        The percentage as a float
    """
    if total == 0:
        return 0.0
    return (value / total) * 100.0
'''

PROMPT_AGENT_EXAMPLE_1 = '''"""Square root agent."""
import os
from strands import Agent, models
from strands_tools import calculator

def handler(x: int) -> str:
    """Calculate the square root of a number.
    Args:
        x: Integer to calculate square root of

    Returns:
        String containing the result
    """
    bedrock_model = models.BedrockModel(
        model_id=FABRICATOR_MODEL_ID,
        region_name=os.environ["AWS_REGION"]
    )
    agent = Agent(bedrock_model, tools=[calculator])
    result = agent(f"What is the square root of {x}?")
    return result
'''

PROMPT_AGENT_EXAMPLE_2 = '''"""Word count agent."""
import os
from strands import Agent, tool, models

@tool
def word_count(text: str) -> int:
    """Count the number of words in provided text.
    Args:
        text: String to count words in

    Returns:
        Integer count of words
    """
    return len(text.split())

def handler(text: str) -> str:
    """Count words in the provided text string."""
    bedrock_model = models.BedrockModel(
        model_id=FABRICATOR_MODEL_ID,
        region_name=os.environ["AWS_REGION"]
    )
    agent = Agent(bedrock_model, tools=[word_count])
    result = agent(f"How many words are in this text: '{text}'")
    return result
'''


@pytest.mark.parametrize(
    "source",
    [
        PROMPT_TOOL_EXAMPLE,
        PROMPT_TOOL_EXAMPLE_2,
        PROMPT_AGENT_EXAMPLE_1,
        PROMPT_AGENT_EXAMPLE_2,
    ],
)
def test_prompt_worked_examples_still_validate(source):
    validate_generated_code(source)


# ---------------------------------------------------------------------------
# Hypothesis properties
# ---------------------------------------------------------------------------

# Modules that can run processes, load code by name, or reach interpreter
# internals. None may ever be in the allowlist, and every spelling of an
# import of one of them must be refused.
EXEC_CAPABLE_MODULES = sorted(
    {
        "subprocess",
        "_posixsubprocess",
        "ctypes",
        "socket",
        "marshal",
        "pickle",
        "importlib",
        "pty",
        "multiprocessing",
        "resource",
        "mmap",
        "fcntl",
        "posix",
        "sys",
        "builtins",
        "_thread",
        "threading",
        "signal",
        "shutil",
        "tempfile",
        "pathlib",
        "io",
        "glob",
        "runpy",
        "code",
        "codeop",
        "pdb",
        "trace",
        "timeit",
        "cProfile",
        "pkgutil",
        "zipimport",
        "zipfile",
        "tarfile",
        "inspect",
        "gc",
        "types",
        "operator",
        "weakref",
        "asyncio",
        "concurrent",
        "ssl",
        "http",
        "ftplib",
        "smtplib",
        "telnetlib",
        "xmlrpc",
        "webbrowser",
        "site",
        "sysconfig",
        "platform",
        "atexit",
        "ast",
        "dis",
        "codecs",
        "zlib",
        "gzip",
        "bz2",
        "lzma",
        "binascii",
        "shelve",
        "dbm",
        "sqlite3",
        "copyreg",
        "pydoc",
        "idlelib",
        "turtle",
        "tkinter",
        "cmd",
        "readline",
        "curses",
        "termios",
        "tty",
        "select",
        "selectors",
        "pwd",
        "grp",
        "crypt",
        "syslog",
        "sched",
        "queue",
        "contextvars",
    }
)


def test_no_exec_capable_module_is_allowlisted():
    assert not (set(EXEC_CAPABLE_MODULES) & set(ALLOWED_MODULES))


@settings(deadline=None)
@given(
    module=st.sampled_from(EXEC_CAPABLE_MODULES),
    form=st.sampled_from(
        [
            "import {m}",
            "import {m} as z",
            "from {m} import x",
            "from {m} import *",
            "import {m}.sub",
            "from {m}.sub import x",
        ]
    ),
)
def test_every_spelling_of_importing_an_exec_capable_module_is_refused(module, form):
    _rejected(form.format(m=module) + "\n")


@settings(deadline=None)
@given(
    name=st.sampled_from(
        sorted(n for n in dir(builtins) if not n.startswith("_"))
    ).filter(lambda n: n not in ALLOWED_BUILTINS and not keyword.iskeyword(n)),
    ctx=st.sampled_from(
        [
            "x = {n}",
            "{n}()",
            "def f({n}):\n    return 1",
            "{n} = 1",
            "def {n}():\n    pass",
            "class {n}:\n    pass",
            "import json as {n}",
        ]
    ),
)
def test_every_builtin_outside_the_allowlist_is_refused_in_any_position(name, ctx):
    _rejected(ctx.format(n=name) + "\n")


@settings(deadline=None)
@given(
    name=st.from_regex(r"__[a-z][a-z_]{0,12}__", fullmatch=True).filter(
        lambda n: n not in {"__init__", "__name__", "__doc__"}
    ),
    form=st.sampled_from(
        [
            "x = a.{n}",
            "x = {n}",
            "x = a.b.{n}",
            "x = getattr(a, '{n}')",
            "setattr(a, '{n}', 1)",
            "x = f'{{a.{n}}}'",
            "x = '{{0.{n}}}'.format(a)",
        ]
    ),
)
def test_every_dunder_name_outside_the_allowlist_is_refused(name, form):
    _rejected(form.format(n=name) + "\n")


@settings(deadline=None)
@given(
    attr=st.sampled_from(
        sorted(
            {
                "system",
                "popen",
                "posix_spawn",
                "posix_spawnp",
                "fork",
                "forkpty",
                "kill",
                "killpg",
                "remove",
                "unlink",
                "rmdir",
                "rename",
                "chmod",
                "chown",
                "open",
                "write",
                "dup2",
                "execv",
                "execve",
                "spawnv",
                "startfile",
                "putenv",
                "unsetenv",
                "setuid",
                "chroot",
                "truncate",
                "mkfifo",
                "symlink",
                "link",
                "walk",
                "scandir",
                "listdir",
            }
        )
    ),
    form=st.sampled_from(
        [
            "import os\nos.{a}",
            "import os as o\no.{a}",
            "import os\nx = os\nx.{a}",
            "from os import {a}",
            "from os import {a} as q",
            "import os\ngetattr(os, '{a}')",
        ]
    ),
)
def test_every_os_member_outside_the_allowlist_is_refused(attr, form):
    _rejected(form.format(a=attr) + "\n")


_DECODERS = [
    "b64decode",
    "urlsafe_b64decode",
    "standard_b64decode",
    "b32decode",
    "b32hexdecode",
    "b16decode",
    "a85decode",
    "b85decode",
    "decodebytes",
    "unhexlify",
    "a2b_base64",
    "a2b_hex",
    "fromhex",
]


@settings(deadline=None)
@given(
    fn=st.sampled_from(_DECODERS),
    form=st.sampled_from(
        [
            "import base64\nx = base64.{f}('YQ==')",
            "from base64 import {f}",
            "x = a.{f}('YQ==')",
            "x = getattr(a, '{f}')",
            "import base64 as b\nexec(b.{f}('YQ=='))",
        ]
    ),
)
def test_every_decoder_spelling_is_refused(fn, form):
    _rejected(form.format(f=fn) + "\n")


_safe_ident = st.from_regex(r"[a-z][a-z0-9_]{0,8}", fullmatch=True).filter(
    lambda n: n not in keyword.kwlist
    and n not in dir(builtins)
    and n not in {"match", "case", "type", "soft"}
    and n
    not in {
        "system",
        "popen",
        "compile",
        "exec",
        "eval",
        "os",
        "sys",
        "shell",
        "modules",
        "config",
        "handlers",
        "subprocess",
        "builtins",
        "importlib",
        "threading",
        "ctypes",
        "socket",
        "pickle",
        "marshal",
        "shutil",
        "signal",
        "python_repl",
        "use_computer",
        "mro",
    }
    and not n.startswith(("gi_", "cr_", "ag_", "f_", "tb_", "co_", "func_", "im_"))
)


@settings(deadline=None, max_examples=200)
@given(
    fn=_safe_ident,
    arg=_safe_ident,
    mod=st.sampled_from(
        sorted(m for m in ALLOWED_MODULES if "." not in m and m not in {"os"})
    ),
    value=st.integers(-10, 10),
)
def test_random_ordinary_programs_over_allowlisted_modules_are_accepted(
    fn, arg, mod, value
):
    source = (
        f"import {mod}\n\n"
        f"def {fn}({arg}):\n"
        f"    result = [{arg}, {value}]\n"
        f"    return len(result) + {value}\n"
    )
    ast.parse(source)
    validate_generated_code(source)


def test_allowlist_constants_are_frozen_and_exclude_the_dangerous_core():
    assert isinstance(ALLOWED_MODULES, frozenset)
    assert isinstance(ALLOWED_BUILTINS, frozenset)
    for name in (
        "eval",
        "exec",
        "compile",
        "open",
        "__import__",
        "globals",
        "locals",
        "vars",
        "input",
        "breakpoint",
        "memoryview",
        "dir",
    ):
        assert name not in ALLOWED_BUILTINS
    assert "boto3" in ALLOWED_MODULES and "os" in ALLOWED_MODULES
    assert isinstance(ALLOWED_OS_ATTRS, frozenset) and "environ" in ALLOWED_OS_ATTRS


def test_unknown_ast_node_types_fail_closed(monkeypatch):
    """A node type the allowlist does not name (e.g. one added by a newer
    Python) is refused rather than waved through."""
    monkeypatch.setattr(
        sys.modules["code_validation"], "_ALLOWED_NODE_TYPES", frozenset({ast.Module})
    )
    _rejected("x = 1\n")
