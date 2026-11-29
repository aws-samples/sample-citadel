/**
 * Role-gate wiring for tool-config-resolver write fields. The gate itself is
 * covered in utils/__tests__/write-gate.test.ts; here we pin which fields
 * call it and that a denial stops the write.
 */
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

const gateMock = jest.fn();
jest.mock("../../utils/write-gate", () => ({
  assertWriteAllowed: (...args: unknown[]) => gateMock(...args),
}));

import { handler } from "../tool-config-resolver";

const invoke = handler as unknown as (event: unknown) => Promise<unknown>;

const makeEvent = (fieldName: string, args: Record<string, unknown> = {}) => ({
  info: { fieldName },
  arguments: args,
  identity: { sub: "test-user", claims: { "custom:organization": "org-a" } },
});

describe("tool-config-resolver role gate", () => {
  const savedRegistry = process.env.REGISTRY_ENABLED;

  beforeEach(() => {
    dynamoMock.reset();
    gateMock.mockReset().mockResolvedValue(undefined);
    process.env.REGISTRY_ENABLED = "false";
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (savedRegistry === undefined) delete process.env.REGISTRY_ENABLED;
    else process.env.REGISTRY_ENABLED = savedRegistry;
  });

  test.each([
    ["createToolConfig", { input: { toolId: "t1" } }, "create"],
    ["updateToolConfig", { input: { toolId: "t1" } }, "update"],
    ["deleteToolConfig", { toolId: "t1" }, "delete"],
  ])(
    "%s: a denial stops the write before any DynamoDB access",
    async (field, args, action) => {
      gateMock.mockRejectedValue(
        new Error("UnauthorizedError: registry permission required"),
      );
      await expect(invoke(makeEvent(field, args))).rejects.toThrow(
        "UnauthorizedError",
      );
      expect(gateMock).toHaveBeenCalledWith(
        "tool",
        expect.objectContaining({ info: { fieldName: field } }),
        { action },
      );
      expect(dynamoMock.calls()).toHaveLength(0);
    },
  );

  test("an allowed write proceeds past the gate to the delegate", async () => {
    // The legacy delete path looks the row up first; an empty table makes it
    // fail with its own not-found error, which proves the gate did not stop it.
    dynamoMock.on(ScanCommand).resolves({ Items: [] });
    const err = await invoke(
      makeEvent("deleteToolConfig", { toolId: "t1" }),
    ).catch((e: Error) => e);
    expect(gateMock).toHaveBeenCalledTimes(1);
    expect((err as Error)?.message ?? "").not.toContain("UnauthorizedError");
    expect(dynamoMock.calls().length).toBeGreaterThan(0);
  });

  test("read fields are not gated", async () => {
    dynamoMock.on(ScanCommand).resolves({ Items: [] });
    await invoke(makeEvent("listToolConfigs")).catch(() => undefined);
    expect(gateMock).not.toHaveBeenCalled();
  });
});
