"""CIT-755: ``ARBITER_GOVERNANCE_BYPASS`` is read when a gate is built.

The in-child gates run in the agent's interpreter, so agent or tool code can
write ``os.environ`` after the gate exists. A per-call read would let that code
turn a strict-mode refusal into a would-block. This guard lists every place
under ``arbiter/workerWrapper`` that reads the variable; a new reader must be
added here on purpose.
"""

from __future__ import annotations

import ast
import os

_WORKER_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
_VAR = 'ARBITER_GOVERNANCE_BYPASS'

# (module, enclosing function) pairs that may read the variable.
# ``supervisor_path_policy`` and the verdict-table helper run in the parent
# process, which agent code cannot reach.
_ALLOWED_READS = {
    ('approval_policy_gate.py', 'ApprovalPolicyGate.__init__'),
    ('constitution_gate.py', '_governance_bypass'),
    ('supervisor_path_policy.py', 'evaluate_supervisor_path_policies'),
}

# Callers of ``_governance_bypass()`` in constitution_gate.py.
_ALLOWED_HELPER_CALLERS = {
    'ConstitutionGate.__init__',
    '_shadow_verdict_table',
}


def _modules():
    for name in sorted(os.listdir(_WORKER_DIR)):
        if name.endswith('.py'):
            path = os.path.join(_WORKER_DIR, name)
            with open(path, encoding='utf-8') as fh:
                yield name, ast.parse(fh.read())


def test_only_gate_construction_and_parent_side_code_reads_the_variable():
    found = set()
    for name, tree in _modules():
        docstrings = set()
        for n in ast.walk(tree):
            if isinstance(n, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                body = n.body
                if (
                    body
                    and isinstance(body[0], ast.Expr)
                    and isinstance(body[0].value, ast.Constant)
                ):
                    docstrings.add(id(body[0].value))
        hits: list[str] = []
        _walk_code(tree, [], hits, docstrings)
        found.update((name, h) for h in hits)
    assert found == _ALLOWED_READS


def _walk_code(node, scope, hits, docstrings):
    for child in ast.iter_child_nodes(node):
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            _walk_code(child, scope + [child.name], hits, docstrings)
        else:
            if (
                isinstance(child, ast.Constant)
                and child.value == _VAR
                and id(child) not in docstrings
            ):
                hits.append('.'.join(scope))
            _walk_code(child, scope, hits, docstrings)


def test_the_constitution_helper_is_called_only_from_construction_or_the_parent():
    tree = dict(_modules())['constitution_gate.py']
    callers = set()

    def visit(node, scope):
        for child in ast.iter_child_nodes(node):
            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                visit(child, scope + [child.name])
                continue
            if (
                isinstance(child, ast.Call)
                and isinstance(child.func, ast.Name)
                and child.func.id == '_governance_bypass'
            ):
                callers.add('.'.join(scope))
            visit(child, scope)

    visit(tree, [])
    assert callers == _ALLOWED_HELPER_CALLERS
