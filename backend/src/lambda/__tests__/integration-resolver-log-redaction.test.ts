/**
 * The integration resolver logs a sanitized view of every event. The
 * caller's bearer token arrives in event.request.headers.authorization, so
 * the sanitized view must never carry it (or any JWT-shaped value).
 */

const mockDynamoSend = jest.fn();
jest.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("@aws-sdk/lib-dynamodb", () => {
  const actual = jest.requireActual("@aws-sdk/lib-dynamodb");
  return {
    ...actual,
    DynamoDBDocumentClient: {
      from: jest.fn().mockReturnValue({ send: mockDynamoSend }),
    },
    PutCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Put", input })),
    UpdateCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Update", input })),
    QueryCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Query", input })),
  };
});

const mockSecretsSend = jest.fn();
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest
    .fn()
    .mockImplementation(() => ({ send: mockSecretsSend })),
  CreateSecretCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "CreateSecret", input })),
  UpdateSecretCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "UpdateSecret", input })),
  GetSecretValueCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "GetSecretValue", input })),
  DeleteSecretCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "DeleteSecret", input })),
}));

const mockSsmSend = jest.fn();
jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn().mockImplementation(() => ({ send: mockSsmSend })),
  PutParameterCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "PutParameter", input })),
  GetParameterCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "GetParameter", input })),
}));

const mockEventBridgeSend = jest.fn();
jest.mock("@aws-sdk/client-eventbridge", () => ({
  EventBridgeClient: jest
    .fn()
    .mockImplementation(() => ({ send: mockEventBridgeSend })),
  PutEventsCommand: jest
    .fn()
    .mockImplementation((input) => ({ _type: "PutEvents", input })),
}));

jest.mock("../../utils/connection-tester", () => ({
  testConnection: jest.fn().mockResolvedValue({ success: true, message: "OK" }),
}));

jest.mock("../../utils/credential-manager", () => ({
  storeCredentials: jest.fn(),
}));

jest.mock("../../utils/gateway-target-manager", () => ({
  provisionCredentialProvider: jest.fn(),
  deprovisionCredentialProvider: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("uuid", () => ({ v4: jest.fn().mockReturnValue("test-uuid") }));

process.env.INTEGRATIONS_TABLE = "TestIntegrationsTable";
process.env.EVENT_BUS_NAME = "test-event-bus";

import { handler } from "../integration-resolver";
import { handler } from "../integration-resolver";

type HandlerEvent = Parameters<typeof handler>[0];

const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhYmMxMjMifQ.c2lnbmF0dXJlLXZhbHVl";

function eventWithAuthHeader(): HandlerEvent {
  return {
    info: { fieldName: "createIntegration" },
    arguments: { input: { orgId: "org-a", name: "Wiki" } },
    request: {
      headers: {
        authorization: `Bearer ${JWT}`,
        "x-forwarded-for": "10.0.0.1",
      },
    },
    identity: {
      sub: "user-1",
      username: "user-1",
      "custom:organization": "org-a",
      "cognito:groups": ["developer"],
    },
  } as unknown as HandlerEvent;
}

describe("integration resolver event logging", () => {
  test("never writes the Authorization header or a JWT to the logs", async () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      // developer lacks registry:create, so the call is refused after logging.
      await expect(handler(eventWithAuthHeader())).rejects.toThrow();
      const logged = [...logSpy.mock.calls, ...errSpy.mock.calls]
        .map((c) => c.map((a) => String(a)).join(" "))
        .join("\n");
      expect(logged).toContain("createIntegration");
      expect(logged).not.toContain(JWT);
      expect(logged).not.toMatch(/Bearer\s+eyJ/);
      expect(logged).not.toContain("eyJhbGci");
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});

describe("integration resolver event logging: JSON-encoded string arguments (CIT-747)", () => {
  const encode = (value: unknown, times: number): string => {
    let out: unknown = value;
    for (let i = 0; i < times; i++) out = JSON.stringify(out);
    return out as string;
  };

  async function logged(args: Record<string, unknown>): Promise<string> {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const event = {
        ...eventWithAuthHeader(),
        arguments: args,
      } as unknown as HandlerEvent;
      await expect(handler(event)).rejects.toThrow();
      return [...logSpy.mock.calls]
        .map((c) => c.map((a) => String(a)).join(" "))
        .join("\n");
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  }

  test.each([1, 2, 3])(
    "never logs a secret key inside a string encoded %i time(s)",
    async (times) => {
      const out = await logged({
        input: { config: encode({ clientSecret: "hunter2-int-log" }, times) },
      });
      expect(out).toContain("createIntegration");
      expect(out).not.toContain("hunter2-int-log");
    },
  );

  test("matches secret keys regardless of case", async () => {
    const out = await logged({
      input: {
        ApiToken: "hunter2-int-case",
        CLIENTSECRET: "hunter2-int-case2",
      },
    });
    expect(out).not.toContain("hunter2-int-case");
  });

  test("replaces a string wrapped beyond the unwrap bound", async () => {
    const out = await logged({
      input: { config: encode({ password: "hunter2-int-deep" }, 12) },
    });
    expect(out).not.toContain("hunter2-int-deep");
  });

  test("logs plain string arguments unchanged", async () => {
    const out = await logged({ input: { name: "Wiki connector" } });
    expect(out).toContain("Wiki connector");
  });

  test("hostile arguments never throw out of the logging step", async () => {
    let nested: unknown = "leaf";
    for (let i = 0; i < 5_000; i++) nested = { n: nested };
    const out = await logged({
      input: { deep: nested, s: "[".repeat(100_000) + "]".repeat(100_000) },
    });
    expect(out).toContain("createIntegration");
  });
});
