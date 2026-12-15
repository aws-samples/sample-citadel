"""Governance helpers for the Worker Wrapper (worker-pre-filter scope).

Citadel enforces tool-call governance at TWO independent layers per QD-5:

  Layer 1 — worker-pre-filter (this module, scope_evaluated='worker-pre-filter'):
    Functions `get_blocked_tools`, `apply_tool_restrictions`, and
    `apply_step_constraints` run at dispatch time BEFORE the agent
    subprocess starts. They strip forbidden tool IDs from the agent's
    tool list based on step_constraints coming from the orchestration
    payload. Findings emitted here carry scope='worker-pre-filter'.

  Layer 2 — worker-tool-handler (see governed_tool_handler.py,
    scope_evaluated='worker-tool-handler'):
    A Strands AgentToolHandler subclass whose preprocess() method
    intercepts each individual tool invocation inside the running
    agent subprocess and short-circuits it if the tool is denied.
    Findings emitted here carry scope='worker-tool-handler'.

Per QD-5 the two layers' findings MUST NEVER be merged or deduplicated
— they represent independent defensive checkpoints. A denied tool call
normally produces TWO findings (one per layer).

Each layer's scope constant is exported here and in governed_tool_handler
for symmetric reference:

  - SCOPE_WORKER_PRE_FILTER    = 'worker-pre-filter'
  - SCOPE_WORKER_TOOL_HANDLER  = 'worker-tool-handler'  (governed_tool_handler.py)

Pure functions; no I/O from this module beyond WARN logs emitted by the
decision 67caf7b0 size-cap enforcement (oversized overrides are skipped,
never truncated, never fatal). The actual ledger write path
for layer 1 is in index.py::process_event where step constraints are
applied; it uses arbiter/governance/ledger.py::write_finding.

Spec: arbiter-governance-engine/requirements.md Requirement 9.6–9.8.
Plan: US-ARB-015 Δ 14. QD-5 distinct-scope rule.
"""

import json
import logging
import os
from typing import Any

logger = logging.getLogger(__name__)

# Decision 67caf7b0: size caps on per-task/per-node overrides. Violations
# SKIP the override entirely with a WARN — never truncate, never fail the
# task/node.
DEFAULT_MAX_PROMPT_ADDITION_CHARS = 4000
MAX_MODEL_OVERRIDE_CHARS = 256


def get_max_prompt_addition_chars() -> int:
    """Effective systemPromptAddition cap from WORKER_MAX_PROMPT_ADDITION_CHARS.

    Re-read from the environment on every call (matching the worker's
    per-call ``os.environ`` access idiom, e.g. agent_runner's MODEL_OVERRIDE
    read). Falls back to ``DEFAULT_MAX_PROMPT_ADDITION_CHARS`` when the
    variable is missing, non-integer, or non-positive.
    """
    raw = os.environ.get('WORKER_MAX_PROMPT_ADDITION_CHARS')
    if raw is None:
        return DEFAULT_MAX_PROMPT_ADDITION_CHARS
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_MAX_PROMPT_ADDITION_CHARS
    if value <= 0:
        return DEFAULT_MAX_PROMPT_ADDITION_CHARS
    return value

# US-ARB-015: scope identifier for findings emitted from this layer. Paired
# with SCOPE_WORKER_TOOL_HANDLER in governed_tool_handler.py. QD-5 mandates
# both layers fire independently; the constants are exported here purely for
# symmetric reference and type-safe imports.
SCOPE_WORKER_PRE_FILTER = 'worker-pre-filter'


def apply_step_constraints(tools: list[str], step_constraints: dict | None) -> list[str]:
    """Filter agent tools to intersection with stepConstraints.allowedTools.

    If step_constraints is None or has no allowedTools, returns all tools unchanged
    (backward compatible — Req 13.5).

    Args:
        tools: The agent's configured tool IDs.
        step_constraints: Optional dict with 'allowedTools', 'maxIterations', etc.

    Returns:
        Filtered list of tool IDs (intersection of agent tools and allowedTools).
    """
    if not step_constraints or 'allowedTools' not in step_constraints:
        return list(tools)

    allowed = set(step_constraints['allowedTools'])
    filtered = [t for t in tools if t in allowed]
    blocked = [t for t in tools if t not in allowed]
    return filtered


def get_blocked_tools(tools: list[str], step_constraints: dict | None) -> list[str]:
    """Return the list of tools that were blocked by step constraints.

    Used for governance enforcement logging (Req 13 AC 7).
    """
    if not step_constraints or 'allowedTools' not in step_constraints:
        return []
    allowed = set(step_constraints['allowedTools'])
    return [t for t in tools if t not in allowed]


def apply_tool_restrictions(tools: list[str], tool_restrictions: list[str] | None) -> list[str]:
    """Exclude tools listed in binding toolRestrictions.

    Unrecognized tool IDs (not in agent tools) are silently ignored (Req 3.7).

    Args:
        tools: The agent's current tool IDs.
        tool_restrictions: Optional list of tool IDs to exclude.

    Returns:
        Filtered list with restricted tools removed.
    """
    if not tool_restrictions:
        return list(tools)

    restrictions = set(tool_restrictions)
    return [t for t in tools if t not in restrictions]


def apply_system_prompt_addition(system_prompt: str, addition: str | None) -> str:
    """Append systemPromptAddition to the agent's system prompt.

    Enforces the decision 67caf7b0 size cap here so BOTH callers — the
    supervisor task path and the workflow-node path — get the rule with no
    caller changes. The length check runs on the stripped value; an
    over-cap addition is SKIPPED entirely (never truncated) with a WARN,
    and the prompt is returned unchanged so the task/node proceeds.

    Args:
        system_prompt: The agent's existing system prompt / description.
        addition: Optional text to append.

    Returns:
        The combined system prompt, or ``system_prompt`` unchanged when the
        addition is falsy or exceeds the cap.
    """
    if not addition:
        return system_prompt
    if isinstance(addition, str):
        cap = get_max_prompt_addition_chars()
        length = len(addition.strip())
        if length > cap:
            logger.warning(json.dumps({
                'level': 'WARN',
                'component': 'WorkerGovernance',
                'action': 'system_prompt_addition_skipped',
                'reason': 'systemPromptAddition exceeds cap; override skipped '
                          'entirely (never truncated)',
                'length': length,
                'cap': cap,
            }))
            return system_prompt
    return system_prompt + '\n' + addition


def declared_tool_identifiers(tools: Any) -> list[str]:
    """Every identifier an agent's ``config['tools']`` entries go by.

    Entries are bare toolIds (strings) or dicts with ``name`` and/or
    ``toolId`` (the worker resolves a tool's name as ``name or toolId``), so
    both are collected, order-preserving and de-duplicated.
    """
    out: list[str] = []
    for entry in tools or []:
        candidates = (
            [entry.get('name'), entry.get('toolId')]
            if isinstance(entry, dict) else [entry]
        )
        for c in candidates:
            if isinstance(c, str) and c and c not in out:
                out.append(c)
    return out


#: Env var of the agent child that lists the capability brokers it may call.
#: ``common/capabilities.py`` reads the same name (a test pins both).
CAPABILITY_BROKERS_ENV = 'CITADEL_CAPABILITY_BROKERS'

#: Env var that switches the agent child's ledger steps to the ledger broker.
#: ``governance/tool_ledger_client.py`` reads the same name (a test pins both).
LEDGER_BROKER_URL_ENV = 'CITADEL_LEDGER_BROKER_URL'


def build_subprocess_env(
    base_env: dict,
    app_config: dict | None = None,
    model_override: str | None = None,
    max_iterations: int | None = None,
    agent_id: str | None = None,
    workflow_id: str | None = None,
    denied_tools: list[str] | None = None,
    eval_run_id: str | None = None,
    execution_id: str | None = None,
    node_id: str | None = None,
    org_id: str | None = None,
    dispatch_generation: int | None = None,
    approval_required_tools: list[str] | None = None,
    workflow_definition_id: str | None = None,
    tool_breaker_targets: dict | None = None,
    run_id: str | None = None,
    declared_tools: list[Any] | None = None,
    governance_snapshot_path: str | None = None,
    governance_findings_outbox_path: str | None = None,
    governance_snapshot_sha256: str | None = None,
    approved_tool_calls: list[str] | None = None,
    approval_policies_enabled: bool = False,
    denied_tool_selectors: list[dict] | None = None,
    constitution_mode: str | None = None,
    capability_brokers: list[dict] | None = None,
    ledger_broker_url: str | None = None,
) -> dict:
    """Build the subprocess environment with governance and config overrides.

    Injects ``APP_CONFIG``, ``MODEL_OVERRIDE``, ``MAX_ITERATIONS``, and the
    US-ARB-012a governance-injection triplet (``CITADEL_AGENT_ID``,
    ``CITADEL_WORKFLOW_ID``, ``DENIED_TOOLS``) as needed. When a value is
    ``None``/empty the corresponding env var is not set — keeps the
    existing callers backward compatible.

    The governance triplet drives ``agent_runner._install_tool_call_hooks``
    (which builds the ``GovernanceEvaluator`` on the live BeforeToolCallEvent
    seam, finding 027c4a89):
      - ``CITADEL_AGENT_ID`` is the trigger. When absent the runner does
        NOT install the governance hook, so legacy callers see no change.
      - ``CITADEL_WORKFLOW_ID`` flows into every finding written at scope
        ``'worker-tool-handler'`` for trace correlation.
      - ``DENIED_TOOLS`` is the comma-separated allow-list of tools the
        evaluator will deny at tool-call time. Callers are responsible for
        unioning any per-run forbiddenTools (CIT-102 Pass B) into
        ``denied_tools`` BEFORE calling this function — this function only
        serializes whatever set it is given, it never merges.

    ``eval_run_id`` (CIT-102 Pass B) is additive and optional: when a
    non-empty string, sets ``CITADEL_EVAL_RUN_ID`` so
    ``agent_runner._install_tool_call_hooks`` stamps it on the
    ``GovernanceEvaluator`` it constructs. Omitted entirely when absent —
    every non-eval caller (the overwhelming majority) produces a
    byte-identical env dict to the pre-CIT-102 shape.

    Args:
        base_env: The base environment dict (typically ``os.environ.copy()``).
        app_config: Optional app configuration values to serialise as JSON.
        model_override: Optional Bedrock model ID override.
        max_iterations: Optional max LLM conversation turns.
        agent_id: Optional agent identifier for QD-5 layer-2 findings.
        workflow_id: Optional workflow/orchestration identifier for QD-5
            layer-2 findings.
        denied_tools: Optional list of tool IDs the layer-2 handler must
            deny. Non-string entries and empty strings are filtered out
            so a stray ``None`` from upstream doesn't produce garbage.
        eval_run_id: Optional eval-run correlation id (CIT-102 Pass B) to
            stamp on every finding the layer-2 handler writes during this
            dispatch.

        capability_brokers: Optional list of the capability brokers the agent
            declares (CIT-826): ``{integrationId, capability, url}`` entries
            that the credential vender resolved and the worker validated.
            Serialised to ``CITADEL_CAPABILITY_BROKERS`` for
            ``common.capabilities.call_capability``. Holds no credential and
            no role. Absent when there is none.

        ledger_broker_url: Optional function URL of the tool-execution ledger
            broker (CIT-834). Set as ``CITADEL_LEDGER_BROKER_URL`` for the
            agent child only, which sends every ledger step of its idempotency
            hook there. The worker's own environment never carries it.

    Returns:
        The augmented environment dict.
    """
    env = dict(base_env)

    if app_config is not None:
        env['APP_CONFIG'] = json.dumps(app_config)

    if model_override is not None:
        # Decision 67caf7b0: 256-char hygiene cap, same skip+WARN semantics
        # as systemPromptAddition — the env var is never installed with an
        # over-cap value and the task/node proceeds without the override.
        override_length = (
            len(model_override.strip()) if isinstance(model_override, str) else None
        )
        if override_length is not None and override_length > MAX_MODEL_OVERRIDE_CHARS:
            logger.warning(json.dumps({
                'level': 'WARN',
                'component': 'WorkerGovernance',
                'action': 'model_override_skipped',
                'reason': 'modelOverride exceeds cap; override skipped '
                          'entirely (never truncated)',
                'length': override_length,
                'cap': MAX_MODEL_OVERRIDE_CHARS,
                'agentId': agent_id,
                'workflowId': workflow_id,
            }))
        else:
            env['MODEL_OVERRIDE'] = model_override

    if max_iterations is not None:
        env['MAX_ITERATIONS'] = str(max_iterations)

    # US-ARB-012a layer-2 governance triplet.
    if agent_id:
        env['CITADEL_AGENT_ID'] = agent_id
    if workflow_id:
        env['CITADEL_WORKFLOW_ID'] = workflow_id
    if denied_tools:
        # Preserve order for determinism and strip falsy entries so a
        # caller-supplied ``[None, '']`` does not serialise to ``,,``.
        cleaned = [str(t) for t in denied_tools if t]
        if cleaned:
            env['DENIED_TOOLS'] = ','.join(cleaned)
    # CIT-641: blocking approval-policy selectors for the supervisor task path,
    # a JSON list the child matches against every tool call (policy ids and
    # selectors only; never arguments).  Server-assembled and delivered like
    # DENIED_TOOLS and TOOL_BREAKER_TARGETS.  Absent when there is none.
    if denied_tool_selectors:
        env['DENIED_TOOL_SELECTORS'] = json.dumps(
            list(denied_tool_selectors), sort_keys=True, separators=(',', ':')
        )

    # CIT-826: the brokers the agent may call, for common.capabilities.
    if capability_brokers:
        env[CAPABILITY_BROKERS_ENV] = json.dumps(
            list(capability_brokers), sort_keys=True, separators=(',', ':')
        )

    # CIT-834: the child's ledger transport (see governance/tool_ledger_client.py).
    if isinstance(ledger_broker_url, str) and ledger_broker_url:
        env[LEDGER_BROKER_URL_ENV] = ledger_broker_url

    # CIT-102 Pass B: additive eval-run correlation id.
    if isinstance(eval_run_id, str) and eval_run_id:
        env['CITADEL_EVAL_RUN_ID'] = eval_run_id

    # Tool-call idempotency (PR1): the execution/node/org context threaded to
    # the worker subprocess, consumed by
    # agent_runner._install_idempotency_hook to build the ledger key
    # (orgId#executionId, nodeId#...). All three are additive and optional:
    # when any is absent the hook is a back-compat no-op (idempotency
    # disabled, pure pre-feature behavior preserved). ``org_id`` MUST be
    # resolved server-side by the caller (execution row / trusted env) — this
    # function only serializes whatever trusted value it is given, and NEVER
    # reads it from a subprocess-supplied payload. An empty org_id is allowed
    # (executionId is globally unique, so the key stays unique; the org prefix
    # is defense-in-depth cross-org isolation).
    if isinstance(execution_id, str) and execution_id:
        env['CITADEL_EXECUTION_ID'] = execution_id
    if isinstance(node_id, str) and node_id:
        env['CITADEL_NODE_ID'] = node_id
    if isinstance(org_id, str) and org_id:
        env['CITADEL_ORG_ID'] = org_id

    # PR2 dispatch-generation fence: the per-node generation this dispatch was
    # written under. Consumed by agent_runner._install_idempotency_hook and
    # passed to the ledger reserve so a stale (re-dispatched-away) worker is
    # refused before any side effect. Additive and optional — absent (or a
    # bool, which is not a valid generation) leaves the reserve unfenced
    # (exactly-once-within-attempt only), preserving back-compat.
    if isinstance(dispatch_generation, int) and not isinstance(dispatch_generation, bool):
        env['CITADEL_DISPATCH_GENERATION'] = str(dispatch_generation)

    # Approval-required tool gating (finding c947aa77). The OPT-IN gated set is
    # serialized to ``APPROVAL_REQUIRED_TOOLS`` exactly like ``DENIED_TOOLS``
    # (comma-separated, order-preserving, falsy entries stripped) — assembled
    # server-side per dispatch, NEVER delivered via the S3 tool module (finding
    # 588c7fb8). ``workflow_definition_id`` is the reusable workflow-DEFINITION
    # id (the grant scope's third-from-last tuple element, distinct from the
    # per-run executionId carried in CITADEL_WORKFLOW_ID / CITADEL_EXECUTION_ID)
    # — the evaluator combines it with CITADEL_ORG_ID / _NODE_ID / _EXECUTION_ID
    # to locate and single-use-consume the (org, workflowDef, node, tool) grant.
    # Both additive and optional: absent leaves the pre-feature env untouched
    # (no tool gated), and the gate is a fail-safe refuse for a gated tool with
    # an incomplete context.
    if approval_required_tools:
        cleaned_approval = [str(t) for t in approval_required_tools if t]
        if cleaned_approval:
            env['APPROVAL_REQUIRED_TOOLS'] = ','.join(cleaned_approval)
    if isinstance(workflow_definition_id, str) and workflow_definition_id:
        env['CITADEL_WORKFLOW_DEFINITION_ID'] = workflow_definition_id

    # Parked tool-call approvals (CIT-031): the call keys a human already
    # approved for THIS node, read by the parent from the execution row (never
    # from the dispatch message). The REQUIRE_APPROVAL phase lets a call whose
    # key is listed run instead of parking the node again. Absent/empty leaves
    # the pre-feature env untouched.
    if approved_tool_calls:
        cleaned_calls = [str(k) for k in approved_tool_calls if k]
        if cleaned_calls:
            env['CITADEL_APPROVED_TOOL_CALLS'] = json.dumps(cleaned_calls)

    # Approval policies (CIT-031): ``1`` tells the child that the parent has a
    # policy table configured and put the organisation's policies in the
    # governance snapshot. Absent means the phase is skipped (the table name
    # itself never reaches the credential-less child).
    if approval_policies_enabled:
        env['CITADEL_APPROVAL_POLICIES'] = '1'

    # Constitution gate evidence. ``run_id`` is the server-minted correlation
    # id carried on the dispatch message; ``declared_tools`` is the agent's
    # declared tool list (config['tools']), used to detect a tool outside the
    # agent's declared scope. An EMPTY declared list is still set (the agent
    # declared no tools); only ``None`` leaves the variable unset, which the
    # gate treats as an unknown scope.
    if isinstance(run_id, str) and run_id:
        env['CITADEL_RUN_ID'] = run_id
    if declared_tools is not None:
        env['CITADEL_DECLARED_TOOLS'] = ','.join(
            declared_tool_identifiers(declared_tools)
        )
    # Read-only governance evidence the parent loaded with the worker's own
    # credentials (the subprocess has none of them). Optional: absent means
    # the gate reads live and fails closed.
    if isinstance(governance_snapshot_path, str) and governance_snapshot_path:
        env['CITADEL_GOVERNANCE_STATE_FILE'] = governance_snapshot_path
        # Digest of the bytes the parent wrote; the child refuses a snapshot
        # that does not hash to it.
        if isinstance(governance_snapshot_sha256, str) and governance_snapshot_sha256:
            env['CITADEL_GOVERNANCE_STATE_SHA256'] = governance_snapshot_sha256
    # The enforcement mode the parent loaded (CIT-664). The child decides each
    # call from the parent's verdict table; this is the mode it follows when the
    # table or the file cannot be trusted. Absent or unknown means strict.
    if constitution_mode in ('strict', 'shadow', 'permissive'):
        env['CITADEL_CONSTITUTION_MODE'] = constitution_mode
    # Parent-created private file the gate appends constitution findings to
    # (the subprocess cannot write the ledger); the parent writes them after
    # the subprocess exits. Absent means the gate writes directly.
    if (
        isinstance(governance_findings_outbox_path, str)
        and governance_findings_outbox_path
    ):
        env['CITADEL_GOVERNANCE_FINDINGS_OUTBOX'] = governance_findings_outbox_path

    # Per-target circuit breaker (task 28d624b1). The per-dispatch map of tool
    # NAME -> [targetKind, targetId] the worker's breaker resolves against.
    # Assembled server-side (index.py, from each tool config's external
    # binding) and delivered like DENIED_TOOLS — NEVER via the S3-hosted tool
    # module (finding 588c7fb8). Additive/optional: absent leaves the
    # pre-feature env untouched, and a tool with no entry resolves to no target
    # (breaker skipped for it — local/deterministic tools, D7). The TOOL_BREAKER_*
    # tunables + TOOL_BREAKER_TABLE are Lambda env vars already present in
    # ``base_env`` (delivered CDK -> function env), so they propagate to the
    # subprocess via ``dict(base_env)`` above without explicit threading here.
    if tool_breaker_targets:
        cleaned_targets = {
            str(name): [str(spec[0]), str(spec[1])]
            for name, spec in tool_breaker_targets.items()
            if isinstance(spec, (list, tuple)) and len(spec) == 2 and spec[0] and spec[1]
        }
        if cleaned_targets:
            env['TOOL_BREAKER_TARGETS'] = json.dumps(cleaned_targets, sort_keys=True)

    return env
