"""The tenant id of an agent run (CIT-866, decision D37 option D2).

The agent runner function is created with Lambda tenant isolation: Lambda gives
every tenant id its own execution environments and never reuses one for another
tenant id. The worker names the tenant on every invoke, and the tenant is the
organisation of the run. Two organisations must never share a tenant id, so the
organisation maps to the id by a one-to-one rule. Anything that cannot be mapped
is refused: a cut or hashed id could give two organisations the same environment.

The service accepts 1 to 256 characters of ``[a-zA-Z0-9._:/=+\\-@ ]``
(``aws lambda invoke help``, the ``TenantId`` member of the SDK's Invoke
operation, which the tests read from the installed botocore). Whether it
compares ids with case is not documented, so the mapping is one-to-one when the
service folds case too: it writes lower-case letters only.

The rule:

* ``a`` to ``z``, ``0`` to ``9``, ``.``, ``_`` and ``-`` stand for themselves;
* an upper-case ``A`` to ``Z`` is ``+`` followed by the lower-case letter;
* every other character, ``+`` and ``=`` included, is written as ``=HH`` for each
  byte of its UTF-8 form, with ``HH`` in upper-case hexadecimal.

Reading an id back is therefore unambiguous: ``+`` and ``=`` open an escape and
nothing else produces them. An organisation named ``Acme Corp`` is ``+acme=20+corp``.

Nothing here reads the environment or an event: the caller passes the
organisation of the run's own server-side record.
"""
from __future__ import annotations

MAX_TENANT_ID_CHARS = 256

_LITERAL = frozenset('abcdefghijklmnopqrstuvwxyz0123456789._-')
_UPPER = frozenset('ABCDEFGHIJKLMNOPQRSTUVWXYZ')


def encode_tenant_id(org_id) -> str:
    """The tenant id of the organisation ``org_id`` (see the module text).

    Raises ``ValueError`` when ``org_id`` is not a string with a visible
    character, or when its encoding is longer than the service allows.
    """
    if not isinstance(org_id, str) or not org_id.strip():
        raise ValueError('the run has no organisation')
    parts: list[str] = []
    for ch in org_id:
        if ch in _LITERAL:
            parts.append(ch)
        elif ch in _UPPER:
            parts.append('+' + ch.lower())
        else:
            parts.append(''.join('=%02X' % byte for byte in ch.encode('utf-8')))
    tenant_id = ''.join(parts)
    if len(tenant_id) > MAX_TENANT_ID_CHARS:
        raise ValueError(
            f'the organisation name needs {len(tenant_id)} characters as a tenant id; '
            f'the service allows {MAX_TENANT_ID_CHARS}')
    return tenant_id
