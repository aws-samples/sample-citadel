"""Static validation of LLM-generated code before persistence (PR-4 §2c,
owner decision 5750aeec: FAIL CLOSED, no grandfathering; CIT-577: allowlist).

NET-NEW control — does not duplicate CIT-256. CIT-256's
``tools_config.validate_code_tool_binding`` / ``assert_spec_approved``
enforce that a code-generating TOOL is bound to an APPROVED
ExecutionSpecification; ``test_tool_surface_guard.py`` statically guards
the FABRICATOR'S OWN source tool surface. Neither validates the CONTENT of
the code the LLM generated. This module is the first control that looks at
the generated code body itself, applied at the single choke point both
fabricators write generated code through: ``write_job_file`` (and again at
``upload_*_to_s3``).

Posture (CIT-577, finding 205f789e)
-----------------------------------
The first version was a denylist (``FORBIDDEN_MODULES`` plus a few call and
attribute names). It missed everything it did not list: ``os.posix_spawn``,
``typing.sys.modules[...]``, ``logging.config``, ``operator.attrgetter``,
``exec(b64decode(...))``. The validator now ALLOWS only what a generated tool
or agent needs and refuses the rest:

* AST node types: only the node types in ``_ALLOWED_NODE_TYPES``. A node type
  a newer Python adds is refused until it is added here on purpose.
* Imports: only modules in ``ALLOWED_MODULES`` (plus the submodules of the
  packages in ``_ALLOWED_PACKAGES``). The ``os`` module is limited to
  ``ALLOWED_OS_ATTRS`` however it is aliased.
* Builtins: only names in ``ALLOWED_BUILTINS``. Every other builtin (``open``,
  ``eval``, ``exec``, ``compile``, ``globals``, ``vars``, ``input``, ...) is
  refused wherever it appears, as a use, a binding, a parameter or an alias,
  so a name cannot be shadowed into an allowed-looking spelling.
* Shell execution: no ``subprocess`` and friends, no ``os`` process members,
  no ``strands_tools`` shell or Python-REPL tools.
* Dynamic import and reflection: no ``__import__``/``importlib``, no relative
  import, ``getattr``/``setattr``/``delattr`` only with a literal, harmless
  attribute name.
* Dunder access: attribute and name access to ``__x__`` is refused except
  ``__init__``, ``__name__`` and ``__doc__``. Frame, code and generator
  internals (``gi_frame``, ``f_globals``, ``co_code``, ...) and module pivots
  (``typing.sys``, ``logging.os``) are refused by name.
* Annotations: no string constant inside an annotation (argument, return,
  annotated assignment, nested subscript), because ``typing.get_type_hints``
  and the strands ``@tool`` decorator evaluate it; ``typing.Literal[...]``
  arguments and ``typing.Annotated[...]`` metadata are exempt. The typing
  helpers that evaluate strings (``get_type_hints``, ``ForwardRef``,
  ``_eval_type``, ``evaluate_forward_ref``) are refused. ``from __future__
  import annotations`` is accepted: its annotations stay real AST nodes.
* Encoded payloads: no base64/hex/zlib decoding calls, no
  ``codecs``/``zlib``/``binascii`` imports, and no long base64 literal that
  decodes to source code.

Threat model: this is defence in depth against a model that was talked into
writing hostile code, not a sandbox. A Python AST check cannot prove an
arbitrary program safe, and some allowed modules (``boto3``, ``requests``,
``logging.FileHandler``) still reach the network or the disk with the
credentials the tool is given. The process that runs generated code must
keep its own least-privilege boundary (scoped STS credentials, subprocess).
Over-refusing is the accepted trade: a refused tool is regenerated, a
permitted escape is not recoverable.

Bundle-sibling module (entry: arbiter/fabricator) — top-level importable,
no ``arbiter.`` prefix.
"""

from __future__ import annotations

import ast
import binascii
import builtins
import re

# Root modules a generated tool must never import. Kept as an explicit,
# named list of the highest-confidence process/OS-escape and serialization
# modules so the refusal message can say why. The allowlist below is what
# actually gates imports; nothing here is allowed by omission.
FORBIDDEN_MODULES = frozenset(
    {
        "subprocess",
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
        "_posixsubprocess",
    }
)

# Modules (exact dotted names) generated code may import. Packages in
# ``_ALLOWED_PACKAGES`` also allow their submodules.
ALLOWED_MODULES = frozenset(
    {
        # AWS and agent runtime
        "boto3",
        "botocore",
        "strands",
        "strands_tools",
        "requests",
        "common.ddb_marshalling",
        "common.capabilities",
        # data handling and text
        "json",
        "base64",
        "csv",
        "re",
        "string",
        "textwrap",
        "html",
        "difflib",
        "unicodedata",
        "hashlib",
        "hmac",
        "secrets",
        "uuid",
        # time, numbers, collections
        "datetime",
        "time",
        "calendar",
        "zoneinfo",
        "math",
        "decimal",
        "fractions",
        "numbers",
        "statistics",
        "random",
        "bisect",
        "heapq",
        "collections",
        "collections.abc",
        "itertools",
        "functools",
        "copy",
        "enum",
        "dataclasses",
        "abc",
        "contextlib",
        "typing",
        "__future__",
        "ipaddress",
        # logging and a deliberately narrow slice of os / urllib
        "logging",
        "os",
        "os.path",
        "urllib.parse",
        "urllib.error",
    }
)

# Packages whose submodules are allowed too (``botocore.exceptions``, ...).
_ALLOWED_PACKAGES = frozenset(
    {"boto3", "botocore", "strands", "strands_tools", "requests"}
)

# Submodules of an allowed package that run commands or code, refused even
# though the package root is allowed. Matched by dotted prefix.
_DENIED_MODULE_PREFIXES = (
    "strands_tools.shell",
    "strands_tools.python_repl",
    "strands_tools.use_computer",
    # CIT-629 (Continuum 01a2484c4c86). botocore.credentials has
    # ProcessProvider (Popen of a credential_process) and botocore.session
    # builds a session that reads the shared config; strands.tools.loader
    # imports a file by path and strands.tools.registry loads tools through
    # it. boto3.session stays allowed.
    "botocore.credentials",
    "botocore.session",
    "strands.tools.loader",
    "strands.tools.registry",
    # Audit of the installed botocore and strands (CIT-629): the remaining
    # submodules that spawn a process, execute code or import by path.
    "botocore.plugin",  # importlib.import_module of a config-named module
    "botocore.vendored",  # six.exec_ runs a code string
    "strands.tools.watcher",  # loads tool files from a directory via the loader
    "strands.sandbox",  # local shell, docker and ssh process execution
    "strands.vended_tools.shell",
    "strands.vended_tools.python_repl",
    "strands.vended_tools._bash",
    "strands.experimental.agent_config",  # loads tools by file path or module name
)

# Typing helpers that evaluate a string as Python source (``eval``), directly
# or through ``typing.get_type_hints``, which the strands ``@tool`` decorator
# also calls on the decorated function at import time.
_TYPING_EVAL_NAMES = frozenset(
    {"get_type_hints", "ForwardRef", "_eval_type", "evaluate_forward_ref"}
)

# Names that are submodules of an exact-only allowed module and must not be
# reached through ``from <module> import <name>``.
_DENIED_FROM_NAMES = {
    "logging": frozenset({"config", "handlers"}),
    "urllib": frozenset({"request", "response", "robotparser"}),
}

# Attributes that must not be read off an alias of the given module even when
# an earlier import elsewhere in the process has loaded the submodule.
_MODULE_ATTR_DENY = {
    "logging": frozenset({"config", "handlers"}),
    "urllib": frozenset({"request", "response", "robotparser"}),
}

# The only ``os`` members generated code may use, however ``os`` is aliased.
ALLOWED_OS_ATTRS = frozenset(
    {
        "environ",
        "getenv",
        "path",
        "sep",
        "linesep",
        "urandom",
        "getpid",
        "getcwd",
        "cpu_count",
        "fspath",
    }
)

_SAFE_BUILTIN_NAMES = frozenset(
    {
        "abs",
        "all",
        "any",
        "ascii",
        "bin",
        "bool",
        "bytes",
        "callable",
        "chr",
        "classmethod",
        "complex",
        "delattr",
        "dict",
        "divmod",
        "enumerate",
        "filter",
        "float",
        "format",
        "frozenset",
        "getattr",
        "hasattr",
        "hash",
        "hex",
        "id",
        "int",
        "isinstance",
        "issubclass",
        "iter",
        "len",
        "list",
        "map",
        "max",
        "min",
        "next",
        "object",
        "oct",
        "ord",
        "pow",
        "print",
        "property",
        "range",
        "repr",
        "reversed",
        "round",
        "set",
        "setattr",
        "slice",
        "sorted",
        "staticmethod",
        "str",
        "sum",
        "super",
        "tuple",
        "type",
        "zip",
        "Ellipsis",
        "NotImplemented",
    }
)


def _exception_builtin_names() -> frozenset:
    return frozenset(
        name
        for name in dir(builtins)
        if isinstance(getattr(builtins, name), type)
        and issubclass(getattr(builtins, name), BaseException)
    )


# Builtins generated code may reference. Every exception class is allowed.
ALLOWED_BUILTINS = frozenset(_SAFE_BUILTIN_NAMES | _exception_builtin_names())

# Dunder names generated code may use (``super().__init__``, ``if __name__``,
# ``type(x).__name__``). Defining a dunder method is always fine.
_ALLOWED_DUNDER_NAMES = frozenset({"__init__", "__name__", "__doc__"})

# Builtins that are refused wherever they appear (use, binding, parameter,
# alias). Everything in ``dir(builtins)`` that is not allowed is refused, so a
# builtin a newer Python adds is refused by default; the explicit names cover
# those that only exist once ``site`` has run.
_DENIED_BUILTIN_NAMES = frozenset(
    {
        name
        for name in dir(builtins)
        if name != "_"
        and name not in ALLOWED_BUILTINS
        and name not in _ALLOWED_DUNDER_NAMES
    }
    | {
        "open",
        "input",
        "eval",
        "exec",
        "compile",
        "globals",
        "locals",
        "vars",
        "dir",
        "breakpoint",
        "memoryview",
        "bytearray",
        "help",
        "exit",
        "quit",
        "copyright",
        "credits",
        "license",
        "__import__",
        "__build_class__",
    }
)

# Dunder / reflection names that let code escape the module's declared
# surface regardless of which modules it imports.
_FORBIDDEN_CALL_NAMES = frozenset({"__import__", "eval", "exec", "compile"})
_FORBIDDEN_ATTR_NAMES = frozenset(
    {
        "__builtins__",
        "__globals__",
        "__subclasses__",
        "__bases__",
        "__mro__",
    }
)

# os.* members that are process/OS-escape surface. Refused as a call on any
# base expression (static analysis cannot resolve aliasing generally;
# over-flagging a same-named method is an accepted false positive).
_FORBIDDEN_OS_ATTRS = frozenset(
    {
        "system",
        "popen",
        "execl",
        "execle",
        "execlp",
        "execlpe",
        "execv",
        "execve",
        "execvp",
        "execvpe",
        "spawnl",
        "spawnle",
        "spawnlp",
        "spawnlpe",
        "spawnv",
        "spawnve",
        "spawnvp",
        "spawnvpe",
        "posix_spawn",
        "posix_spawnp",
        "startfile",
        "fork",
        "forkpty",
    }
)

# Attribute names that reach another module or an interpreter facility
# through an allowed one (``typing.sys.modules``, ``logging.os``,
# ``strands_tools.shell``). Refused as an attribute and as a reflection name.
_PIVOT_ATTRS = frozenset(
    {
        "sys",
        "os",
        "subprocess",
        "builtins",
        "importlib",
        "modules",
        "shutil",
        "ctypes",
        "socket",
        "pickle",
        "marshal",
        "signal",
        "threading",
        "shell",
        "python_repl",
        "use_computer",
    }
)

# Frame, traceback, code and generator internals that expose globals and
# builtins without a dunder name.
_FRAME_ATTRS = frozenset(
    {
        "gi_frame",
        "gi_code",
        "gi_yieldfrom",
        "cr_frame",
        "cr_code",
        "cr_await",
        "cr_origin",
        "ag_frame",
        "ag_code",
        "ag_await",
        "f_globals",
        "f_locals",
        "f_builtins",
        "f_back",
        "f_code",
        "f_trace",
        "tb_frame",
        "tb_next",
        "co_code",
        "co_consts",
        "co_names",
        "co_varnames",
        "func_globals",
        "func_code",
        "im_func",
        "im_self",
        "im_class",
    }
)

# Calls that turn encoded text or bytes back into data. Generated code encodes
# (``b64encode`` for basic auth) but has no reason to decode a payload.
_DECODER_NAMES = frozenset(
    {
        "b64decode",
        "urlsafe_b64decode",
        "standard_b64decode",
        "b32decode",
        "b32hexdecode",
        "b16decode",
        "a85decode",
        "b85decode",
        "z85decode",
        "decodebytes",
        "decodestring",
        "unhexlify",
        "a2b_base64",
        "a2b_hex",
        "a2b_uu",
        "a2b_qp",
        "fromhex",
    }
)

_REFLECTION_FUNCS = frozenset({"getattr", "setattr", "delattr", "hasattr"})
_LITERAL_ONLY_REFLECTION_FUNCS = frozenset({"getattr", "setattr", "delattr"})

_ALLOWED_NODE_NAMES = (
    # module and statements
    "Module",
    "Expr",
    "Assign",
    "AugAssign",
    "AnnAssign",
    "FunctionDef",
    "AsyncFunctionDef",
    "ClassDef",
    "Return",
    "Delete",
    "For",
    "AsyncFor",
    "While",
    "If",
    "With",
    "AsyncWith",
    "Raise",
    "Try",
    "TryStar",
    "Assert",
    "Import",
    "ImportFrom",
    "Pass",
    "Break",
    "Continue",
    # expressions
    "BoolOp",
    "NamedExpr",
    "BinOp",
    "UnaryOp",
    "Lambda",
    "IfExp",
    "Dict",
    "Set",
    "ListComp",
    "SetComp",
    "DictComp",
    "GeneratorExp",
    "Await",
    "Yield",
    "YieldFrom",
    "Compare",
    "Call",
    "FormattedValue",
    "JoinedStr",
    "Constant",
    "Attribute",
    "Subscript",
    "Starred",
    "Name",
    "List",
    "Tuple",
    "Slice",
    # contexts and operators
    "Load",
    "Store",
    "Del",
    "And",
    "Or",
    "Add",
    "Sub",
    "Mult",
    "MatMult",
    "Div",
    "Mod",
    "Pow",
    "LShift",
    "RShift",
    "BitOr",
    "BitXor",
    "BitAnd",
    "FloorDiv",
    "Invert",
    "Not",
    "UAdd",
    "USub",
    "Eq",
    "NotEq",
    "Lt",
    "LtE",
    "Gt",
    "GtE",
    "Is",
    "IsNot",
    "In",
    "NotIn",
    # helpers
    "comprehension",
    "ExceptHandler",
    "arguments",
    "arg",
    "keyword",
    "alias",
    "withitem",
)
# Not allowed on purpose: Global, Nonlocal, Match*, TypeAlias, TypeVar,
# ParamSpec, TypeVarTuple, TemplateStr, Interpolation, Interactive,
# Expression, FunctionType. Any node type missing here is refused.
_ALLOWED_NODE_TYPES = frozenset(
    getattr(ast, name) for name in _ALLOWED_NODE_NAMES if hasattr(ast, name)
)

# A str.format field that walks a dunder attribute: "{0.__class__.__init__}".
_FORMAT_DUNDER_FIELD = re.compile(r"\{[^{}]*\.\s*__\w+")
_BASE64_BLOB = re.compile(r"[A-Za-z0-9+/]+={0,2}")
_BLOB_MIN_LENGTH = 40
_PAYLOAD_TOKENS = (
    "import ",
    "__",
    "subprocess",
    "system",
    "popen",
    "exec",
    "eval",
    "/bin/",
    "curl ",
    "wget ",
)


class GeneratedCodeRejected(ValueError):
    """Raised when generated code fails static validation. Non-retryable —
    the SAME source text will fail identically on every retry."""


def _root_module(name: str) -> str:
    return name.split(".", 1)[0]


def _is_dunder(name: str) -> bool:
    return len(name) > 4 and name.startswith("__") and name.endswith("__")


def _module_denied_by_prefix(name: str) -> bool:
    return any(
        name == prefix or name.startswith(prefix + ".")
        for prefix in _DENIED_MODULE_PREFIXES
    )


def _module_allowed(name: str) -> bool:
    if not name or _module_denied_by_prefix(name):
        return False
    if name in ALLOWED_MODULES:
        return True
    return _root_module(name) in _ALLOWED_PACKAGES


def _reject_module(name: str, shape: str) -> None:
    root = _root_module(name)
    reason = (
        "process/OS-escape or serialization capability"
        if root in FORBIDDEN_MODULES
        else "not on the allowlist"
    )
    raise GeneratedCodeRejected(
        f"forbidden import: {shape} (root module {root!r}; {reason})"
    )


# ---------------------------------------------------------------------------
# Pass 1: node types
# ---------------------------------------------------------------------------


def _check_node_types(tree: ast.AST) -> None:
    for node in ast.walk(tree):
        if type(node) not in _ALLOWED_NODE_TYPES:
            raise GeneratedCodeRejected(
                f"forbidden syntax: {type(node).__name__} is not on the allowlist"
            )


# ---------------------------------------------------------------------------
# Pass 2: imports
# ---------------------------------------------------------------------------


def _check_imports(tree: ast.AST) -> None:
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if not _module_allowed(alias.name):
                    _reject_module(alias.name, f"{alias.name!r}")
        elif isinstance(node, ast.ImportFrom):
            _check_import_from(node)


def _check_import_from(node: ast.ImportFrom) -> None:
    if node.level:
        raise GeneratedCodeRejected(
            "forbidden import: relative import "
            f"(level {node.level}); generated code is a single file"
        )
    module = node.module or ""
    names = [alias.name for alias in node.names]
    if "*" in names:
        raise GeneratedCodeRejected(
            f"forbidden import: from {module!r} import * "
            "(a star import cannot be statically verified safe)"
        )
    # ``from urllib import parse`` is fine when ``urllib.parse`` is allowed
    # even though ``urllib`` itself is not.
    module_ok = _module_allowed(module)
    submodules_ok = all(_module_allowed(f"{module}.{name}") for name in names)
    if not (module_ok or submodules_ok):
        _reject_module(module, f"from {module!r} import ...")
    for name in names:
        if _module_denied_by_prefix(f"{module}.{name}"):
            raise GeneratedCodeRejected(
                f"forbidden import: from {module!r} import {name!r} "
                "(shell or code execution surface)"
            )
        if name in _DENIED_FROM_NAMES.get(module, ()):
            raise GeneratedCodeRejected(
                f"forbidden import: from {module!r} import {name!r} "
                "(submodule outside the allowlist)"
            )
        if module == "os" or _root_module(module) in ("posix", "nt"):
            if name not in ALLOWED_OS_ATTRS:
                raise GeneratedCodeRejected(
                    f"forbidden import: from {module!r} import {name!r} "
                    "(process/OS-escape surface)"
                )
        if name in _PIVOT_ATTRS:
            raise GeneratedCodeRejected(
                f"forbidden import: from {module!r} import {name!r} "
                "(reaches another module or interpreter facility)"
            )
        if name in _TYPING_EVAL_NAMES:
            raise GeneratedCodeRejected(
                f"forbidden import: from {module!r} import {name!r} "
                "(evaluates a string as code)"
            )
        if name in _DECODER_NAMES:
            raise GeneratedCodeRejected(
                f"forbidden import: from {module!r} import {name!r} "
                "(payload decoder)"
            )


# ---------------------------------------------------------------------------
# Pass 3: names, attributes, calls, constants
# ---------------------------------------------------------------------------


def _bound_module_aliases(tree: ast.AST) -> dict:
    """Map each name bound by an import to the dotted module it refers to."""
    aliases: dict = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.asname:
                    aliases[alias.asname] = alias.name
                else:
                    root = _root_module(alias.name)
                    aliases[root] = root
        elif isinstance(node, ast.ImportFrom) and node.module and not node.level:
            for alias in node.names:
                aliases[alias.asname or alias.name] = f"{node.module}.{alias.name}"
    return aliases


def _literal_attr_problem(name: str) -> str:
    """Why a literal attribute name may not be reached by reflection, or ''."""
    if _is_dunder(name) and name not in _ALLOWED_DUNDER_NAMES:
        return "dunder name"
    if name in _FORBIDDEN_ATTR_NAMES:
        return "dunder name"
    if name in _FORBIDDEN_OS_ATTRS:
        return "process/OS-escape surface"
    if name in _PIVOT_ATTRS:
        return "reaches another module or interpreter facility"
    if name in _FRAME_ATTRS:
        return "frame or code internals"
    if name in _DECODER_NAMES:
        return "payload decoder"
    if name in _FORBIDDEN_CALL_NAMES:
        return "dynamic code or import"
    if name in _TYPING_EVAL_NAMES:
        return "evaluates a string as code"
    return ""


_TYPING_SPECIAL = frozenset({"typing.Literal", "typing.Annotated"})


def _rebound_names(tree: ast.AST) -> frozenset:
    """Names the source assigns, defines or takes as a parameter.

    ``Literal`` only counts as ``typing.Literal`` while nothing rebinds it.
    """
    names: set = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
            names.add(node.id)
        elif isinstance(
            node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
        ):
            names.add(node.name)
        elif isinstance(node, ast.arg):
            names.add(node.arg)
        elif isinstance(node, ast.ExceptHandler) and node.name:
            names.add(node.name)
    return frozenset(names)


class _Checker(ast.NodeVisitor):
    def __init__(self, tree: ast.AST) -> None:
        self._aliases = _bound_module_aliases(tree)
        self._os_aliases = frozenset(
            bound for bound, module in self._aliases.items() if module == "os"
        )
        self._rebound = _rebound_names(tree)

    # -- binding sites: a denied builtin may not be shadowed or aliased -----

    def _check_binding(self, name: str | None, what: str) -> None:
        if name and name in _DENIED_BUILTIN_NAMES:
            raise GeneratedCodeRejected(f"forbidden builtin: {what} {name!r}")

    def visit_arg(self, node: ast.arg) -> None:
        self._check_binding(node.arg, "parameter")
        if node.annotation is not None:
            self._scan_annotation(node.annotation)
        self.generic_visit(node)

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self._check_binding(node.name, "function")
        if node.returns is not None:
            self._scan_annotation(node.returns)
        self.generic_visit(node)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        self._scan_annotation(node.annotation)
        self.generic_visit(node)

    # -- annotations (CIT-629) ----------------------------------------------
    #
    # ``typing.get_type_hints`` (which the strands ``@tool`` decorator calls
    # on the decorated function at import time) evaluates a string annotation
    # with ``eval``. A string constant inside an annotation is therefore code,
    # so it is refused. The only strings that are data are the arguments of
    # ``typing.Literal[...]`` and the metadata (every argument after the first)
    # of ``typing.Annotated[...]``.

    def _typing_special(self, node: ast.expr) -> str:
        """Return ``Literal`` or ``Annotated`` when *node* is that typing name."""
        if isinstance(node, ast.Name):
            if node.id in self._rebound:
                return ""
            target = self._aliases.get(node.id, "")
            return target.split(".", 1)[1] if target in _TYPING_SPECIAL else ""
        if (
            isinstance(node, ast.Attribute)
            and isinstance(node.value, ast.Name)
            and node.value.id not in self._rebound
            and self._aliases.get(node.value.id) == "typing"
            and node.attr in ("Literal", "Annotated")
        ):
            return node.attr
        return ""

    def _scan_annotation(self, node: ast.AST) -> None:
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            raise GeneratedCodeRejected(
                "forbidden annotation: a string annotation is evaluated as code "
                "(use a real type expression; strings are allowed only inside "
                "typing.Literal[...] and typing.Annotated[...] metadata)"
            )
        if isinstance(node, ast.JoinedStr):
            raise GeneratedCodeRejected(
                "forbidden annotation: an f-string annotation is evaluated as code"
            )
        if isinstance(node, ast.Subscript):
            kind = self._typing_special(node.value)
            if kind == "Literal":
                return
            if kind == "Annotated":
                members = node.slice
                if isinstance(members, ast.Tuple) and members.elts:
                    self._scan_annotation(members.elts[0])
                else:
                    self._scan_annotation(members)
                return
        for child in ast.iter_child_nodes(node):
            self._scan_annotation(child)

    visit_AsyncFunctionDef = visit_FunctionDef  # type: ignore[assignment]

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self._check_binding(node.name, "class")
        self.generic_visit(node)

    def visit_ExceptHandler(self, node: ast.ExceptHandler) -> None:
        self._check_binding(node.name, "exception variable")
        self.generic_visit(node)

    def visit_alias(self, node: ast.alias) -> None:
        bound = node.asname or _root_module(node.name)
        self._check_binding(bound, "import alias")

    # -- names -------------------------------------------------------------

    def visit_Name(self, node: ast.Name) -> None:
        name = node.id
        if name in _FORBIDDEN_ATTR_NAMES:
            # Bare-name reference to a forbidden dunder (e.g. `__builtins__`
            # used directly rather than via `.`-attribute access).
            raise GeneratedCodeRejected(f"forbidden attribute access: {name}")
        if name in _DENIED_BUILTIN_NAMES:
            raise GeneratedCodeRejected(f"forbidden builtin: {name!r}")
        if isinstance(node.ctx, ast.Load):
            if _is_dunder(name) and name not in _ALLOWED_DUNDER_NAMES:
                raise GeneratedCodeRejected(f"forbidden attribute access: {name}")
            if name in _LITERAL_ONLY_REFLECTION_FUNCS:
                raise GeneratedCodeRejected(
                    f"forbidden reflection: {name} used as a value "
                    "(only direct calls with a literal attribute name)"
                )
            if name in _DECODER_NAMES:
                raise GeneratedCodeRejected(f"forbidden call: {name}(...) (decoder)")
            if name in self._os_aliases:
                raise GeneratedCodeRejected(
                    f"forbidden attribute access: the os module {name!r} used "
                    "as a value (only os.<allowed member> may be used)"
                )

    # -- attributes --------------------------------------------------------

    def _dotted(self, node: ast.expr) -> str:
        """Dotted module path of ``name.a.b`` when ``name`` is an import alias."""
        parts: list = []
        while isinstance(node, ast.Attribute):
            parts.append(node.attr)
            node = node.value
        if not isinstance(node, ast.Name) or node.id not in self._aliases:
            return ""
        return ".".join([self._aliases[node.id], *reversed(parts)])

    def visit_Attribute(self, node: ast.Attribute) -> None:
        attr = node.attr
        base = node.value
        base_module = self._aliases.get(base.id) if isinstance(base, ast.Name) else None
        if isinstance(base, ast.Name) and base.id in self._os_aliases:
            if attr not in ALLOWED_OS_ATTRS:
                raise GeneratedCodeRejected(
                    f"forbidden attribute access: os.{attr} (not an allowed os member)"
                )
            return
        if attr in _FORBIDDEN_ATTR_NAMES:
            raise GeneratedCodeRejected(f"forbidden attribute access: *.{attr}")
        if attr in _TYPING_EVAL_NAMES:
            raise GeneratedCodeRejected(
                f"forbidden attribute access: *.{attr} (evaluates a string as code)"
            )
        dotted = self._dotted(node)
        if dotted and _module_denied_by_prefix(dotted):
            raise GeneratedCodeRejected(
                f"forbidden attribute access: {dotted} "
                "(module on the denied list; reached without an import)"
            )
        if _is_dunder(attr) and attr not in _ALLOWED_DUNDER_NAMES:
            raise GeneratedCodeRejected(f"forbidden attribute access: *.{attr}")
        if attr in _FORBIDDEN_CALL_NAMES and not (
            attr == "compile" and base_module == "re"
        ):
            raise GeneratedCodeRejected(f"forbidden attribute access: *.{attr}")
        if attr in _PIVOT_ATTRS:
            raise GeneratedCodeRejected(
                f"forbidden attribute access: *.{attr} "
                "(reaches another module or interpreter facility)"
            )
        if attr in _FRAME_ATTRS:
            raise GeneratedCodeRejected(
                f"forbidden attribute access: *.{attr} (frame or code internals)"
            )
        if attr in _DECODER_NAMES:
            raise GeneratedCodeRejected(
                f"forbidden attribute access: *.{attr} (payload decoder)"
            )
        if base_module and attr in _MODULE_ATTR_DENY.get(base_module, ()):
            raise GeneratedCodeRejected(
                f"forbidden attribute access: {base_module}.{attr} "
                "(submodule outside the allowlist)"
            )
        self.generic_visit(node)

    # -- calls -------------------------------------------------------------

    def visit_Call(self, node: ast.Call) -> None:
        func = node.func
        if isinstance(func, ast.Attribute) and func.attr in _FORBIDDEN_OS_ATTRS:
            raise GeneratedCodeRejected(
                f"forbidden call: *.{func.attr}(...) (process/OS-escape surface)"
            )
        if isinstance(func, ast.Name) and func.id in _FORBIDDEN_CALL_NAMES:
            raise GeneratedCodeRejected(f"forbidden call: {func.id}(...)")
        if isinstance(func, ast.Attribute) and func.attr in _FORBIDDEN_CALL_NAMES:
            base = func.value
            re_compile = (
                func.attr == "compile"
                and isinstance(base, ast.Name)
                and self._aliases.get(base.id) == "re"
            )
            if not re_compile:
                raise GeneratedCodeRejected(f"forbidden call: *.{func.attr}(...)")
        if isinstance(func, ast.Name) and func.id in _REFLECTION_FUNCS:
            self._check_reflection(func.id, node)
            # The function name itself is a direct call, not a value use.
            for arg in node.args:
                self.visit(arg)
            for keyword in node.keywords:
                self.visit(keyword)
            return
        self.generic_visit(node)

    def _check_reflection(self, func_name: str, node: ast.Call) -> None:
        for arg in node.args:
            if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                if _is_dunder(arg.value) and arg.value not in _ALLOWED_DUNDER_NAMES:
                    raise GeneratedCodeRejected(
                        f"forbidden reflection: {func_name}(..., {arg.value!r}, ...)"
                    )
        if len(node.args) < 2:
            return
        attr_arg = node.args[1]
        literal = isinstance(attr_arg, ast.Constant) and isinstance(attr_arg.value, str)
        if literal:
            problem = _literal_attr_problem(attr_arg.value)
            if problem:
                raise GeneratedCodeRejected(
                    f"forbidden reflection: {func_name}(..., {attr_arg.value!r}, ...) "
                    f"({problem})"
                )
        elif func_name in _LITERAL_ONLY_REFLECTION_FUNCS:
            raise GeneratedCodeRejected(
                f"forbidden reflection: {func_name}(...) with a non-literal "
                "attribute name (the name cannot be checked statically)"
            )

    # -- constants ---------------------------------------------------------

    def visit_Constant(self, node: ast.Constant) -> None:
        value = node.value
        if isinstance(value, bytes):
            text = value.decode("latin-1")
        elif isinstance(value, str):
            text = value
        else:
            return
        if _FORMAT_DUNDER_FIELD.search(text):
            raise GeneratedCodeRejected(
                "forbidden attribute access: a format string field walks a "
                "dunder attribute"
            )
        if _looks_like_encoded_code(text):
            raise GeneratedCodeRejected(
                "forbidden encoded payload: a long base64 literal that decodes to code"
            )


def _looks_like_encoded_code(text: str) -> bool:
    if len(text) < _BLOB_MIN_LENGTH or not _BASE64_BLOB.fullmatch(text):
        return False
    try:
        decoded = binascii.a2b_base64(text, strict_mode=True).decode("utf-8")
    except (binascii.Error, ValueError, UnicodeDecodeError):
        return False
    try:
        ast.parse(decoded)
        return True
    except (SyntaxError, ValueError, RecursionError):
        pass
    return any(token in decoded for token in _PAYLOAD_TOKENS)


def validate_generated_code(source: str) -> None:
    """Validate generated Python source before it is persisted.

    Raises :class:`GeneratedCodeRejected` on:
      * a syntax error (unparseable source),
      * an AST node type outside ``_ALLOWED_NODE_TYPES``,
      * an import outside :data:`ALLOWED_MODULES` (relative and star imports
        included), or an ``os`` member outside :data:`ALLOWED_OS_ATTRS`,
      * a builtin outside :data:`ALLOWED_BUILTINS`, used, bound or aliased,
      * any ``os.system`` / ``os.popen`` / ``os.exec*`` / ``os.spawn*`` /
        ``os.posix_spawn*`` / ``os.fork*``-shaped call,
      * a call to ``__import__`` / ``eval`` / ``exec`` / ``compile``,
      * dunder, frame/code-internal or module-pivot attribute access,
      * ``getattr``/``setattr``/``delattr`` without a literal, harmless name,
      * a payload decoder call or a base64 literal that decodes to code.

    Returns ``None`` on success (no exception). Never mutates *source*.
    """
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:
        raise GeneratedCodeRejected(f"syntax error in generated code: {exc}") from exc
    except (ValueError, RecursionError) as exc:
        # NUL bytes and pathological nesting: refuse, never crash the caller.
        raise GeneratedCodeRejected(f"unparseable generated code: {exc}") from exc

    _check_node_types(tree)
    _check_imports(tree)
    _Checker(tree).visit(tree)
