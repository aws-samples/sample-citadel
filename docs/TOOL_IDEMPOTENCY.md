# Tool-Call Idempotency

Makes a **governed worker tool call** exactly-once and safe under a reservation
race, using an org-scoped, TTL'd DynamoDB ledger, a worker
`dispatchGeneration` fence, and CMK-encrypted S3 offload of oversized results.

> History: PR1 shipped canonicalization + ledger + reserve/execute/finalize
> (exactly-once *within an attempt*). PR2 landed the `dispatchGeneration`
> fence, the S3 result offload, and client-token passthrough — completing the
> capability. The guarantee below is the current, post-fence statement.

## Scope: governed workflow-node calls and the worker-dispatched Run-tool path

Everything above describes the governed path: a tool call dispatched as a
**workflow-node call through the step runner / worker wrapper**, which is the
only path that reserves against the ledger and can be fenced by
`dispatchGeneration`. `testTool` (the console "Run tool" mutation) is now
**inside this guarantee**: it is backed by `tool-run-resolver.ts`, a thin
resolver that synchronously `RequestResponse`-invokes the arbiter worker
wrapper with a `{kind: 'tool-run'}` request. The worker's
`tool_run_handler.process_tool_run` reuses the SAME governance
(`record_governance_decision`, the organisation's approval policies as the
supervisor path evaluates them, and the `APPROVAL_REQUIRED_TOOLS` set, all
keyed on the tool's name; see `GOVERNANCE_POLICY_MODEL.md` section 9.3) and
idempotency (`execute_idempotent` reserve→execute→finalize) seams as an
in-agent tool call, so a console "Run tool" and an autonomous agent's tool
call can never diverge on auditability (board task 10c3bf48, CIT-741). This replaced the ungoverned in-Lambda `vm` sandbox
(`backend/src/lambda/tool-sandbox.ts`, deleted in Slice 2), which ran a
tool's code directly in a Node `vm` with no ledger reservation at all.

## What is guaranteed — stated precisely

- **Exactly-once execution of a side effect is GUARANTEED for calls that resolve
  to the same idempotency key** — SQS/redelivery, same-attempt SDK/Strands
  retries, and concurrent split-brain with identical keys. The reservation's
  conditional first-write-wins is the mechanism: one caller wins and executes;
  every other caller is absorbed (recorded result) or bounced with a
  **retryable no-execution error** and never executes.
- **Exactly-once across a watchdog re-dispatch is GUARANTEED for workflow-node
  tool calls** (the case PR1 could not close). The step runner increments a
  per-node `dispatchGeneration` on every conditional `pending→running`
  transition; the worker carries the generation it was dispatched under; and
  the reserve is a `TransactWriteItems` whose fence — a `ConditionCheck` on the
  execution row's `nodeResults.<nodeId>.dispatchGeneration`, evaluated in the
  **same atomic write** as the reserve `Put` (no read-then-check TOCTOU
  window) — **refuses a stale (re-dispatched-away) worker before any side
  effect** (`StaleWorkerFencedError`). So a stalled-but-alive original worker
  and a nondeterministic re-dispatch body can no longer both reach an adapter:
  only the current generation's worker executes.
- **Reservation-race safety**: the concurrent loser bounded-polls for the
  winner's result, then returns a retryable error — it never runs the tool. A
  dead holder is reclaimed via a conditional CAS.
- **Faithful replay of large results**: an oversized result is offloaded to a
  CMK-encrypted, org/execution-prefixed S3 object (not truncated), so a
  deduped caller receives the FULL recorded body. The stored `resultRef` is
  re-checked against the caller's org prefix on read (`CrossOrgResultRefError`).

## What is still NOT guaranteed (and why)

- The fence covers tool calls that flow through the ledger **inside the fence
  envelope**. Two paths deliberately opt out and are therefore NOT
  generation-fenced (they retain exactly-once-within-attempt + reservation-race
  safety only):
  - a **supervisor task** tool call (no execution/node/generation context —
    the fence has nothing to evaluate against); and
  - a tool flagged `idempotency.mode='bypass'` (read-only; skips the ledger,
    and therefore the fence). A side-effecting tool mis-flagged `bypass` loses
    both dedupe and the fence — which is why the fail-safe default is `ledger`
    and the write-verb-in-bypass guard blocks in strict enforcement.
- Fence soundness is a JOINT property of the atomic reserve-before-execute seam
  ∧ no bypass path ∧ a generation actually threaded. It is not a standalone
  guarantee for a call that never reserves.
- Concurrent-loser *result delivery* (not *execution*) remains best-effort.
- A call that holds **no node-scope approval grant** is deduplicated by its
  position in the attempt only. A replayed model run that issues one other call
  first lands such a call at a new `callIndex`, misses its row and runs it
  again. A call that holds a grant has the identity row below.

## Replay by call identity (approved calls)

An approved call is re-armed when a later approval on the same node is decided
(`GOVERNANCE_POLICY_MODEL.md` section 9.5), because the node's unfinished turn
is replayed from its start and the replay must pass the gate again. Position
alone cannot tell the replay that the call already ran, so a call whose call
key is among the node-scope grants of the dispatch (`CITADEL_APPROVED_TOOL_CALLS`)
is also recorded under a second row of the same partition:

`nodeId#toolName#argsHash#<occurrence>`

`occurrence` counts the identical calls (same tool, same canonical arguments)
the attempt has made, starting at 0, so two identical calls stay two calls. The
hook reads the identity row first and returns the recorded result when it is
`completed`. Otherwise it reserves the positional row, then the identity row,
runs the tool, and finalizes both. An identity row that is `in_flight` refuses
the call (retryable, no side effect, the positional reservation is released). A
`failed` identity row does not block a later call. A `bypass` tool and a
compensation call keep their positional key only. The identity key cannot equal
a positional or a compensation key for any node id: it ends in `#<digits>`, so
its last 64 characters hold a `#`, which a positional key's last 64 hex digits
never do.

The client token of a grant-holding call is `sha256(pk|identity sk)`, so a
target that deduplicates on it sees the same token wherever the replay issues
the call. After the rollout, a call that was approved before it sees one new
token for the same call.

## Client-token passthrough (optional, per tool)

For a target that supports an end-to-end idempotency token, the idempotency
hook injects one **server-side, AFTER canonicalization** (so it never perturbs
the `argsHash`) and **overwrites any model-supplied value** (so the model
cannot impersonate another org's idempotency namespace). The token is
`sha256(pk|sk)` — deterministic per logical call (a retry re-derives it) and
org-scoped via the `orgId#executionId` partition key. Wiring is gated by a
per-tool `idempotency.clientTokenParam` config.

Inventory note (grounded in the code, not assumed): no existing adapter —
neither the agent-source import adapters nor the integration adapters — reads a
client/idempotency token today. The single server-controlled chokepoint that
sees both the derived key and the tool input is the hook, so injection lives
there; `clientTokenParam` is the forwarding contract for a tool/target that
supports it.

## Key derivation

`argsHash = sha256(canonicalize(toolInput))`. Canonicalization rejects
non-string dict keys deterministically, collapses integral floats and `-0.0`
(`2.0 == 2`, `-0.0 == 0`), rejects `NaN`/`Infinity`, and preserves `null`
(`{"a": null}` never equals `{}`). Dispatch generation is deliberately NOT in
the key — putting it there would mint a fresh key on every re-dispatch and
guarantee duplicates.

## Ledger table

`citadel-tool-execution-ledger-{env}` — PK `orgId#executionId`, SK
`nodeId#callIndex#toolName#argsHash`, TTL attribute `ttl` (48h, derived from the
**server** write time, not a producer clock). It is an **operational dedupe**
table, **NOT an audit artifact** (distinct from the governance ledger (365 days by default)).
`orgId` is resolved server-side from the execution row — never trusted from a
subprocess payload — so the PK prefix gives structural cross-org isolation.

Worker IAM is least-privilege: `PutItem` / `GetItem` / `UpdateItem` on this one
table only — no `DeleteItem` (release is a status transition), no `Scan`/`Query`.
The ledger broker (next section) holds the same three actions on the same table
for the agent child's calls; nothing else holds them.

## The agent child and the ledger broker (CIT-834)

The idempotency hook runs in the agent child, the process that runs agent code.
The credential guard removes every AWS key of the worker from that process
(`arbiter/workerWrapper/credential_guard.py`), and the session it is given
(`credentialMode: scoped`) names no ledger table, so the child cannot write the
ledger itself. Until CIT-834 the first tool call of every workflow node failed
with `LedgerError: ledger fenced reserve transport error ... Unable to locate
credentials` and the node failed before the tool ran.

The child now sends each ledger step (reserve, get, finalize, release) to a
**ledger broker**, `citadel-tool-ledger-{env}`
(`arbiter/ledgerBroker/index.py`), a function behind an `AWS_IAM` function URL.
It is outside the `citadel-cap-` family, so no integration role can call it.

- **Switch.** The worker passes the broker's URL to the child as
  `CITADEL_LEDGER_BROKER_URL`, only when the credential vender confirmed that the
  child's session can call it. `governance/tool_execution_ledger.py` then sends
  every step through `governance/tool_ledger_client.py`, one SigV4-signed request
  signed with the session the child already holds. A value that is set but is not
  a function URL is a ledger error, never a fallback to the table. The worker's
  own process (`LEDGER_BROKER_URL`, a different name) and the broker never set
  the switch, so the console "Run tool" path and the broker use the table.
- **Session.** The vender adds two statements on exactly the broker's function to
  every session it vends (so a concurrent vend that rewrites the agent role's one
  inline policy cannot take them away): `lambda:InvokeFunctionUrl`, and
  `lambda:InvokeFunction` with the condition `lambda:InvokedViaFunctionUrl` true.
  AWS requires both in the caller's identity policy for an `AWS_IAM` function URL
  ([urls-auth](https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html): "Starting
  in October 2025, new function URLs will require both"); the condition keeps a
  direct Invoke API call on the broker refused. An agent with
  `credentialMode: none` now receives a session that holds those two statements and
  nothing else; the worker runs it as `scoped`, and an agent that calls no tool
  never notices. If that vend is refused or fails, the agent runs credential-less
  as before and a tool call fails closed at the hook. The vender accepts a seeded
  system agent (the all-organisations scope) for this ledger-only session and for
  nothing else; an agent of another tenant is refused. The agent boundary
  allows `lambda:InvokeFunctionUrl`, and `lambda:InvokeFunction` only with the
  same condition, on `citadel-tool-ledger-*`, and never names the ledger table or
  the executions table. No run has yet called a function URL with the URL action
  alone, so the pair is taken from the AWS page above; the after-deploy run of
  the Idempotency Smoke Workflow is the proof.
- **What the broker decides**, in order, and refuses on anything else with a
  status and a short code (identity and run refusals all answer the same opaque
  403; a ledger error is a 502; nothing is a success on an error):
  1. the caller is the assumed role `citadel-agent-<agentId>` of its own account
     and partition, read from the signed request context; a key in the body that
     looks like an agent or an organisation is ignored;
  2. the execution row (strongly consistent read) names an organisation, is not
     terminal, holds the node as `running`, and its workflow definition snapshot
     gives that node to the signed agent exactly once (`node.agentId`);
  3. the partition key is built by the broker from that organisation and the
     execution id; the sort key is accepted only as the node's own positional,
     compensation or identity key (`tool_idempotency.build_sort_key`,
     `build_identity_sort_key`), taken apart and rebuilt, so a sibling node's
     row can be neither written nor read; a node id that holds `#` is refused;
  4. `reserve` needs the dispatch generation and runs the ledger's own fenced
     transaction; a stale generation is a 409 and the child gets the ledger's
     `StaleWorkerFencedError`. The broker offers no unfenced reserve.
- **Results.** The broker finalizes and replays through the ledger module, so an
  oversized result is offloaded to the result bucket by the broker and a replay
  returns the whole result inline; the child has no S3 grant. Three limits
  apply, and each fails the call closed: a request body over 6 MiB is refused by
  the broker (413 `request_too_large`; Lambda's own payload limit of about 6 MB
  applies to a request and to a response before and after the function); a
  response over 5 MiB is replaced by a 502 `response_too_large`; and the client
  refuses an answer over 6 MiB.
- **What a hostile child still reaches.** The broker for its own agent's running
  nodes: it can reserve, complete or fail any key of its own node, and it can
  name another running execution of the same agent. For a seeded agent that
  execution can belong to another organisation: the role `citadel-agent-<seed
  id>` is shared by that agent's runs in every organisation, and the broker takes
  the organisation from the execution row without comparing it with the agent's,
  so a child that knows the id (a UUID) of another organisation's running
  execution of the same agent can reserve, finalize or read its own agent's node
  keys there. A tenant agent is held to its own organisation by the vend's
  organisation check, not by the broker. The broker has no reserved concurrency,
  so a child can also drive its invocations (cost, shared account concurrency).
  The hook is a control for honest agent code (a child can probably skip it from
  inside the process), and the ledger is a dedupe table, not an audit record. It
  cannot reach another agent's rows, another table, or any credential.

The seeded smoke agent keeps `credentialMode: none`. Its tool writes the marker
row with its own session, which the vender gives `dynamodb:PutItem` on the
smoke table for that one seeded agent, and only where the table exists
(non-prod). Dispatch passes the agent's registry record id, so the vender
decides from the agent's own stored row, never from the id or any other field
of the request: the row must be the canonical row the seeder writes (key equal
to the id asked for, name `smoke-idempotency-agent`, `createdBy` `seedConfig`,
kind `agent`, the All Organizations scope, and the `codeKey` the seeder scopes
by that id). The thin pointer row under the name, a tenant agent of the same
name, and any other row get nothing.

## Failure matrix

| Outcome | Ledger action | Retryable | Re-executed? |
|---|---|---|---|
| Success | `completed` + result | — | No (replay returns recorded result) |
| Terminal (4xx / `applied`) | `failed` | No | No (replay returns recorded failure) |
| Retryable, provably not sent | `released` | Yes | Yes (next attempt re-reserves) |
| Unknown outcome (5xx/timeout after send, un-tokened) | `failed`, `outcomeIndeterminate` | No | **Never** — fail-safe, surfaced |

## Strands seam

Verified against `strands-agents==1.30.0`: there is no `AgentToolHandler`;
`Agent.__init__` takes `hooks: list[HookProvider]`. The single atomic seam is a
`BeforeToolCallEvent` hook that replaces `selected_tool` with a wrapper whose
`stream()` runs reserve → execute → finalize in one coroutine (no pre/post
window). The synchronous `execute_idempotent` coordinator is the unit-tested
authority for the invariant.

## Manual smoke procedure (non-prod only)

Everything above is unit-tested against fakes. Nothing in the deployed system
previously exercised the seam through a real workflow dispatch — the seam only
installs for a workflow-dispatched node (`CITADEL_EXECUTION_ID`/
`CITADEL_NODE_ID` set), and the one pre-existing seeded runnable agent
(`demo-echo-agent`) has `tools: []`, so it never reached
`_install_idempotency_hook`'s tool-wrapping path in practice.

A dedicated, non-prod-only diagnostic fixture closes that gap:

- **Smoke tool**: `smoke_write_marker`, defined inline in
  `arbiter/seedConfig/smoke_idempotency_agent.py`. It declares no
  `idempotency` config, so `classify_idempotency_mode` fail-safes it to
  `MODE_LEDGER` (side-effecting, never bypassed) — independently reinforced
  by production wiring, since `agent_runner._install_idempotency_hook` never
  passes a `mode_resolver` at all. Each execution that actually runs appends
  one row — keyed by a **freshly minted `uuid.uuid4()`**, never a
  deterministic id — to a dedicated `citadel-smoke-idempotency-{env}`
  DynamoDB table (org-scoped PK, 24h TTL). A duplicate execution is visible
  as a **second row**, never a silent overwrite.
- **Smoke agent**: `smoke-idempotency-agent`, seeded by
  `arbiter/seedConfig/index.py` alongside `demo-echo-agent`, gated on
  `SMOKE_FIXTURES_ENABLED` (set by CDK only when `props.environment !== "prod"`
  in `backend/lib/arbiter-stack.ts` / `backend-stack.ts`). It carries exactly
  the one smoke tool.
- **Smoke workflow**: "Idempotency Smoke Workflow", a single-node blueprint
  seeded by `backend/src/lambda/seed-blueprints/index.ts` under the same gate,
  whose one node dispatches `smoke-idempotency-agent`.
- **Table + IAM**: `SmokeIdempotencyTable` in `backend/lib/arbiter-stack.ts`,
  created only in non-prod. The grant on it is `dynamodb:PutItem` ONLY — no
  Get/Query/Scan/Update/Delete, no wildcard, no path to any product table. The
  smoke tool runs in the agent child, which has no worker credential, so the
  credential vender adds that statement to the session of the seeded
  `smoke-idempotency-agent` record and no other agent (`SMOKE_MARKER_TABLE_NAME`, set
  by the stack outside production), and the agent boundary allows `PutItem` on
  `citadel-smoke-idempotency-*` only.

### Procedure

The seeded row is a **catalog blueprint** (`orgId = 'system'`,
`isBlueprint = 'true'`, `appId = null`), so it does not appear on any app's
Workflows tab and cannot be run directly — import it into an app first,
mirroring the Echo Demo Workflow worked example in
`docs/WORKFLOW_USER_GUIDE.md`:

1. In the blueprint catalog of a **non-production** environment, find
   "Idempotency Smoke Workflow" (category `smoke`) and click "Use in App".
   Any app works as the target — a `DRAFT` app is fine (app status does not
   gate running a workflow).
2. The import creates a `DRAFT` copy in that app carrying **your orgId** —
   this is what satisfies the backend org check; the seeded catalog row is
   `orgId = 'system'` and would be org-denied if run directly.
3. In the app's Workflows tab, click Publish on the imported copy's card —
   Run is disabled until its status is `PUBLISHED`.
4. Click Run.
5. **Check the `WorkerAgentWrapper` CloudWatch log group** for the one node's
   invocation. You should see the idempotency hook's reserve→execute→finalize
   pair for the `smoke_write_marker` tool call — no `StaleWorkerFencedError`,
   no `RetryableNoExecutionError`, one `finalize_success`. The hook runs in the
   agent child, which the worker runs in the agent runner function, and its
   steps go to the ledger broker: the **`citadel-tool-ledger-{env}` log group**
   must hold no `refused`, `stale_worker` or `ledger_error` line for the run (the
   broker logs refusals and errors only).
6. **Check the tool-execution ledger table**
   (`citadel-tool-execution-ledger-{env}`) for exactly **one** row keyed by
   this execution/node/call-index/tool-name/argsHash, `status = completed`,
   with a `ttl` attribute set (48h out).
7. **Check the smoke table** (`citadel-smoke-idempotency-{env}`) for exactly
   **one** row — a fresh `markerId` uuid, `orgId`, `writtenAt`, and `ttl` (24h
   out). One row = the fence held for a normal, non-retried run.

### Exercising the fence (forced retry / re-dispatch)

To prove the `dispatchGeneration` fence actually holds under a re-dispatch
(not just a normal run):

1. Trigger a re-dispatch of the smoke node — either let the workflow timeout
   watchdog re-dispatch it (reduce the node's timeout for this one test run),
   or manually force a re-dispatch via the same mechanism used to test the
   fence elsewhere (bump the execution row's
   `nodeResults.<nodeId>.dispatchGeneration` and re-invoke the worker with the
   OLD generation to simulate a stale, still-running worker).
2. **Confirm no second smoke row appears** in `citadel-smoke-idempotency-{env}`
   — the stale worker must be refused at the reserve fence
   (`StaleWorkerFencedError`) BEFORE it ever calls `smoke_write_marker`, so no
   second `PutItem` happens.
3. **Confirm the ledger still shows exactly one `completed` row** for the
   original (current-generation) call, and that a legitimate retry under the
   SAME key (not a re-dispatch — an in-attempt retry) returns the **recorded
   result** rather than executing again: the tool's response should echo the
   ORIGINAL `markerId`, not a new one, proving the replay path
   (`_recorded_result`) served the cached success rather than re-running the
   tool.
4. If either check fails (a second smoke row appears, or a retry's `markerId`
   changes), the fence did not hold — file a finding against
   `arbiter/workerWrapper/tool_idempotency_hook.py` /
   `arbiter/governance/tool_execution_ledger.py`, not against the smoke
   fixture itself (the fixture's only job is to make the failure visible).
