/**
 * CIT-813: an AWS_LAMBDA integration that names a platform capability broker
 * is a broker integration. It needs only `lambdaArn` (plus the broker's own
 * keys), skips the gateway path, and is tested with a read-only check of the
 * broker's function URL.
 */
import {
  GetFunctionUrlConfigCommand,
  LambdaClient,
} from "@aws-sdk/client-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { validateBrokerConfiguration } from "../connector-registry";
import { testBrokerConnection } from "../connection-tester";
import { isBrokerIntegrationRow } from "../integration-role";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const ctx = { accountId: ACCOUNT, region: REGION, environment: "test" };
const BROKER = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-test`;
const CUSTOMER = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:orders`;

const lambdaMock = mockClient(LambdaClient);

beforeEach(() => {
  lambdaMock.reset();
});

describe("validateBrokerConfiguration", () => {
  test("accepts a config that holds only lambdaArn", () => {
    expect(validateBrokerConfiguration({ lambdaArn: BROKER })).toEqual({
      valid: true,
      errors: [],
    });
  });

  test("accepts the broker's own keys next to lambdaArn", () => {
    expect(
      validateBrokerConfiguration({
        lambdaArn: BROKER,
        allowedRecipientDomains: ["example.org"],
      }).valid,
    ).toBe(true);
  });

  test.each([
    ["no lambdaArn", {}],
    ["a blank lambdaArn", { lambdaArn: "  " }],
    ["a lambdaArn that is not a string", { lambdaArn: 7 }],
  ])("refuses %s", (_label, cfg) => {
    const result = validateBrokerConfiguration(cfg);
    expect(result.valid).toBe(false);
    expect(result.errors.join(" ")).toMatch(/lambdaArn/);
  });

  test("refuses a config that is not an object", () => {
    expect(validateBrokerConfiguration(undefined).valid).toBe(false);
    expect(validateBrokerConfiguration([BROKER]).valid).toBe(false);
  });
});

describe("isBrokerIntegrationRow", () => {
  test("a row that names a broker and holds no secret is a broker row", () => {
    expect(
      isBrokerIntegrationRow(
        { integrationType: "AWS_LAMBDA", config: { lambdaArn: BROKER } },
        ctx,
      ),
    ).toBe(true);
  });

  test("a row that holds a secret is not (it took the gateway path)", () => {
    expect(
      isBrokerIntegrationRow(
        {
          integrationType: "AWS_LAMBDA",
          secretArn: "arn:aws:secretsmanager:x",
          config: { lambdaArn: BROKER },
        },
        ctx,
      ),
    ).toBe(false);
  });

  test.each([
    ["a customer function", "AWS_LAMBDA", CUSTOMER],
    ["another type", "PAGERDUTY", BROKER],
    [
      "a broker of another environment",
      "AWS_LAMBDA",
      `arn:aws:lambda:${REGION}:${ACCOUNT}:function:citadel-cap-http-prod`,
    ],
  ])("%s is not a broker row", (_label, type, arn) => {
    expect(
      isBrokerIntegrationRow(
        { integrationType: type, config: { lambdaArn: arn } },
        ctx,
      ),
    ).toBe(false);
  });

  test("a row without a config is not a broker row", () => {
    expect(isBrokerIntegrationRow({ integrationType: "AWS_LAMBDA" }, ctx)).toBe(
      false,
    );
  });
});

describe("testBrokerConnection", () => {
  test("succeeds when the broker has a function URL with AWS_IAM auth, and asks for that one function", async () => {
    lambdaMock
      .on(GetFunctionUrlConfigCommand)
      .resolves({ AuthType: "AWS_IAM", FunctionUrl: "https://x.lambda-url" });
    const result = await testBrokerConnection(BROKER, ctx);
    expect(result.success).toBe(true);
    const calls = lambdaMock.commandCalls(GetFunctionUrlConfigCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.FunctionName).toBe(BROKER);
    expect(lambdaMock.calls()).toHaveLength(1);
  });

  test("says it did not call the broker", async () => {
    lambdaMock
      .on(GetFunctionUrlConfigCommand)
      .resolves({ AuthType: "AWS_IAM" });
    const result = await testBrokerConnection(BROKER, ctx);
    expect(result.message).toMatch(/does not call the broker/i);
  });

  test("fails when the function URL is open (auth NONE)", async () => {
    lambdaMock.on(GetFunctionUrlConfigCommand).resolves({ AuthType: "NONE" });
    const result = await testBrokerConnection(BROKER, ctx);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/AWS_IAM/);
  });

  test("fails when the broker has no function URL or does not exist", async () => {
    const err = Object.assign(new Error("nope"), {
      name: "ResourceNotFoundException",
    });
    lambdaMock.on(GetFunctionUrlConfigCommand).rejects(err);
    const result = await testBrokerConnection(BROKER, ctx);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/not found/i);
  });

  test("fails with the error name when Lambda refuses the read", async () => {
    const err = Object.assign(new Error("denied"), {
      name: "AccessDeniedException",
    });
    lambdaMock.on(GetFunctionUrlConfigCommand).rejects(err);
    const result = await testBrokerConnection(BROKER, ctx);
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/AccessDeniedException/);
  });

  test.each([
    ["a customer function", CUSTOMER],
    ["a broker version", `${BROKER}:3`],
    [
      "a broker of another account",
      `arn:aws:lambda:${REGION}:999999999999:function:citadel-cap-http-test`,
    ],
  ])("%s is refused with no AWS call", async (_label, arn) => {
    const result = await testBrokerConnection(arn, ctx);
    expect(result.success).toBe(false);
    expect(lambdaMock.calls()).toHaveLength(0);
  });
});
