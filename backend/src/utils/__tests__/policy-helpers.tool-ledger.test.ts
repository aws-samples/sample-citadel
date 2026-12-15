/**
 * CIT-834: computeToolLedgerPolicies builds the statements of an agent session
 * for the tool-execution ledger: on exactly the ledger broker
 * `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` (the second only with
 * `lambda:InvokedViaFunctionUrl` true, as AWS requires both for an AWS_IAM
 * function URL), and for the smoke fixture `dynamodb:PutItem` on exactly the
 * smoke table. It never names the ledger table, and it refuses (never skips) an
 * ARN that is not the broker or the table of this account and region.
 */
import {
  computeAgentPolicies,
  computeToolLedgerPolicies,
} from "../policy-helpers";
import { PolicyManager } from "../policy-manager";

const ACCOUNT = "123456789012";
const REGION = "us-west-2";
const BROKER = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-ledger-dev`;
const SMOKE = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/citadel-smoke-idempotency-dev`;
const URL_STATEMENT = {
  actions: ["lambda:InvokeFunctionUrl"],
  resources: [BROKER],
};
const VIA_URL_STATEMENT = {
  actions: ["lambda:InvokeFunction"],
  resources: [BROKER],
  condition: { Bool: { "lambda:InvokedViaFunctionUrl": "true" } },
};

describe("computeToolLedgerPolicies (CIT-834)", () => {
  test("emits the URL statement and the conditional InvokeFunction statement on exactly the broker", () => {
    expect(
      computeToolLedgerPolicies({ ledgerBrokerArn: BROKER }, ACCOUNT, REGION),
    ).toEqual([URL_STATEMENT, VIA_URL_STATEMENT]);
  });

  test("lambda:InvokeFunction never comes without the via-URL condition", () => {
    const policies = computeToolLedgerPolicies(
      { ledgerBrokerArn: BROKER, smokeMarkerTableArn: SMOKE },
      ACCOUNT,
      REGION,
    );
    const direct = policies.filter((p) =>
      p.actions.some((a) => a === "lambda:InvokeFunction" || a === "lambda:*"),
    );
    expect(direct).toHaveLength(1);
    expect(direct[0].condition).toEqual({
      Bool: { "lambda:InvokedViaFunctionUrl": "true" },
    });
    expect(direct[0].resources).toEqual([BROKER]);
  });

  test("the policy document carries the condition as a Condition block", () => {
    const doc = PolicyManager.buildPolicyDocument(
      computeToolLedgerPolicies({ ledgerBrokerArn: BROKER }, ACCOUNT, REGION),
    ) as { Statement: Array<Record<string, unknown>> };
    expect(doc.Statement).toEqual([
      { Effect: "Allow", Action: ["lambda:InvokeFunctionUrl"], Resource: [BROKER] },
      {
        Effect: "Allow",
        Action: ["lambda:InvokeFunction"],
        Resource: [BROKER],
        Condition: { Bool: { "lambda:InvokedViaFunctionUrl": "true" } },
      },
    ]);
  });

  test("emits PutItem on exactly the smoke table beside it", () => {
    expect(
      computeToolLedgerPolicies(
        { ledgerBrokerArn: BROKER, smokeMarkerTableArn: SMOKE },
        ACCOUNT,
        REGION,
      ),
    ).toEqual([
      URL_STATEMENT,
      VIA_URL_STATEMENT,
      { actions: ["dynamodb:PutItem"], resources: [SMOKE] },
    ]);
  });

  test("emits nothing without grants", () => {
    expect(computeToolLedgerPolicies({}, ACCOUNT, REGION)).toEqual([]);
  });

  test.each([
    "*",
    "arn:aws:lambda:*:*:function:*",
    `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-docparse-dev`,
    `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-ledger-`,
    `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-ledger-dev*`,
    `arn:aws:lambda:${REGION}:999999999999:function:citadel-tool-ledger-dev`,
    `arn:aws:lambda:us-east-1:${ACCOUNT}:function:citadel-tool-ledger-dev`,
    `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-tool-ledger-dev:alias`,
    "",
  ])(
    "refuses a broker ARN that is not the ledger broker of this account and region: %p",
    (arn) => {
      expect(() =>
        computeToolLedgerPolicies({ ledgerBrokerArn: arn }, ACCOUNT, REGION),
      ).toThrow(/ledger broker/);
    },
  );

  test.each([
    "*",
    `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/citadel-tool-execution-ledger-dev`,
    `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/citadel-executions-dev`,
    `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/citadel-smoke-idempotency-dev/index/x`,
    `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/citadel-smoke-idempotency-*`,
    `arn:aws:dynamodb:${REGION}:999999999999:table/citadel-smoke-idempotency-dev`,
    `arn:aws:dynamodb:us-east-1:${ACCOUNT}:table/citadel-smoke-idempotency-dev`,
  ])(
    "refuses a table ARN that is not the smoke table of this account and region: %p",
    (arn) => {
      expect(() =>
        computeToolLedgerPolicies(
          { smokeMarkerTableArn: arn },
          ACCOUNT,
          REGION,
        ),
      ).toThrow(/smoke marker table/);
    },
  );

  test("computeAgentPolicies itself never emits a ledger statement from the permissions it is given", () => {
    const policies = computeAgentPolicies(
      "agent-1",
      { dataStores: ["ds-1"], ledgerBrokerArn: BROKER } as never,
      ACCOUNT,
      REGION,
    );
    expect(JSON.stringify(policies)).not.toContain("tool-ledger");
  });
});
