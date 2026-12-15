/**
 * CIT-826 (D20 option C): computeAgentPolicies adds one lambda:InvokeFunctionUrl
 * statement for the capability brokers the credential vender resolved. The
 * helper never emits a wildcard or a function that is not a broker of this
 * account and region.
 */
import { computeAgentPolicies, type AgentPermissions } from "../policy-helpers";

const ACCOUNT = "123456789012";
const REGION = "us-west-2";
const DOCPARSE = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-docparse-dev`;
const MAIL = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-mail-dev`;

const compute = (permissions: AgentPermissions) =>
  computeAgentPolicies("agent-1", permissions, ACCOUNT, REGION);

describe("computeAgentPolicies capability brokers (CIT-826)", () => {
  test("emits one InvokeFunctionUrl statement over exactly the given broker ARNs", () => {
    const policies = compute({ capabilityBrokerArns: [DOCPARSE, MAIL] });
    expect(policies).toEqual([
      { actions: ["lambda:InvokeFunctionUrl"], resources: [DOCPARSE, MAIL] },
    ]);
  });

  test("emits nothing without brokers, and leaves the other statements alone", () => {
    expect(compute({ capabilityBrokerArns: [] })).toEqual([]);
    const policies = compute({
      dataStores: ["ds-1"],
      capabilityBrokerArns: [DOCPARSE],
    });
    expect(policies.map((p) => p.actions)).toEqual([
      ["sts:AssumeRole"],
      ["lambda:InvokeFunctionUrl"],
    ]);
  });

  test("a declared integration id adds no statement by itself", () => {
    expect(compute({ integrations: ["int-1"] })).toEqual([]);
  });

  test("duplicate ARNs are listed once", () => {
    const [policy] = compute({ capabilityBrokerArns: [DOCPARSE, DOCPARSE] });
    expect(policy.resources).toEqual([DOCPARSE]);
  });

  test.each([
    ["a wildcard", `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-*`],
    ["a bare star", "*"],
    ["another function", `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-worker-wrapper-dev`],
    ["another account", `arn:aws:lambda:${REGION}:999999999999:function:citadel-cap-docparse-dev`],
    ["another region", `arn:aws:lambda:us-east-1:${ACCOUNT}:function:citadel-cap-docparse-dev`],
    ["a qualified function", `${DOCPARSE}:live`],
    ["a question mark", `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-doc?arse-dev`],
    ["a non-string", 7 as unknown as string],
  ])("refuses %s", (_name, arn) => {
    expect(() => compute({ capabilityBrokerArns: [arn] })).toThrow(
      /capability broker/i,
    );
  });
});
