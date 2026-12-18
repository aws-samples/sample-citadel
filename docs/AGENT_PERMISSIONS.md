# Agent Scoped Credentials

Fabricated worker agents run user-uploaded Python code inside a shared Lambda. Without scoping, every agent gets the Lambda's full IAM permissions (`bedrock:InvokeModel *`, S3 read, DynamoDB read, EventBridge put). The agent credential vending system restricts each agent to only the AWS permissions it declares, and runs agent code in a separate function, the agent runner, so the worker's own credentials never enter the process that runs it.

## Architecture

```
┌─────────────┐     ┌──────────────────┐     ┌─────────────────────┐
│  SQS Queue  │────▶│  Worker Wrapper  │────▶│ Credential Vender   │
│  (task msg) │     │  (Python Lambda) │     │ (TypeScript Lambda) │
└─────────────┘     └───────┬──────────┘     └──────────┬──────────┘
                            │                           │
                   reads config from              ┌─────┴──────┐
                   DynamoDB, checks               │PolicyManager│
                   requiredPermissions            └─────┬──────┘
                            │                           │
                   invokes the runner with        creates/assumes
                   scoped creds in the event      citadel-agent-{id}
                   (the worker runs no agent      IAM role via STS
                   code and never sends its
                   own credentials)
                            │
                   ┌────────▼───────────┐
                   │  Agent Runner      │   execution role: logs and
                   │  (Python Lambda,   │   traces only, no data access
                   │  citadel-agent-    │
                   │  runner-<env>)     │
                   │  ┌──────────────┐  │
                   │  │ subprocess   │  │
                   │  │ agent_runner │  │
                   │  │ .py: boto3   │  │
                   │  │ uses scoped  │  │
                   │  │ creds        │  │
                   │  └──────────────┘  │
                   └────────────────────┘
```

## Why Subprocess Isolation

An earlier approach set scoped credentials as environment variables on the parent Lambda process (`os.environ['AWS_ACCESS_KEY_ID'] = ...`). This has several security risks:

1. **Credential exfiltration** — User-uploaded agent code runs in the same process and can read `os.environ` to extract the scoped credentials, then send them to an external endpoint. The credentials are valid for up to 1 hour (STS default), so leaked credentials remain usable long after the Lambda finishes.

2. **Cross-agent leakage** — If the Lambda processes multiple agents sequentially (SQS batch size > 1, or a crash before cleanup), a later agent could read credentials left over from a previous agent's execution in `os.environ`.

3. **Process introspection** — Environment variables are visible in `/proc/self/environ` and via Lambda runtime introspection, making them accessible to any code running in the same process.

4. **Cleanup fragility** — The `finally` block that removes env vars can be bypassed if the process crashes or the agent code calls `os._exit()`.

A separate process (the subprocess) eliminates all of these risks:

- Scoped credentials are passed only to the **child process's environment** (`subprocess.Popen(env=child_env)`). The parent's `os.environ` is never modified.
- When the subprocess exits, its environment is destroyed by the OS. No cleanup code needed.
- Even if the agent code reads `os.environ` in the subprocess, it only sees the scoped credentials, never the ambient permissions of the function that started it.

## Why the subprocess runs in its own function

A same-user child can read its parent's credentials unless something stops it: `/proc/<ppid>/environ`, `/proc/<ppid>/mem`, or ptrace (finding CIT-409). While the worker spawned the child, the parent held the worker's execution role, which reaches the governance, model and agent tables, the code bucket, the agents event bus and the credential vender.

The first control was `prctl(PR_SET_DUMPABLE, 0)` in the worker (commit ff1f1249, 2026-11-28). The Lambda sandbox refuses that call with errno 1 and the guard failed closed, so the worker raised `ParentHardeningError` at every cold start (seen in dev on 2026-12-13, the first invocation after the change) and no agent could run (CIT-812). No test caught it: the unit tests mocked `prctl`, and the one probe against a real kernel ran on a build host.

Now the worker runs no agent code and never calls `prctl`. It invokes the **agent runner function** (`citadel-agent-runner-tenant-<env>`, `arbiter/workerWrapper/agent_runner_host.py`), and the child is a subprocess of that function:

- The runner's execution role holds no data permissions: CloudWatch Logs and X-Ray only, no environment variable that names a resource, no trigger, no VPC. `backend/test/arbiter-stack-agent-runner.test.ts` fails on any DynamoDB, S3, IAM, STS, Lambda, EventBridge, KMS, SQS, SNS, SSM, Secrets Manager, Bedrock or CloudWatch permission on that role. Agent code that reads the runner's environment or memory finds that role and the scoped credentials it was already given.
- Only the worker's role may invoke the runner (one managed policy on the worker role, exact function ARN, no resource policy for anyone else).
- **Tenant isolation (CIT-866, decision D37).** The runner is created with Lambda tenant isolation (`TenancyConfig` with `TenantIsolationMode: PER_TENANT`; `backend/lib/arbiter-stack.ts`). Lambda gives each tenant id its own execution environments, which are never reused across tenant ids, and refuses an invoke that names none (documented; no test here shows how Lambda does it). **The tenant id is the organisation of the run.** The worker encodes the organisation (`arbiter/workerWrapper/runner_tenant.py`) and sends it as the `TenantId` of the Invoke call, which the SDK writes in the `X-Amz-Tenant-Id` header. The encoding is one-to-one, so two organisations never share an id, and it writes lower-case letters only, so they do not share one if the service folds case (not documented either way). Capitals become `+` and the lower-case letter, and every character that is not a lower-case letter, a digit, `.`, `_` or `-` becomes `=` and two hexadecimal digits per UTF-8 byte (a space is `=20`): `Default` is `+default`. A name whose id would pass the service's 256 characters is refused, not cut. The organisation is read from the server-side record of the run: the `orgId` of the execution row for a workflow node, the `orgId` the Supervisor stamped on a task dispatch. It never comes from the agent record, the agent's name, code or configuration, or the run's input. A run with no organisation is refused with `CredentialRefusal` (`NO_ORG`) before any invoke; `RELEASE_DEFAULT_ORG_ID` is not used for it. The only call of the runner function is `_invoke_agent_runner` in `arbiter/workerWrapper/index.py`, and `test_runner_tenant.py` fails if a caller passes no organisation or another call appears. The runner logs the tenant that Lambda delivered with each event (`agent_run_tenant`, field `tenantId`), so a deploy can be checked from its log ([RUNBOOKS.md](RUNBOOKS.md#citadel-agent-runner-failures)).
  - **What it closes.** The cross-organisation form of the finding: a child that runs for one organisation reaching the memory, the Runtime API or the files of a run of another organisation in the same execution environment. The CIT-866 probe of 2026-12-18 showed what a child can reach inside one environment: its parent's heap through `/proc/<ppid>/mem` (E1) and an answer from the Runtime API on loopback (E2). With one environment per organisation those belong to one organisation.
  - **What stays open.** Agents of one organisation still share an execution environment, and so each can reach the others' runs of that organisation (the probe could not show whether the Runtime API gives a child the next event: its E3 was ambiguous). It is accepted for now and recorded as RR-28 in [RISK_REGISTER.md](RISK_REGISTER.md), with the variants that would close it.
  - **The limit.** Lambda allows 2,500 tenant environments, active or idle, per 1,000 concurrent executions of a function (documented). Taken as linear in the reserved concurrency, which is derived and not documented, the runner's reserved concurrency of 20 gives 50 environments, against 12 organisations on dev when it was set. Above the limit an invoke fails with `TooManyRequestsException` (documented). The worker does not retry it, so the run fails with `AgentRunnerUnavailable` and counts in `AgentRunnerFailed`, which `citadel-agent-runner-failures-<env>` reads; whether the refusal also counts in the runner's `Throttles` metric is not documented.
  - **What it costs.** The first run of an organisation after its environment went idle starts a new environment, and Lambda charges for each tenant environment it creates (documented). Whether the one-run bootstrap (CIT-852) behaves under tenant isolation as it did without it is not shown by any test; the after-deploy check in the runbook reads it.
- The event carries the request, the scoped credentials (or none, for `credentialMode: "none"`), the worker's environment **without any ambient AWS credential key**, the governance and configuration overrides, the agent module source, the governance snapshot and a flag that asks for the findings outbox. The worker's own credentials are never sent (`test_worker_agent_runner_dispatch.py` checks the serialised event for every ambient key, and runs the runner in a separate process to check that nothing of the worker's is in that process's environment, command line or, where the kernel permits, memory).
- The runner builds the child's environment with `credential_guard.build_agent_credential_env` from its own environment with its role credentials removed, so the child holds the scoped credentials only. A request that sets an ambient credential key in the overrides is refused.
- The runner keeps the per-invocation private directory, the stray-process sweep and the process-group kill that the worker used to keep (CIT-453). Since CIT-852 they are a second layer: the first is that no process serves two runs (next item). The sweep spares every process in a baseline taken when the worker module is imported, and a one-run process imports it after its event has arrived, so a process that an earlier run left behind would be spared. Since CIT-867 the runner also ends each run by killing every descendant of its own process (`index.kill_descendants`): it lists `/proc` (newest pid first), sends SIGSTOP and then SIGKILL to each descendant, and repeats until 3 passes in a row find none (2 ms apart), with at most 20 passes that find one. It does not read the baseline. When the 20th pass that found a descendant is followed by a listing that still shows one, the runner logs `descendant_kill_incomplete` (level ERROR) and does nothing more. This does not guarantee that no process outlives the run: a process that forks and calls `setsid()` faster than a listing of `/proc` can be missed, and then nothing is logged. `arbiter/workerWrapper/__tests__/test_descendant_kill.py` shows the kill on a fake process tree, including a tree that forks a successor each time a process is killed and one whose successor appears after an empty listing; it does not show that Lambda keeps a leftover across a runtime restart, and a fake tree does not show how fast a real hopper is.
- **One run per process (CIT-852).** A managed Python runtime keeps one process alive across invocations and parses every event in it. The three scoped credential strings of each run were copied into that process's heap (`_parse_event`, `_build_child_env`) and nothing zeroed them or ended the process, while the next tenant's agent child is a same-user child that can read `/proc/<ppid>/mem`. The runner now does not run under the runtime's own loop. `AWS_LAMBDA_EXEC_WRAPPER` points at `arbiter/workerWrapper/agent_runner_wrapper.sh`, which starts `agent_runner_bootstrap.py` with the runtime's interpreter in place of the runtime's loop. The bootstrap asks the Lambda Runtime API for one event, calls `agent_runner_host.handle_event`, posts the answer or the error and exits without asking for another event. The process that held one run's event is gone before the next run starts, so its heap cannot be read by another tenant's child. The configured handler `agent_runner_host.lambda_handler` refuses every event (`AgentRunnerNotIsolated`) and reads nothing from it: a deploy that does not start the bootstrap makes every run fail with that error and does not silently bring the shared process back (the event is still parsed once by the runtime in that case, so the failure is what to look for). `arbiter/workerWrapper/__tests__/test_agent_runner_bootstrap.py` runs the bootstrap against a local stand-in for the Runtime API (it never asks for a second event; a second process, scanned in its own memory, holds nothing of the first run's credentials, with a control that finds the second run's own) and `backend/test/arbiter-stack-agent-runner.test.ts` pins the wrapper variable and the executable bit.
- **The reused execution environment and the exit (observed once, not shown by any test).** The runner's process exits after it has posted each answer. On dev, one fixture run (2026-12-18, the after-deploy check of CIT-852) showed: every answer reached the worker and every execution succeeded; the runner's log had a `Runtime.ExitError` line for every run and the runner's `Errors` metric counted 1 per run (Sum 5 for the 5 runs of the fixture run, one alarm datapoint of 5.0); the next request was served by the same execution environment (one init for five runs) with about 5 s before the agent child started. Those are readings of one deploy. No test here shows how Lambda treats a runtime that exits after an answer, and a Lambda change could alter it, so nothing else relies on it. Two things follow in either case. The execution environment may be reused across runs, so what an agent leaves behind outside its own process group is the job of the sweep and the process-group kill above, not of the exit. And the function's `Errors` metric and `Runtime.ExitError` lines count runs, so no alarm reads them: the worker, which invokes the runner, emits `AgentRunnerFailed` (Count, `Citadel/Workflows`, no dimension) for every run the runner itself failed (the invoke raised, a function error, an answer that is not the version-1 envelope; an agent that fails inside a runner that answered is not counted), and the alarm `citadel-agent-runner-failures-<env>` reads that ([RUNBOOKS.md](RUNBOOKS.md#citadel-agent-runner-failures), CIT-872). To see after a deploy that each run had a runner process of its own, read the runner's log group: the `agent_child_finished` line of every run carries `processId`, a random 32-character hex value that the runner process draws once when it starts (`secrets.token_hex(16)`, from the operating system's random source, never from the event or a credential), and two runs that did not share a process carry two values. Do not use `hostPid` for this (CIT-876): on dev after the deploy of CIT-872 (fixture run of 2026-12-18, 06:56Z) it was 2 on 5 of 5 runs, which fits a restarted runtime process getting the same pid again (an inference; the log does not show it), so it cannot show that a process is new. The line still carries it, next to `processId`. The tests of the metric and the process id are in `arbiter/workerWrapper/__tests__/test_worker_agent_runner_dispatch.py`, `test_agent_runner_bootstrap.py` and `backend/test/arbiter-stack-agent-runner.test.ts`.
- The answer is the same envelope as before (exit status, output, queued governance findings). The worker writes the findings to its own outbox file and drains them with its own role.

What the change does not do: the runner's function has the default Lambda network (open egress, RR-17), a run costs two function invocations and, since CIT-852, a start of a new runner process for every run (the worker module is imported again; the fixture run above saw about 5 s before the agent child started, and no new function init for the later runs, which is one reading and not a limit), the invoke payload and the response are limited to about 5.5 MB (a larger request or answer fails the run with `AgentRunnerPayloadTooLarge` or an error from the runner), and the runner's reserved concurrency (20) is a cap that sets the tenant environment limit (see tenant isolation above).

## Network access of agent code

The subprocess isolates credentials and the process, not the network. The agent child runs in the execution environment of the agent runner function, so it has that function's network. The runner function (`citadel-agent-runner-tenant-<env>`) is not attached to a VPC (`backend/test/arbiter-stack-agent-runner.test.ts` pins this; `backend/test/arbiter-stack-worker-network.test.ts` pins the same for the worker), which means the default Lambda network with outbound internet access, and no code in the runner restricts it. The code validator refuses `socket`, `urllib.request`, `urllib3`, `httpx`, `smtplib` and `imaplib`, but it allows `requests` and `boto3`, so agent code can reach any host: with `requests`, or with a `boto3` client given another `endpoint_url`. The scoped credentials limit what the child can do in AWS; they do not limit where it can send data.

This is recorded as RR-17 in [RISK_REGISTER.md](RISK_REGISTER.md). To read the live network path of a deployed runner (read-only: `lambda get-function-configuration` and `ec2 describe-*` calls), run `node scripts/report-worker-egress.mjs --function citadel-agent-runner-tenant-<env>` with credentials that may make those calls. It reports `open`, `closed` or `unknown` from the function's subnets, route tables and security groups (egress to a restricted public range, a prefix list or another group, or a route that is not the default route, gives `unknown`, to be checked by hand); it counts TCP egress on any port (agent code can use any port), reads `$LATEST` only, and does not look at UDP or ICMP egress, network ACLs, a network firewall, a DNS firewall, an egress proxy or the VPC settings of a published version or alias. A `::/0` route through an internet gateway counts only when the function has `Ipv6AllowedForDualStack` set; a `0.0.0.0/0` route through one never does, because a Lambda interface has no public IPv4 address.

## How It Works

### 1. Agent config declares permissions

When an agent is created (via the Fabricator or manually), its config in DynamoDB can include a `requiredPermissions` field:

```json
{
  "agentId": "my-agent",
  "config": {
    "filename": "my_agent.py",
    "name": "My Agent",
    "description": "Does things",
    "requiredPermissions": {
      "models": ["anthropic.claude-sonnet-4-20250514"],
      "dataStores": ["ds-abc-123"],
      "integrations": ["int-xyz-456"]
    }
  }
}
```

| Field | Type | Effect |
|-------|------|--------|
| `models` | `string[]` | Grants `bedrock:InvokeModel` scoped to the ARNs of those models, built from the model catalog. Each id must be an `enabled` catalog model (see below) |
| `dataStores` | `string[]` | Grants `sts:AssumeRole` on the datastore's scoped role (`citadel-ds-{id}`) |
| `integrations` | `string[]` | Grants nothing by itself: no agent role may assume a `citadel-int-{id}` role, whether or not the integration has one (see IAM Role Naming). Each id is checked against the request's organisation. An id that names a capability broker integration (CIT-826) adds one `lambda:InvokeFunctionUrl` statement on that broker's function (see Capability brokers). A vend whose permissions produce no grant (for example integrations that are not brokers, and nothing else) is refused (see below) |

### 2. Worker wrapper invokes the credential vender

When the Python worker wrapper processes a task from SQS, it:

1. Loads the agent config from DynamoDB
2. Checks for `config.requiredPermissions`
3. If present, invokes the `agent-credential-vender` Lambda synchronously with the agent ID and permissions
4. The credential vender returns temporary STS credentials (or null if no permissions are needed)

### 3. Credential vender creates a scoped IAM role

The TypeScript credential vender Lambda (`backend/src/lambda/agent-credential-vender.ts`):

1. Resolves every declared model against the model catalog. Each id must match a strict pattern (no `*`, `?`, `/` or ARN), and its catalog row must exist, name the same base model, and be `enabled`. Bedrock resource ARNs are built from the catalog row only; a `modelResources` list in the request is discarded. An invalid id, a missing or non-`enabled` row (`MODEL_NOT_ENABLED`), an unset `MODEL_CATALOG_TABLE`, or a catalog read error refuses the vend with `{credentials: null, error}`; only the read error carries `retryable: true`. See [MODEL_SELECTION.md](MODEL_SELECTION.md#per-agent-and-per-slot-scope)
2. Calls `computeAgentPolicies()` to convert the declared permissions into IAM `PolicyStatement` arrays. It refuses any model entry that contains a wildcard
3. Calls `PolicyManager.ensureRole(agentId, policies, accountId, 'agent')` to create or update an IAM role named `citadel-agent-{agentId}` with an inline policy containing exactly those statements. A new role is created with the agent permissions boundary (see [Permissions boundary](#permissions-boundary))
4. Calls `PolicyManager.assumeScopedRole(agentId, accountId, 'agent')` to get temporary STS credentials for that role
5. Returns the credentials to the worker wrapper

### 4. Agent code runs in the agent runner function

The worker wrapper sends the run to the agent runner function and waits for the answer (`index.run_agent_in_subprocess`, which keeps its name and its return value):

```python
payload = _build_agent_runner_payload(request, scoped_credentials, extra_env, credential_mode)
result = _invoke_agent_runner(payload)   # synchronous Lambda invoke, never retried
```

The runner (`agent_runner_bootstrap.py` calls `agent_runner_host.handle_event`, once per process) writes the agent module and the governance snapshot into a private directory, builds the child environment (scoped credentials only) and starts the child:

```python
subprocess.Popen(
    [sys.executable, AGENT_RUNNER_PATH],
    stdin=PIPE, stdout=PIPE, stderr=PIPE, text=True,
    env=child_env,              # scoped credentials ONLY in child env
    cwd=private_dir,
    start_new_session=True,     # the process group is killed afterwards
)
# timeout=840: 14 minutes; the function limit is 15
```

The child environment starts from the runner's own environment with its role credentials removed, adds the worker's configuration where the runner sets no value of its own, then has every ambient AWS credential key scrubbed and exactly the scoped credentials (or none) injected. The worker's `os.environ` is never modified and never sent with its credentials.

The `agent_runner.py` script:
1. Reads the module path and request from stdin
2. Loads and executes the agent module
3. Writes the response as JSON to stdout
4. Exits — the OS destroys the child's environment

The worker invoke is not retried (a retry would run the agent twice). The runner has a reserved concurrency of 20 (sized by the tenant environment limit, see tenant isolation above) and the worker queue's event source runs at most 8 workers at once, so a ninth run waits in the queue. `AgentRunnerUnavailable` is not retried: the worker cannot tell a throttle (the runner never started) from a lost answer (the runner may have run). A workflow author may list it in a node's `retryableErrors`, which retries at most 5 times with backoff up to 900 s; a retry after a lost answer runs the agent a second time, so mail or writes may repeat. The alarms `citadel-agent-runner-failures` and `citadel-agent-runner-throttles` report failed runs and throttles ([RUNBOOKS.md](RUNBOOKS.md#citadel-agent-runner-failures)). A timeout in the runner kills the child's process group and comes back as `subprocess.TimeoutExpired`; a failed invoke, a function error or a malformed response fails the run with `AgentRunnerUnavailable`, `AgentRunnerError` or `AgentRunnerBadResponse`, and a worker without `AGENT_RUNNER_FUNCTION` refuses the run (`AgentRunnerNotConfigured`) instead of running agent code itself.

### 5. Backward compatibility

There is no ambient-credential fallback. The former behavior — an agent without `requiredPermissions` running in a subprocess under the Lambda's ambient IAM role — was deleted (owner decision 5750aeec, fail closed, no grandfathering). The child subprocess env is always built by scrubbing every ambient AWS credential env var from the parent's environment first, then injecting exactly one of two explicit sources: scoped STS credentials for `credentialMode: "scoped"` (requires `requiredPermissions`), or nothing at all for the `credentialMode: "none"` no-cloud sentinel used by genuinely credential-less, pure-compute agents. An agent that declares neither is refused at the dispatch gate before a subprocess is ever spawned. Since CIT-834 a workflow-node child also holds a session that can call the tool-execution ledger broker's function URL and nothing else: an agent with `credentialMode: "none"` is vended that session (the worker then runs it as `scoped`), the ledger broker authorises it by the signed role and the running node, and the child has no credential for the ledger table (`TOOL_IDEMPOTENCY.md`, the ledger broker section). If that vend fails, the agent runs credential-less and a tool call fails closed.

## IAM Role Naming

The PolicyManager uses scoped prefixes to keep roles organized:

| Scope | Role name pattern | Created by |
|-------|-------------------|------------|
| Datastore | `citadel-ds-{dataStoreId}` | Datastore resolver on connect/provision |
| Integration | `citadel-int-{integrationId}` | Integration resolver, when an `AWS_LAMBDA` integration names a capability broker (`citadel-cap-<name>-<environment>` in this account and region); deleted with the integration. The role may call that one function URL (`lambda:InvokeFunctionUrl`) and nothing else. No agent role may assume it and no function assumes it today; an agent reaches a broker with its own session instead (CIT-826, see Capability brokers) |
| Agent | `citadel-agent-{agentId}` | Credential vender on agent execution |

Each role gets a trust policy allowing the creating Lambda's execution role to assume it, and an inline policy with only the declared permissions.

## Permissions boundary

Every `citadel-agent-*` role is created with the managed policy `citadel-boundary-agent-<environment>` as its permissions boundary. The boundary is a cap, not a grant: whatever inline policy an agent role carries (including an app's `PERMISSION#` rows, which the publish handler also writes onto an agent role), the role can do no more than:

- `bedrock:InvokeModel` and `bedrock:InvokeModelWithResponseStream` on foundation models and this account's inference profiles;
- `sts:AssumeRole` on this account's `citadel-ds-*` roles, which is how `dataStores` reach their data. No `citadel-int-*` role is allowed (CIT-678): the integration roles that exist (CIT-782) are not assumed by an agent role;
- `lambda:InvokeFunctionUrl` on this account's and region's `citadel-cap-*` functions (CIT-826), which is how an agent reaches a capability broker with its own session. `lambda:InvokeFunction` is not allowed, so a call has to come through the function URL and the broker's own identity check.
- `lambda:InvokeFunctionUrl`, and `lambda:InvokeFunction` only with the condition `lambda:InvokedViaFunctionUrl` true (AWS requires both for an `AWS_IAM` function URL created after October 2025, see [urls-auth](https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html); the condition keeps a direct Invoke API call refused), on this account's and region's `citadel-tool-ledger-*` functions (CIT-834), which is how the idempotency hook in the agent child reaches the tool-execution ledger broker with its own session (see `TOOL_IDEMPOTENCY.md`). The boundary names no ledger or executions table. It also allows `dynamodb:PutItem` on `citadel-smoke-idempotency-*` (the non-production smoke fixture; the vender grants it to the seeded smoke agent alone, and the table does not exist in production).

It explicitly denies `iam:*`, `organizations:*` and `account:*`, and every `sts` action on any other resource, so an agent role cannot assume another agent role or a role in another account. `requiredPermissions` only declares models, data stores and integrations, all of which fit inside the cap; the cap matters for anything else that reaches an agent role's inline policy.

The functions that create agent roles (the credential vender and the app publish handler) hold `iam:CreateRole` and `iam:PutRolePolicy` only on the condition that the role carries this boundary, and they cannot change or remove a role's boundary. See [POLICY_MANAGER.md](POLICY_MANAGER.md#permissions-boundaries) for the boundary documents, the rollout order and the attach script for roles that existed before the boundary.

## Session policy

A role carries one inline policy per agent, and each vend rewrites it, so two runs of the same agent at the same time share whatever the last vend wrote. To keep each run to its own request, the credential vender passes the policy document it computed for that vend as the `Policy` of the `sts:AssumeRole` call (an inline session policy). The session can then do only what both the role and that document allow, so a run narrowed by step constraints, tool restrictions or a model override cannot use the datastores, integrations or models of a broader run, whatever the role holds when the narrower run uses it.

- STS limits an inline session policy to 2,048 characters. When the computed document is longer, the vender returns `credentials: null` with an error that gives the length and the limit. It does this before it rewrites the role policy, and it never assumes the role without a session policy. In practice about 20 role ARNs with UUID-style ids fit, so an agent with more is refused. The two ledger broker statements (CIT-834) are in every vend and take about 340 characters of the limit (about four UUID-style role ARNs fewer than the figure above).
- The session policy is passed on the final `AssumeRole` only. Datastore and integration roles and the cross-account first hop of an import are assumed as before.
- Not covered: the role policy is still last-writer-wins, so a narrower vend can remove a grant that a broader run in progress still needs, and that run then fails with `AccessDenied`. The worker also sends `appId`, which the vender does not read; the role is `citadel-agent-{agentId}`.

## CDK Infrastructure

The arbiter stack (`backend/lib/arbiter-stack.ts`) provisions:

- `AgentCredentialVender` — Node.js Lambda with `iam:CreateRole` and `iam:PutRolePolicy` on `citadel-agent-*` only while the role carries the agent boundary, `iam:DeleteRole/GetRole/DeleteRolePolicy/TagRole` on `citadel-agent-*`, an explicit deny of changing a role's boundary, `sts:AssumeRole` on `citadel-agent-*`, `lambda:GetFunctionUrlConfig` on `citadel-cap-*-<env>` (CIT-826) and `sts:GetCallerIdentity` on `*`. The function's `PERMISSIONS_BOUNDARY_ARN_AGENT` environment variable names the boundary
- `WorkerAgentWrapper` — Python Lambda with `lambda:InvokeFunction` on the credential vender (granted via `credentialVenderLambda.grantInvoke`)
- Environment variable `CREDENTIAL_VENDER_FUNCTION` passed to the worker wrapper

## Policy Computation

`backend/src/utils/policy-helpers.ts` provides `computeAgentPolicies()`:

```typescript
computeAgentPolicies(agentId, {
  models: ['anthropic.claude-sonnet-4-20250514'],
  dataStores: ['ds-abc'],
  integrations: ['int-xyz'],
}, accountId, region)
```

Returns:

```json
[
  {
    "actions": ["bedrock:InvokeModel"],
    "resources": ["arn:aws:bedrock:us-west-2::foundation-model/anthropic.claude-sonnet-4-20250514"]
  },
  {
    "actions": ["sts:AssumeRole"],
    "resources": ["arn:aws:iam::123456789012:role/citadel-ds-ds-abc"]
  }
]
```

`integrations: ['int-xyz']` adds no statement. When the declared permissions produce no statement at all (for example `integrations` alone), the credential vender refuses the vend with an error that says no integration credential role exists, and returns no credentials. A governed tool run whose tool has integration bindings and no data store binding is refused the same way, before the vender is called, with `CREDENTIAL_VEND_FAILED`; set `credentialMode: 'none'` on a tool that needs no AWS credentials. No UI or API sets `credentialMode` today, so an operator edits the tool record.

## Example: Restricting an Agent to a Single Model

Agent config:

```json
{
  "requiredPermissions": {
    "models": ["anthropic.claude-sonnet-4-20250514"]
  }
}
```

Result: the agent can only call `bedrock:InvokeModel` on Claude Sonnet 4. Attempts to invoke other models will get `AccessDeniedException`.

## Example: Agent with Datastore Access

Agent config:

```json
{
  "requiredPermissions": {
    "models": ["anthropic.claude-sonnet-4-20250514"],
    "dataStores": ["ds-my-s3-bucket"]
  }
}
```

Result: the agent can invoke Claude Sonnet 4 and assume the `citadel-ds-ds-my-s3-bucket` role (which has S3 read/write on that specific bucket). The agent code would call `sts:AssumeRole` to get the datastore credentials, or use the scoped session directly.

## Workflow Execution Permissions

Workflow execution (see [BLUEPRINTS_WORKFLOWS.md](./BLUEPRINTS_WORKFLOWS.md#how-access-and-permissions-work)) adds a second least-privilege surface alongside credential vending: the Step Runner engine, the worker's workflow-dispatch path, a timeout watchdog, a progress fan-out, the workflow/execution resolvers, and two seed Lambdas. Grants name specific tables, queues, buses, and ARN patterns — never a blanket `*` on data-plane actions. For the operator-facing summary, see the [IAM posture notes in WORKFLOW_USER_GUIDE.md](./WORKFLOW_USER_GUIDE.md#iam-posture).

### Per-function grants

The workflow-execution grants per function:

| Function | Actions | Resources | Notes |
|----------|---------|-----------|-------|
| `StepRunnerFunction` | DynamoDB read/write | Executions table | Owns durable execution state |
| | DynamoDB read | Workflows, agent config, and tools config tables | Definition and agent lookups at dispatch |
| | `events:PutEvents` | `citadel-agents-{env}` bus | Emits `workflow.*` progress events |
| | `sqs:SendMessage` | `citadel-worker-agent-queue-{env}` | Send-only node dispatch — never Receive/Delete; the worker owns consumption |
| | `cloudwatch:PutMetricData` | `*`, narrowed to the `Citadel/Workflows` namespace | `NodeDurationMs` / `NodeFailure` metrics |
| `WorkerAgentWrapper` | `bedrock:InvokeModel`, `bedrock:InvokeModelWithResponseStream` | `arn:aws:bedrock:*::foundation-model/anthropic.claude-*`, `arn:aws:bedrock:*::foundation-model/amazon.*`, `arn:aws:bedrock:*:{account}:inference-profile/*` | Scoped model ARNs — never a blanket `*` |
| | `events:PutEvents` | `citadel-agents-{env}` bus | Emits `workflow.node.completed` / `workflow.node.failed` |
| | DynamoDB read | Agent config and execution specifications tables | Config load plus a read-only dispatch-time spec check |
| | S3 read | Agent code bucket, record-scoped keys `agents/*/*` only | Downloads the agent code for subprocess execution from the key its record names, `agents/{recordId}/{basename}`, and checks the record's digest; a record without a code key and digest is refused and nothing is read (see [AGENT_RECORDS.md](AGENT_RECORDS.md#agent-code-binding)) |
| | `lambda:InvokeFunction` | Credential vender | Scoped-credential vending (see [How It Works](#how-it-works)) |
| | `iam:CreateRole`, `PutRolePolicy` (only with the agent permissions boundary), `iam:DeleteRole` / `GetRole` / `DeleteRolePolicy` / `TagRole`, `sts:AssumeRole` | `arn:aws:iam::{account}:role/citadel-agent-*` | PolicyManager role lifecycle (the wrapper itself never mints a role; it asks the credential vender); `sts:GetCallerIdentity` on `*` |
| | `bedrock-agentcore:GetRegistryRecord`, `bedrock-agentcore:ListRegistryRecords` | Registry ARN (when the registry is enabled) | Read-only registry lookups |
| | `cloudwatch:PutMetricData` | `*`, narrowed to `Citadel/Workflows` | |
| `WorkflowTimeoutWatchdogFunction` | `dynamodb:Scan`, `dynamodb:UpdateItem` | Executions table | Explicit two-action statement — deliberately not `grantReadWriteData` |
| | `events:PutEvents` | `citadel-agents-{env}` bus | Emits `workflow.failed` on timeout |
| | `cloudwatch:PutMetricData` | `*`, narrowed to `Citadel/Workflows` | `WorkflowTimedOut` metric |
| `WorkflowProgressFanoutFunction` | `appsync:GraphQL` | `{apiArn}/types/Mutation/fields/publishWorkflowProgress` | Single-field grant on the progress mutation |
| | `cloudwatch:PutMetricData` | `*`, narrowed to `Citadel/Workflows` | `FanoutPublishFailure` metric |
| `WorkflowResolverFunction` | DynamoDB read/write | Workflows and apps tables | `importBlueprint` appends to `app.workflowIds` |
| | DynamoDB read | Agent config table | Publish-time `verifyAgentsExist` batch lookup |
| | `events:PutEvents`, `cognito-idp:AdminGetUser` | Bus; user pool | Org-scoped access checks |
| `ExecutionResolverFunction` | DynamoDB read/write | Executions table | |
| | DynamoDB read | Workflows table | Enforces the `PUBLISHED` gate on `startExecution` |
| | `events:PutEvents`, `cognito-idp:AdminGetUser` | Bus; user pool | Org-scoped access checks |
| `SeedBlueprintsFunction` | DynamoDB write | Workflows table | Write-only; idempotent via `attribute_not_exists(workflowId)` |
| `SeedAgentConfigFunction` | DynamoDB write | Agent config table | Seeds the `demo-echo-agent` config |
| | DynamoDB write | Authority units and constitutional layers tables | Governance seed data |
| | `bedrock-agentcore:CreateRegistryRecord`, `bedrock-agentcore:ListRegistryRecords` | Registry ARN (when the registry is enabled) | Create/List only — no update, status change, or delete |
| | `s3:PutObject*` | Agent code bucket, `agents/*` prefix | Path-scoped `grantPut`; uploads `agents/demo_echo_agent.py` |

### Invocation topology

- `StepRunnerFunction` — triggered by four EventBridge rules on the agents bus: `execution.start.requested`, `workflow.node.completed`, `workflow.node.failed`, and `execution.cancel.requested`
- `WorkerAgentWrapper` — consumes `citadel-worker-agent-queue-{env}` (batch size 1, dead-letter queue after 3 receives); workflow node dispatches arrive as discriminated messages sent by the Step Runner
- `WorkflowTimeoutWatchdogFunction` — EventBridge schedule, every 5 minutes; fails executions `running` longer than `WORKFLOW_TIMEOUT_SECONDS` (default 3600) via a conditional update
- `WorkflowProgressFanoutFunction` — triggered by a rule matching the seven `workflow.*` progress event types; calls the `publishWorkflowProgress` mutation

The Step Runner and its rules, the worker, the watchdog, the fan-out rule, and `SeedAgentConfigFunction` are provisioned by the arbiter stack (`backend/lib/arbiter-stack.ts`); the fan-out Lambda, the workflow/execution resolvers, and `SeedBlueprintsFunction` by the backend stack (`backend/lib/backend-stack.ts`).

### Governance of workflow-dispatched agents

Workflow node dispatch reuses the agent runner isolation described above. The worker's `_process_workflow_node` builds the child environment via `worker_governance.build_subprocess_env`, which installs three governance variables:

| Variable | Value | Effect |
|----------|-------|--------|
| `CITADEL_AGENT_ID` | The node's `agentId` | Triggers installation of the layer-2 `GovernedToolHandler` in `agent_runner` — without it, layer-2 tool governance is bypassed |
| `CITADEL_WORKFLOW_ID` | The execution ID (not the reusable workflow template ID) | Correlates every worker-tool-handler finding to a single run, mirroring the supervisor path's orchestration ID |
| `MODEL_OVERRIDE` | The node's `modelOverride`, only when 256 characters or fewer | Consumed by `agent_runner` — the same mechanism as the supervisor path |

`systemPromptAddition` is appended to the agent's system prompt before dispatch, capped at `WORKER_MAX_PROMPT_ADDITION_CHARS` (the arbiter stack does not set the variable, so deployed environments use the default of 4000); oversized values are skipped with a warning, never truncated. The supervisor path's `DENIED_TOOLS` denial list is not populated on the workflow path. Scoped credentials from the credential vender are passed only into the child subprocess environment — the parent Lambda's environment is never modified.

## Capability brokers

A capability broker is a platform Lambda behind a function URL with auth type `AWS_IAM`. An agent reaches it by signing the request with its own session (CIT-826): the credential vender adds `lambda:InvokeFunctionUrl` on the broker of each `AWS_LAMBDA` broker integration that the agent declares in `requiredPermissions.integrations`, and the broker authorises that session by the agent's own record. (The integration's `citadel-int-{integrationId}` role, which an agent role may not assume, is what an integration caller signs with.) This section describes the framework every broker is built on (CIT-783) and the brokers built on it: `cap-http` (CIT-785), `cap-mail` ([CAP_MAIL.md](CAP_MAIL.md), CIT-786), `cap-mcp` (CIT-788), which reaches a customer-run MCP server, and the document broker `cap-docparse` ([DOCUMENT_BROKER.md](DOCUMENT_BROKER.md), CIT-787). The role minter is CIT-782; the agent-side helper (CIT-784) is described below.

`createCapabilityBroker` (`backend/src/capabilities/broker.ts`) wraps a capability's `handle` function in five steps. Each one refuses on failure, and the caller gets only a status code and a short code.

1. **Identity** (`identity.ts`). The caller is the SigV4 identity the function URL verified, read from `requestContext.authorizer.iam.userArn`. Two kinds resolve, both of the broker's own account and partition: an assumed role named `citadel-int-<lowercase uuid>` (an integration caller) and, since CIT-826, an assumed role named `citadel-agent-<agent id>` (an agent caller). An unsigned call, a user, another role family, another account and a near-miss name are refused with the same opaque 403. The payload, headers, query string and session name are never read as identity.
2. **Integration** (`integration-store.ts`). The integration id is looked up on `IntegrationIdIndex`. The row must be an `AWS_LAMBDA` integration whose `config.lambdaArn` names this broker (same partition, account and function name), in status `CONFIGURED`, `TESTED` or `CONNECTED`, with one organisation on which its key and its `orgId` agree. The organisation always comes from this row. For an agent caller the broker first reads the agent's own record, by the signed agent id only (`agent-store.ts`: one strongly consistent `GetItem` on `citadel-agents-{env}`, projecting `orgId` and `config`, no cache). The integration named in the `x-citadel-integration` header must be on the list `config.requiredPermissions.integrations` of that record, and the row's organisation must equal the record's; a missing record, a record without an organisation, a header that is not a lowercase uuid, an integration the record does not declare and an organisation mismatch each answer the same 403, and the record is read before the integration row, so a record without an organisation stops the call before the integration is read. The header is a selector that is checked against the record, never an identity. A change of the record takes effect on the next call.
3. **Admission** (`counters.ts`, `governance-ledger-writer.ts`). A one-minute window counter and a UTC-day counter, per capability and integration, are raised with conditional updates on `citadel-capability-counters-{env}` (key `pk`, `ttl` prunes it). The day counter and the call's ledger row commit in one transaction, so a call is admitted only when its row is written. An agent caller first takes its own share of both windows (`CAP#<capability>#AGT#<agent id>#...`): half of the integration's per-minute and per-day limits, and at least one call, so one agent cannot use up the caps of an integration that other agents share; the agent's slots are kept when a later step refuses. An agent has one counter per capability, not per integration. A call signed by the integration's own role names no agent and gets the whole integration cap. A call over the agent's share is refused before the integration's counters are touched. The per-broker figures are in [INTEGRATION_SETUP.md](INTEGRATION_SETUP.md#aws-lambda). A call over a cap writes a `deny` row and answers 429 (`rate_limited` or `daily_cap`; the row's reason is `agent_rate_limited` or `agent_daily_cap` when the agent's share was the limit). A failed lookup, counter or ledger write answers 503 and nothing runs.
4. **Request**. The body (256 KiB by default) must be a JSON object. The keys `integrationId`, `agentId`, `orgId`, `organizationId`, `organisationId` and `__proto__` are removed before the capability sees it.
5. **Capability**. `handle(ctx, request)` runs with `ctx.integrationId`, `ctx.orgId` and `ctx.config` taken from steps 1 and 2, and `ctx.agentId` when the caller is an agent. A `CapabilityError(status, code)` is passed on as is; any other error answers 502 `capability_failed` without its message.

Every call that reaches step 3 leaves one `capability-call` ledger row ([GOVERNANCE_POLICY_MODEL.md](GOVERNANCE_POLICY_MODEL.md#human-approval-and-intake-audit-rows)); for an agent caller the row's requesting agent is `agent:<agent id>`, its decider is the agent's role and its details name the integration. A call refused in step 1 or 2 has no organisation to file a row under, so it leaves a log line with the reason (never the caller ARN).

Limits to know. The identity is trustworthy only because the function URL is the only way in: a principal that holds `lambda:InvokeFunction` on a broker can hand it a forged request context. The construct adds no invoke permission of any kind (no `AWS::Lambda::Permission`), and the integration role policy (CIT-782) must grant `lambda:InvokeFunctionUrl` on `citadel-cap-*` and not `lambda:InvokeFunction`. The tool-execution ledger broker (CIT-834, `citadel-tool-ledger-*`, not a `citadel-cap-*` function) is the one broker whose caller also holds `lambda:InvokeFunction`, and only with `lambda:InvokedViaFunctionUrl` true, which a direct Invoke API call does not meet. AWS says a function URL created after October 2025 needs both actions in the caller's identity policy ([urls-auth](https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html)); the capability brokers' grants above name the URL action alone and have not been changed for this, so a call to a new one may be refused until they are (open follow-up). The index is eventually consistent, so an integration deleted a moment ago can still resolve until its role is gone (CIT-782). A call that passes the minute counter and then fails the day counter keeps its minute slot. A failed capability keeps its day slot and its `permit` row, which records that the call was admitted, not how it ended.

Limits of the agent path (CIT-826). The broker is the deputy: it authorises an agent session by the agent's record, not by the run, so an edit of the record (its organisation or its declared integrations) changes access on the next call, and the per-run session policy narrows only what IAM lets the session call, which the broker cannot see. The agent's record is last-writer data of the registry sync. The vender grants the URL from the integrations the worker sends, which include integrations that reach the agent only through a tool binding (merged at dispatch); the broker reads only the record's own `config.requiredPermissions.integrations`, so a binding-only integration is granted by IAM and then refused by the broker with 403. Declare the integration in the agent's `requiredPermissions.integrations`. The broker does not read the agent's state, and an agent role created for an app (`citadel-agent-<appId>`) has no agent record, so it is refused. A session lives up to an hour (STS default) and the broker call needs the agent record at the time of the call, not at the time of the vend.

`CapabilityBroker` and `CapabilityCountersTable` (`backend/lib/capability-broker.ts`) provision a broker named `citadel-cap-{capability}-{env}` and the counters table. The broker role holds `dynamodb:Query` on `IntegrationIdIndex` only, `dynamodb:GetItem` on the agent config table (CIT-826; IAM cannot name the one key the broker reads, which it takes from the signed principal, so the one-key read is code; since CIT-830 a `dynamodb:Attributes` condition limits it to the attributes `orgId` and `config` and the key, and requires a projection), `dynamodb:UpdateItem` on the counters table and `dynamodb:PutItem` on the governance ledger table, each on one resource, plus the standard Lambda log policy, and nothing else until a capability adds its own grant. `backend/test/capability-broker.test.ts` reads these grants and the `AWS_IAM` auth type from the synthesised template. The arbiter stack builds the counters table and the brokers `cap-http`, `cap-mail`, `cap-docparse` and `cap-mcp` (the backend template is removals-only under the split gates, and the arbiter stack owns the ledger table the brokers write).

What a compromised broker (code running as its function's role) reaches through these four grants is recorded as RR-18 in [RISK_REGISTER.md](RISK_REGISTER.md). RR-19 (`cap-http`), RR-20 (`cap-mail`) and RR-21 (`cap-docparse`) record what the own grants of those three brokers add. The own grant of `cap-mcp` (`secretsmanager:GetSecretValue` on `/citadel/integrations/*/cap-mcp/*`) has no row in the register yet; CIT-789 follow-up. The checks above bind code that runs unmodified; the grants do not name an organisation.

### The HTTP broker (`cap-http`, CIT-785)

`citadel-cap-http-{env}` (`backend/src/lambda/cap-http-broker.ts`; logic in `backend/src/capabilities/http/`) lets an agent call an HTTPS API that the operator registered on the agent's integration. The agent sends `{ endpoint, method?, path, query?, headers?, body? }`: a registered name and a path. There is no field for a URL, a host, a port or a scheme, and any other key is refused with 400.

The operator registers endpoints in the integration's configuration and keeps the credential in a secret:

```json
{
  "endpoints": {
    "billing": {
      "baseUrl": "https://api.example.com/v1",
      "methods": ["GET", "POST"],
      "secretArn": "arn:aws:secretsmanager:<region>:<account>:secret:/citadel/integrations/<orgId>/cap-http/billing-XXXXXX",
      "authHeader": "Authorization"
    }
  }
}
```

`secretArn` and `authHeader` are optional (the header defaults to `Authorization`). The secret's `SecretString` is a JSON object `{"value": "<the whole header value>"}`; a secret without a string `value` is refused, so a connector's credentials (`apiToken` and the like) cannot be sent by naming them.

Each call runs these checks in order. A refusal in steps 1 to 3 happens before any DNS lookup, any AWS call and any connection; step 4 refuses after the lookup and before the secret is read and before any connection:

1. **Request**: only the keys above, `method` one of `GET HEAD POST PUT PATCH DELETE` (default `GET`), headers limited to `accept`, `accept-language` and `content-type`, a body only on `POST`, `PUT` and `PATCH`.
2. **Registration**: the endpoint is registered on this integration (own properties only), and the registration is safe on every call: `https://` with a DNS name (an IP literal, `localhost`, a trailing dot, a port, credentials, a query or a fragment is refused), a base path with no `.` or `..` segment even percent-encoded, and no `;` or `%25` (the rule of a path, step 3), a method list, an auth header that is not one of the request's own framing headers, and a secret that is in this region and account and named `/citadel/integrations/<this organisation>/cap-http/<name>`. The text is checked as written, not as a URL parser would normalise it.
3. **Method and path**: the method is one the endpoint lists (405 otherwise); the path starts with `/`, has no `//`, no `?`, `#`, backslash, space or control character, no dot segment or encoded separator, no `;` (also written `%3b`) and no `%25`, so that a server which strips path parameters (`/..;/x`) or decodes twice (`/%252e%252e/x`) cannot read a dot segment (CIT-838); the query is a flat object of strings, numbers and booleans.
4. **Target**: the registered host is resolved by the broker and every address of the answer must be public unicast. A private, loopback, link-local (instance metadata `169.254.169.254`, container credentials `169.254.170.2`), carrier-grade NAT, multicast, reserved or documentation IPv4 address refuses the call, and so does any IPv6 address outside `2000::/3` or inside a special-purpose block, and any IPv4-mapped, NAT64, 6to4 or Teredo form. One bad address in the answer refuses the whole answer. The answer is 403 `target_blocked`.
5. **Credential**: the secret is read and its value is put in the registered header. The value is printable ASCII, up to 4096 characters, and is never returned or logged.
6. **Request**: the connection goes to the address that was checked (the socket's lookup returns only that address), with the certificate verified against the registered host name, TLS 1.2 or later and port 443. A 3xx answer is refused with 502 `redirect_refused` and its `Location` is not followed or shown. The request is cut off after 10 seconds (504 `upstream_timeout`) and the response after 1 MiB (502 `response_too_large`).

The answer is `{ status, headers: { contentType, etag, lastModified, retryAfter }, bodyEncoding: "utf8" | "base64", body }`. An upstream 4xx or 5xx is returned as data, not as an error. No cookie or other response header reaches the agent. The caps are per integration: 60 calls a minute and 5000 a day (framework step 3). One agent is held to half, 30 a minute and 2500 a day, with one counter across all its integrations of this broker.

Limits to know. The IAM grant of the broker role is `secretsmanager:GetSecretValue` on `/citadel/integrations/*/cap-http/*` in this account and region: IAM cannot name the organisation, because one role serves every organisation, so the organisation is pinned in the handler before the secret is requested, and a secret named under another organisation's `cap-http/` path is refused (`backend/src/capabilities/http/endpoints.ts`). The pin is the organisation, not the endpoint: the check does not tie a secret to the endpoint that names it, so an endpoint of an integration may name any `cap-http/` secret of the same organisation. The grant is a wildcard where the organisation id goes, and a compromised broker reads every organisation's `cap-http/` secrets; this is RR-19 in [RISK_REGISTER.md](RISK_REGISTER.md). Whoever can update an integration can change its endpoints, as with any configuration; the broker only holds each call to what is registered at that moment. The credential goes to the registered host and to no other. The broker does not stop agent code from opening its own connections: `requests` is still on the code validator's allowlist, and whether the worker has direct internet egress is the open question of CIT-781. Until that is closed, the broker limits what goes through it and nothing else. Registered hosts must be public: an endpoint behind a private address is refused by design.

### The MCP broker (`cap-mcp`, CIT-788)

`citadel-cap-mcp-{env}` (`backend/src/lambda/cap-mcp-broker.ts`; logic in `backend/src/capabilities/mcp/`) lets an agent call a tool of an MCP server that the customer runs, for example an IMAP mail server. It exists because an `MCP_SERVER` integration is not callable from an agent run: that integration feeds the shared AgentCore Gateway (which nothing under `arbiter/` calls) and the console's Run tool, and its credential is readable only by the integration resolver and the gateway-registration handler, not by the worker. Through this broker the agent sends `{ endpoint, tool, arguments? }`: a registered name, one of the tools listed for it, and the tool's arguments. There is no field for a URL, a host, a port, a path, a header or a session, and any other key is refused with 400. Citadel holds no mailbox credential: the server the customer runs logs in to the mailbox, and Citadel holds only the secret that lets the broker reach that server.

The operator registers the server on an `AWS_LAMBDA` integration that names the broker, and keeps the credential in a secret. This is a different integration from the `MCP_SERVER` one, and the endpoint config has its own shape (`tools`, not `methods`):

```json
{
  "endpoints": {
    "mailbox": {
      "baseUrl": "https://mcp.example.com/mcp",
      "tools": ["list_messages", "read_message"],
      "secretArn": "arn:aws:secretsmanager:<region>:<account>:secret:/citadel/integrations/<orgId>/cap-mcp/mailbox-XXXXXX",
      "authHeader": "Authorization"
    }
  }
}
```

`baseUrl` is the server's MCP endpoint. `secretArn` and `authHeader` are optional (the header defaults to `Authorization`, and may not be one of the request's own framing headers or `Mcp-Session-Id` or `Mcp-Protocol-Version`). The secret's `SecretString` is `{"value": "<the whole header value>"}`. `tools` lists 1 to 64 names of 1 to 64 characters each from `A-Z a-z 0-9 _ . -`. The base URL, the auth header and the secret are validated by the same code as the cap-http endpoints, with the secret under `/citadel/integrations/<this organisation>/cap-mcp/` instead of `cap-http/`: a cap-mcp endpoint cannot name a cap-http secret, and the reverse.

Each call runs these checks in order. A refusal in steps 1 and 2 happens before any DNS lookup, any AWS call and any connection; step 3 refuses after the lookup and before the secret is read and before any connection:

1. **Request**: only the keys `endpoint`, `tool` and `arguments`; the tool is a plain name; the arguments are a JSON object (default `{}`); the whole request is at most 64 KiB.
2. **Registration and tool**: the endpoint is registered on this integration and the registration is safe (as for cap-http), and the tool is one the endpoint lists (403 `tool_not_allowed`).
3. **Target**: the registered host is resolved once and every address must be public unicast, as for cap-http (403 `target_blocked`).
4. **Credential**: the secret is read and its value goes in the registered header of each request of the session.
5. **Session** (MCP streamable HTTP, protocol 2025-06-18, 2025-03-26 accepted in the answer): `initialize`, the `notifications/initialized` notification, one `tools/call`, and a `DELETE` that ends the session when the server gave a session id. Every request goes to the address that was checked, on port 443, with the certificate verified against the registered host name, and no redirect is followed (502 `redirect_refused`). A request is cut off after 10 seconds and its response after 1 MiB; the whole session runs under an 18 second budget (504 `upstream_timeout`), and a call never sends more than four requests to the server. The server's answer may be JSON or an event stream; the message with the call's id is the answer.

The answer is `{ "result": <the tool's result> }`, or `{ "error": { "code", "message" } }` when the server answers the call with a JSON-RPC error (the message is cut at 512 characters). A tool that fails inside the server reports it in its own result (`isError`), which is returned as data. Other failures are short codes: `invalid_request`, `endpoint_not_registered`, `endpoint_invalid`, `tool_not_allowed`, `target_blocked`, `dns_failed`, `auth_secret_unavailable`, `auth_secret_invalid`, `upstream_unreachable`, `upstream_unauthorized` (the server answered 401 or 403), `initialize_failed`, `protocol_unsupported`, `session_expired`, `upstream_error`, `bad_upstream_response`, `response_too_large`, `redirect_refused` and `upstream_timeout`. The caps are per integration: 30 calls a minute and 2000 a day (framework step 3). One agent is held to half, 15 a minute and 1000 a day, with one counter across all its integrations of this broker; a call makes up to 4 requests to the server, so one agent sends at most 4000 requests a day. A call can take up to 30 seconds (the broker's own limit): the helper's default timeout of 30 seconds is enough, and a smaller one cuts the call short.

What a compromised agent can reach: only the endpoints registered on its own integration, and on each only the listed tools, with any arguments, under the per-integration caps. It cannot read the secret, name a URL, or reach another organisation's endpoint or secret. The tool allowlist is the only control on what the tool does: list the tools that read mail and leave out the ones that move or delete it. The text of a mail the tool returns is data from a third party and can contain instructions aimed at the agent.

Limits to know. The IAM grant of the broker role is `secretsmanager:GetSecretValue` on `/citadel/integrations/*/cap-mcp/*` in this account and region (and the cap-http broker role holds the same on `cap-http/*` only): IAM cannot name the organisation, because one role serves every organisation, so the organisation is pinned in the handler before the secret is requested. Whoever can update an integration can change its endpoints and tools, as with any configuration. Servers that need OAuth 2.0 are not supported, because the credential is one static header value. A server that keeps its response stream open after the answer ends in 504, because the response is read to its end under the time cap; server-initiated requests and notifications on that stream are ignored (the broker declares no client capabilities). The broker does not stop agent code from opening its own connections: `requests` is still on the code validator's allowlist, and whether the worker has direct internet egress is the open question of CIT-781 (RR-17). Until that is closed, the broker limits what goes through it and nothing else. Registered hosts must be public. The operator steps for one environment are in [INTEGRATION_SETUP.md](INTEGRATION_SETUP.md#aws-lambda): create the integration, then the secret.

### Calling a broker from agent code (CIT-784, CIT-826)

Agent code calls a broker through `common.capabilities` (`arbiter/common/capabilities.py`), the only module under `common` that the code validator allows besides `common.ddb_marshalling`. `call_capability(capability, request, integration_id=None, *, timeout=30)` takes the broker's name (for example `"docparse"`), signs one POST with SigV4 (service `lambda`) using the session the agent child already runs with, and returns the broker's JSON answer. It assumes no role and holds no other credential; the caller passes no role and no URL.

How the agent gets there, end to end:

1. The user declares the broker integration in the agent's `requiredPermissions.integrations` (the integration must be a `CONFIGURED`, `TESTED` or `CONNECTED` broker integration of the agent's own organisation). In the console there are two places (CIT-831). In the Create Worker wizard, step "Data Stores & Integrations" lists the organisation's `CONNECTED` integrations and its `CONFIGURED`, `TESTED` or `CONNECTED` brokers; each one ticked there is checked against the caller's organisation by `requestAgentCreation` (an unknown or foreign id refuses the request, with the same text for both, before anything is queued; at most 25 ids) and is stored on the fabricated agent. On an existing agent, Agent Catalog > the agent's Configure (gear) > Details > Edit shows a labelled group, Integrations, with one checkbox per integration of the organisation (a broker carries a Capability broker badge); it writes the ticked ids to `requiredPermissions.integrations` in the agent's record descriptor (the copy the brokers read from the agent's row) and leaves the other permissions as they are; `updateAgentConfig` checks each id it adds against the organisation of the record first and refuses the save with the same text for an unknown and a foreign id (CIT-847). Saving an approved agent asks first, and says that the agent returns to Draft; use Activate afterwards to resubmit it. The group lists the integrations of the signed-in user's organisation.
2. At dispatch the worker sends the declared integrations to the credential vender. After the organisation checks the vender adds one `lambda:InvokeFunctionUrl` statement on each declared broker's function to the agent's role and session policy, reads each broker's function URL (`lambda:GetFunctionUrlConfig` on `citadel-cap-*-<env>` only; the URL must be `AWS_IAM` authenticated) and returns `capabilityBrokers`: `{integrationId, capability, url}`. A broker integration that is not usable, or whose function has no such URL, refuses the whole vend. The ARNs come from the integration rows, never from the request.
3. The worker validates the list and passes it to the agent child in `CITADEL_CAPABILITY_BROKERS` (a JSON list of those three strings; no credential, no role). No credential of the worker reaches the child, and the child's session gains nothing but the broker URLs.
4. The helper picks the entry of the named capability (two integrations of one broker need `integration_id=`), signs with the child's session and sends the integration id in the signed header `x-citadel-integration`. The broker checks it against the agent's record (see step 2 above).

It is not a general signed HTTP client. Each of these is refused with a `CapabilityCallError` (a short `code`, plus the broker's `status` when there was an answer) before the first HTTP call: a capability name that is not 2 to 32 lower-case letters, digits or hyphens (`invalid_capability`); an integration id that is not a lowercase uuid (`invalid_integration`); a capability with no declared broker, or an integration that is not declared (`no_broker`), or two declared integrations of one broker without a choice (`ambiguous_integration`); a declared URL that is not exactly `https://<32 lowercase letters or digits>.lambda-url.<region>.on.aws/` (no other scheme, host, port, user, path, query or fragment; such an entry is ignored); a request that is not a JSON object with string keys, or is over 256 KiB (the broker's own limit); a timeout outside 0 to 300 seconds; a session without credentials (`no_credentials`). Redirects are not followed and an answer over 6 MiB is refused. An error carries no credential and no response body: a failed credential lookup and a transport failure get fixed codes, and a broker error keeps its own code only when it is a short lower-case token.

What hostile agent code can do is unchanged by the helper: it can read the environment and sign any request with its session, whose reach is the session policy (the declared brokers' URLs, the models and the data stores of the vend) and which can be sent out of the account while the runner has open egress (RR-17). Through a broker it is bounded by the broker's checks and caps; the helper limits honest code only.

The helper imports only modules the validator allows in agent code, because agent code can reach every name the module binds. The one environment variable it reads is `CITADEL_CAPABILITY_BROKERS` (a test pins this). The validator itself is unchanged apart from the one entry `common.capabilities`: `urllib.request`, `smtplib`, `imaplib`, `open` and the rest of `common` are still refused. Tests: `arbiter/common/__tests__/test_capabilities.py` and `arbiter/fabricator/__tests__/test_code_validation_capabilities.py`.

## File Locations

| File | Purpose |
|------|---------|
| `backend/src/lambda/agent-credential-vender.ts` | Credential vender Lambda handler |
| `backend/src/utils/policy-manager.ts` | PolicyManager (IAM role lifecycle) |
| `backend/src/utils/policy-helpers.ts` | `computeAgentPolicies()` |
| `arbiter/workerWrapper/index.py` | Python worker wrapper (invokes the agent runner function) |
| `arbiter/workerWrapper/agent_runner_host.py` | `handle_event` of the agent runner function (builds the child environment, spawns the child); `lambda_handler` refuses |
| `arbiter/workerWrapper/agent_runner_bootstrap.py` | Process of the agent runner function: serves one event through the Runtime API and exits (CIT-852) |
| `arbiter/workerWrapper/agent_runner_wrapper.sh` | `AWS_LAMBDA_EXEC_WRAPPER` of the agent runner function: starts the bootstrap in place of the runtime's loop |
| `arbiter/workerWrapper/agent_runner.py` | Child script (executes agent code) |
| `backend/lib/arbiter-stack.ts` | CDK infrastructure for both Lambdas and the agent runner function |
| `backend/src/lambda/__tests__/agent-credential-vender.test.ts` | Unit tests |
| `arbiter/stepRunner/executor.py` | Step Runner orchestration (dispatch, completion, cancellation) |
| `arbiter/stepRunner/timeout_watchdog.py` | Scheduled execution-timeout sweep |
| `arbiter/workerWrapper/worker_governance.py` | Override caps and subprocess env governance |
| `backend/src/lambda/workflow-progress-fanout.ts` | Progress fan-out to AppSync |
| `backend/src/lambda/seed-blueprints/index.ts` | Seed blueprint loader |
| `backend/lib/backend-stack.ts` | CDK infrastructure for the resolvers, fan-out, and blueprint seeding |
| `backend/src/capabilities/` | Capability broker framework: identity, integration lookup, counters, `createCapabilityBroker` |
| `backend/lib/capability-broker.ts` | CDK constructs for a broker and the shared counters table |
| `backend/src/capabilities/docparse/`, `backend/lib/docparse-capability.ts`, `arbiter/docparse/` | `cap-docparse` (see [DOCUMENT_BROKER.md](DOCUMENT_BROKER.md)) |
| `backend/src/utils/ds-read-twin.ts`, `backend/scripts/backfill-datastore-read-twins.ts` | The read-only twin role `citadel-ds-ro-<id>` of an S3 data store, which `cap-docparse` reads through (see [DOCUMENT_BROKER.md](DOCUMENT_BROKER.md#how-the-object-is-read)) |
| `backend/src/capabilities/__tests__/` and `backend/test/capability-broker.test.ts` | Framework and template tests |
| `backend/src/capabilities/mail/` | `cap-mail` ([CAP_MAIL.md](CAP_MAIL.md)): addresses and allowlist, the capability, SES and the sender |
| `backend/src/capabilities/http/` | `cap-http`: registered endpoints and paths (`endpoints.ts`), address check (`ip-guard.ts`), pinned HTTPS transport (`transport.ts`), the capability (`handler.ts`), DNS and Secrets Manager (`deps.ts`) |
| `backend/src/lambda/cap-http-broker.ts` | Entry of the `cap-http` broker |
| `backend/src/capabilities/http/__tests__/`, `backend/src/lambda/__tests__/cap-http-broker.test.ts` and `backend/test/cap-http-broker-stack.test.ts` | `cap-http` unit, end-to-end (faked) and template tests |
| `arbiter/common/capabilities.py` | Agent-side helper: assume the integration role, sign and POST to a broker |
