/**
 * identity.test.ts — CIT-783. The broker takes the caller from the SigV4
 * identity of the function URL request and from nothing else.
 */
import { PolicyManager } from "../../utils/policy-manager";
import {
  INTEGRATION_ROLE_PREFIX,
  resolveCaller,
  selfFromFunctionArn,
} from "../identity";

const ACCOUNT = "123456789012";
const OTHER_ACCOUNT = "222222222222";
const INTEGRATION_ID = "0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10";
const FUNCTION_ARN = `arn:aws:lambda:us-east-1:${ACCOUNT}:function:citadel-cap-test-dev`;

const self = selfFromFunctionArn(FUNCTION_ARN)!;

function eventFor(userArn: unknown, accountId: unknown = ACCOUNT) {
  return {
    requestContext: { authorizer: { iam: { userArn, accountId } } },
  };
}

describe("selfFromFunctionArn", () => {
  test("reads partition, account and function name, with or without a qualifier", () => {
    expect(selfFromFunctionArn(FUNCTION_ARN)).toEqual({
      partition: "aws",
      accountId: ACCOUNT,
      functionName: "citadel-cap-test-dev",
    });
    expect(selfFromFunctionArn(`${FUNCTION_ARN}:live`)?.functionName).toBe(
      "citadel-cap-test-dev",
    );
  });

  test.each([
    ["an empty string", ""],
    ["a role ARN", `arn:aws:iam::${ACCOUNT}:role/x`],
    ["a layer ARN", `arn:aws:lambda:us-east-1:${ACCOUNT}:layer:x:1`],
    ["not an ARN", "citadel-cap-test-dev"],
  ])("refuses %s", (_name, arn) => {
    expect(selfFromFunctionArn(arn)).toBeUndefined();
  });
});

describe("resolveCaller", () => {
  test("the role prefix is the one PolicyManager mints for integrations", () => {
    expect(PolicyManager.getRoleName(INTEGRATION_ID, "integration")).toBe(
      `${INTEGRATION_ROLE_PREFIX}${INTEGRATION_ID}`,
    );
  });

  test("an assumed integration role yields its integration id", () => {
    const r = resolveCaller(
      eventFor(
        `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${INTEGRATION_ID}/agent-session-1`,
      ),
      self,
    );
    expect(r).toEqual({
      ok: true,
      integrationId: INTEGRATION_ID,
      roleName: `citadel-int-${INTEGRATION_ID}`,
    });
  });

  test("the session name chosen by the caller changes nothing", () => {
    const a = resolveCaller(
      eventFor(
        `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${INTEGRATION_ID}/a.b-c_d@e`,
      ),
      self,
    );
    const b = resolveCaller(
      eventFor(
        `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${INTEGRATION_ID}/zz`,
      ),
      self,
    );
    expect(a).toEqual(b);
  });

  test.each([
    ["no request context", {}],
    ["no authorizer", { requestContext: {} }],
    [
      "an authorizer without iam (an unsigned call)",
      { requestContext: { authorizer: {} } },
    ],
    ["an iam block without a userArn", eventFor(undefined)],
    ["a non-string userArn", eventFor({ arn: "x" })],
    ["null", null],
    ["a string", "event"],
  ])("refuses %s", (_name, event) => {
    expect(resolveCaller(event, self)).toEqual({
      ok: false,
      reason: "unsigned",
    });
  });

  test.each([
    [
      "an IAM user",
      `arn:aws:iam::${ACCOUNT}:user/citadel-int-${INTEGRATION_ID}`,
    ],
    [
      "the IAM role ARN instead of the assumed-role ARN",
      `arn:aws:iam::${ACCOUNT}:role/citadel-int-${INTEGRATION_ID}`,
    ],
    [
      "an agent role",
      `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-agent-${INTEGRATION_ID}/s1`,
    ],
    [
      "a datastore role",
      `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-ds-${INTEGRATION_ID}/s1`,
    ],
    [
      "a role that only starts like an integration role",
      `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${INTEGRATION_ID}-extra/s1`,
    ],
    [
      "a role whose name is not a lowercase integration uuid",
      `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-ABC/s1`,
    ],
    [
      "a role with a path-like name",
      `arn:aws:sts::${ACCOUNT}:assumed-role/x/citadel-int-${INTEGRATION_ID}/s1`,
    ],
    ["a federated user", `arn:aws:sts::${ACCOUNT}:federated-user/bob`],
    ["the account root", `arn:aws:iam::${ACCOUNT}:root`],
    [
      "an ARN with a newline appended",
      `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${INTEGRATION_ID}/s1\n`,
    ],
    [
      "a session name that is a single character",
      `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${INTEGRATION_ID}/s`,
    ],
  ])("refuses %s", (_name, arn) => {
    expect(resolveCaller(eventFor(arn), self)).toEqual({
      ok: false,
      reason: "not_integration_role",
    });
  });

  test("refuses a role of another account", () => {
    expect(
      resolveCaller(
        eventFor(
          `arn:aws:sts::${OTHER_ACCOUNT}:assumed-role/citadel-int-${INTEGRATION_ID}/s1`,
          OTHER_ACCOUNT,
        ),
        self,
      ),
    ).toEqual({ ok: false, reason: "other_account" });
  });

  test("refuses a role of another partition", () => {
    expect(
      resolveCaller(
        eventFor(
          `arn:aws-cn:sts::${ACCOUNT}:assumed-role/citadel-int-${INTEGRATION_ID}/s1`,
        ),
        self,
      ),
    ).toEqual({ ok: false, reason: "other_account" });
  });

  test("refuses when the account the request context names differs from the ARN", () => {
    expect(
      resolveCaller(
        eventFor(
          `arn:aws:sts::${ACCOUNT}:assumed-role/citadel-int-${INTEGRATION_ID}/s1`,
          OTHER_ACCOUNT,
        ),
        self,
      ),
    ).toEqual({ ok: false, reason: "other_account" });
  });

  test("a payload, header or query value cannot supply the identity", () => {
    const event = {
      ...eventFor(undefined),
      body: JSON.stringify({ integrationId: INTEGRATION_ID }),
      headers: {
        "x-integration-id": INTEGRATION_ID,
        authorization: `citadel-int-${INTEGRATION_ID}`,
      },
      queryStringParameters: { integrationId: INTEGRATION_ID },
    };
    expect(resolveCaller(event, self).ok).toBe(false);
  });
});
