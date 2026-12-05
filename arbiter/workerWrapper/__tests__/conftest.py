"""Per-test hygiene for the workerWrapper suite.

``agent_runner._install_tool_call_hooks`` patches ``strands.Agent.__init__`` in
place (CIT-605). The worker runs one install per subprocess, but the test
process is reused across files, so every test gets the patch undone afterwards.
"""

import sys

import pytest


@pytest.fixture(autouse=True)
def _restore_strands_agent_init():
    yield
    runner = sys.modules.get('agent_runner')
    if runner is not None and hasattr(runner, '_uninstall_tool_call_hooks'):
        runner._uninstall_tool_call_hooks()
