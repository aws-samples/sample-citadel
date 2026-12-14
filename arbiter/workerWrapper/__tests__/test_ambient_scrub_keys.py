"""Credential-bearing env keys the agent child must never inherit.

The agent child's environment is built by ``credential_guard.build_agent_credential_env``
from the runner function's own environment, so every key through which the
SDK or the Lambda runtime hands out the worker's or the runner's role
credentials must be on the scrub list.

(This file held the parent-hardening tests until CIT-812. The worker no longer
runs agent code and no longer calls ``prctl``; the process-group and
daemonised-grandchild tests moved to ``test_agent_runner_host.py``.)
"""
from __future__ import annotations

import pytest

import credential_guard as cg

_NEW_SCRUBBED_KEYS = (
    'AWS_LAMBDA_RUNTIME_API',
    'AWS_CONTAINER_CREDENTIALS_FULL_URI',
    'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
    'AWS_CONTAINER_AUTHORIZATION_TOKEN',
    'AWS_WEB_IDENTITY_TOKEN_FILE',
)


# ---------------------------------------------------------------------------
# Scrubbed key set
# ---------------------------------------------------------------------------

class TestNewScrubbedKeys:
    @pytest.mark.parametrize('key', _NEW_SCRUBBED_KEYS)
    def test_key_is_in_ambient_set(self, key):
        assert key in cg.AMBIENT_AWS_KEYS

    @pytest.mark.parametrize('mode,creds', [
        ('none', None),
        ('scoped', {'accessKeyId': 'A', 'secretAccessKey': 'S', 'sessionToken': 'T'}),
    ])
    def test_child_env_lacks_new_keys(self, mode, creds):
        base = {k: 'leak' for k in _NEW_SCRUBBED_KEYS}
        base['PATH'] = '/usr/bin'
        env = cg.build_agent_credential_env(base, creds, credential_mode=mode)
        for key in _NEW_SCRUBBED_KEYS:
            assert key not in env
        assert env['PATH'] == '/usr/bin'
