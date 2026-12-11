"""Supervisor test defaults.

CIT-772: ``process_agent_call`` sends to the queue named by the Supervisor's own
environment (``WORKER_QUEUE_URL``, or ``FABRICATOR_QUEUE_URL`` for the system
fabricator agent), not to the agent config's ``action.target``, and refuses to
send when the variable is unset. Every test in this directory therefore runs
with both set; a test that needs a different value or none overrides them with
``monkeypatch``.
"""
import pytest


@pytest.fixture(autouse=True)
def _supervisor_dispatch_queue_env(monkeypatch):
    monkeypatch.setenv("WORKER_QUEUE_URL", "https://sqs.fake/worker")
    monkeypatch.setenv("FABRICATOR_QUEUE_URL", "https://sqs.fake/fabricator")
