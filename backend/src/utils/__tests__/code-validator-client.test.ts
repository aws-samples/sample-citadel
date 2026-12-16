/**
 * CIT-833: the call from the Code-tab save to the validator Lambda.
 * It never throws and never reports a pass it did not get: anything but a
 * well-formed answer reads as `unchecked`.
 */
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda";
import { mockClient } from "aws-sdk-client-mock";
import { validateAgentCode } from "../code-validator-client";

const lambdaMock = mockClient(LambdaClient);

function answer(body: unknown, functionError?: string) {
  return {
    StatusCode: 200,
    FunctionError: functionError,
    Payload: new TextEncoder().encode(JSON.stringify(body)) as never,
  };
}

describe("validateAgentCode", () => {
  const ORIGINAL = process.env.CODE_VALIDATOR_FUNCTION;
  beforeEach(() => {
    lambdaMock.reset();
    process.env.CODE_VALIDATOR_FUNCTION = "citadel-code-validator-test";
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (ORIGINAL === undefined) delete process.env.CODE_VALIDATOR_FUNCTION;
    else process.env.CODE_VALIDATOR_FUNCTION = ORIGINAL;
  });

  it("returns passed when the validator passes the code", async () => {
    lambdaMock
      .on(InvokeCommand)
      .resolves(answer({ status: "passed", findings: [] }));
    await expect(validateAgentCode("x = 1\n")).resolves.toEqual({
      status: "passed",
      findings: [],
    });
  });

  it("invokes the named function synchronously with exactly the code", async () => {
    lambdaMock
      .on(InvokeCommand)
      .resolves(answer({ status: "passed", findings: [] }));
    await validateAgentCode("x = 1\n");
    const call = lambdaMock.commandCalls(InvokeCommand)[0].args[0].input;
    expect(call.FunctionName).toBe("citadel-code-validator-test");
    expect(call.InvocationType).toBe("RequestResponse");
    expect(
      JSON.parse(Buffer.from(call.Payload as Uint8Array).toString()),
    ).toEqual({
      code: "x = 1\n",
    });
  });

  it("returns the findings the validator gives", async () => {
    lambdaMock
      .on(InvokeCommand)
      .resolves(answer({ status: "findings", findings: ["no subprocess"] }));
    await expect(validateAgentCode("import subprocess")).resolves.toEqual({
      status: "findings",
      findings: ["no subprocess"],
    });
  });

  it("is unchecked when the function name is not configured", async () => {
    delete process.env.CODE_VALIDATOR_FUNCTION;
    await expect(validateAgentCode("x = 1")).resolves.toEqual({
      status: "unchecked",
      findings: [],
    });
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
  });

  it("is unchecked when the call fails", async () => {
    lambdaMock
      .on(InvokeCommand)
      .rejects(new Error("ResourceNotFoundException"));
    await expect(validateAgentCode("x = 1")).resolves.toMatchObject({
      status: "unchecked",
    });
  });

  it("is unchecked when the function reports a function error", async () => {
    lambdaMock
      .on(InvokeCommand)
      .resolves(answer({ errorMessage: "boom" }, "Unhandled"));
    await expect(validateAgentCode("x = 1")).resolves.toMatchObject({
      status: "unchecked",
    });
  });

  it("is unchecked when the validator answers error", async () => {
    lambdaMock
      .on(InvokeCommand)
      .resolves(answer({ status: "error", findings: [] }));
    await expect(validateAgentCode("x = 1")).resolves.toMatchObject({
      status: "unchecked",
    });
  });

  it("is unchecked for an answer of the wrong shape", async () => {
    for (const body of [
      null,
      "passed",
      { status: "approved", findings: [] },
      { status: "findings", findings: "text" },
      { status: "findings" },
      {},
    ]) {
      lambdaMock.reset();
      lambdaMock.on(InvokeCommand).resolves(answer(body));
      await expect(validateAgentCode("x = 1")).resolves.toMatchObject({
        status: "unchecked",
      });
    }
  });

  it("is unchecked for an empty payload", async () => {
    lambdaMock.on(InvokeCommand).resolves({ StatusCode: 200 });
    await expect(validateAgentCode("x = 1")).resolves.toMatchObject({
      status: "unchecked",
    });
  });

  it("does not call the function for code over the size the validator accepts", async () => {
    const big = "x = 1\n".repeat(1_000_000);
    await expect(validateAgentCode(big)).resolves.toMatchObject({
      status: "unchecked",
    });
    expect(lambdaMock.commandCalls(InvokeCommand)).toHaveLength(0);
  });

  it("never logs the code", async () => {
    lambdaMock.on(InvokeCommand).rejects(new Error("down"));
    const warn = jest.spyOn(console, "warn");
    await validateAgentCode("SECRET_MARKER = 1\n");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET_MARKER");
  });
});
