/**
 * identity-agent.test.ts — CIT-826 (D20 option C): a broker also accepts the
 * signed session of an agent role, `citadel-agent-<agentId>`. The agent id comes
 * from the signed principal only. Nothing in the payload or the headers counts.
 */
import {
  AGENT_ROLE_PREFIX,
  resolveAgentCaller,
  resolveCaller,
  selfFromFunctionArn,
} from "../identity";

const ACCOUNT = "123456789012";
const OTHER_ACCOUNT = "222222222222";
const AGENT_ID = "doc-reader-agent_01";
const INTEGRATION_ID = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const self = selfFromFunctionArn(
  `arn:aws:lambda:us-east-1:${ACCOUNT}:function:citadel-cap-test-dev`,
)!;

function eventFor(userArn: unknown, accountId: unknown = ACCOUNT) {
  return { requestContext: { authorizer: { iam: { userArn, accountId } } } };
}
const agentArn = (id = AGENT_ID, session = "run-1234") =>
  `arn:aws:sts::${ACCOUNT}:assumed-role/${AGENT_ROLE_PREFIX}${id}/${session}`;

describe("resolveAgentCaller", () => {
  test("maps the signed assumed agent role to its agent id and role name", () => {
    expect(resolveAgentCaller(eventFor(agentArn()), self)).toEqual({
      ok: true,
      agentId: AGENT_ID,
      roleName: `citadel-agent-${AGENT_ID}`,
    });
  });

  test("the session name chosen by the caller changes nothing", () => {
    expect(resolveAgentCaller(eventFor(agentArn(AGENT_ID, "a.b-c_d@e")), self))
      .toEqual(resolveAgentCaller(eventFor(agentArn(AGENT_ID, "zz")), self));
  });

  test("an integration role is not an agent caller, and an agent role is not an integration caller", () => {
    const intArn = `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${INTEGRATION_ID}/s1`;
    expect(resolveAgentCaller(eventFor(intArn), self)).toEqual({
      ok: false,
      reason: "not_agent_role",
    });
    expect(resolveCaller(eventFor(agentArn()), self)).toEqual({
      ok: false,
      reason: "not_integration_role",
    });
  });

  test.each([
    ["no request context", {}],
    ["an unsigned call", { requestContext: { authorizer: {} } }],
    ["null", null],
  ])("refuses %s as unsigned", (_name, event) => {
    expect(resolveAgentCaller(event, self)).toEqual({
      ok: false,
      reason: "unsigned",
    });
  });

  test.each([
    ["an IAM user", `arn:aws:iam::${ACCOUNT}:user/citadel-agent-${AGENT_ID}`],
    ["the IAM role ARN", `arn:aws:iam::${ACCOUNT}:role/citadel-agent-${AGENT_ID}`],
    ["a datastore role", `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-ds-${AGENT_ID}/s1`],
    ["a path-like role name", `arn:aws:sts::${ACCOUNT}:assumed-role/x/citadel-agent-${AGENT_ID}/s1`],
    ["an empty agent id", `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-agent-/s1`],
    ["an agent id of 51 characters", agentArn("a".repeat(51))],
    ["a name with a wildcard", agentArn("agent*")],
    ["a one-character session name", agentArn(AGENT_ID, "s")],
    ["a newline appended", `${agentArn()}\n`],
  ])("refuses %s", (_name, arn) => {
    expect(resolveAgentCaller(eventFor(arn), self)).toEqual({
      ok: false,
      reason: "not_agent_role",
    });
  });

  test("refuses a role of another account, another partition, or a mismatched context account", () => {
    const other = `arn:aws:sts::${OTHER_ACCOUNT}:assumed-role/citadel-agent-${AGENT_ID}/s1`;
    expect(resolveAgentCaller(eventFor(other, OTHER_ACCOUNT), self)).toEqual({
      ok: false,
      reason: "other_account",
    });
    expect(
      resolveAgentCaller(
        eventFor(`arn:aws-cn:sts::${ACCOUNT}:assumed-role/citadel-agent-${AGENT_ID}/s1`),
        self,
      ),
    ).toEqual({ ok: false, reason: "other_account" });
    expect(resolveAgentCaller(eventFor(agentArn(), OTHER_ACCOUNT), self)).toEqual({
      ok: false,
      reason: "other_account",
    });
  });

  test("a payload, header or query value cannot supply the agent id", () => {
    const event = {
      ...eventFor(undefined),
      body: JSON.stringify({ agentId: AGENT_ID }),
      headers: { "x-agent-id": AGENT_ID },
      queryStringParameters: { agentId: AGENT_ID },
    };
    expect(resolveAgentCaller(event, self).ok).toBe(false);
  });
});
