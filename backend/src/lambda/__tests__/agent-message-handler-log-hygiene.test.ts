/**
 * Log hygiene for agent-message-handler (CIT-466).
 *
 * The handler processes customer conversations. Nothing it writes to the
 * console (and so to CloudWatch Logs) may contain message text, metadata,
 * the agent's response, the AgentCore payload, or error messages that can echo
 * them. Ids, sizes, timings and the outcome are the only permitted detail.
 */

jest.mock("../../utils/idempotency", () => ({
  IdempotencyGuard: jest.fn().mockImplementation(() => ({
    withIdempotency: jest.fn(async (_key: string, fn: () => Promise<void>) => {
      await fn();
      return { executed: true };
    }),
  })),
}));

jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn(() => ({ send: jest.fn() })),
  GetParameterCommand: jest.fn((params: unknown) => params),
}));

jest.mock("@aws-sdk/client-bedrock-agentcore", () => ({
  BedrockAgentCoreClient: jest.fn(() => ({ send: jest.fn() })),
  InvokeAgentRuntimeCommand: jest.fn((params: unknown) => params),
}));

jest.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));

jest.mock("@aws-sdk/lib-dynamodb", () => {
  const send = jest.fn(async () => ({}));
  return {
    DynamoDBDocumentClient: { from: jest.fn(() => ({ send })) },
    PutCommand: jest.fn((params: unknown) => params),
    GetCommand: jest.fn((params: unknown) => params),
    __docSend: send,
  };
});

jest.mock("@aws-sdk/credential-provider-node", () => ({
  defaultProvider: jest.fn(() =>
    jest.fn(async () => ({
      accessKeyId: "AK",
      secretAccessKey: "SK",
    })),
  ),
}));

jest.mock("@aws-sdk/signature-v4", () => ({
  SignatureV4: jest.fn(() => ({
    sign: jest.fn(
      async (req: {
        method: string;
        headers: Record<string, string>;
        body: string;
      }) => req,
    ),
  })),
}));

process.env.CONVERSATIONS_TABLE = "conversations-test";
process.env.APPSYNC_ENDPOINT = "https://appsync.invalid/graphql";
process.env.IDEMPOTENCY_TABLE = "idempotency-test";
process.env.PROJECTS_TABLE = "projects-test";
process.env.ENVIRONMENT = "test";
delete process.env.IMPORT_ENABLED;

type Handler = typeof import("../agent-message-handler").handler;
let handler: Handler;
let resetCaches: () => void;

const ssmModule = jest.requireMock("@aws-sdk/client-ssm") as {
  SSMClient: jest.Mock;
};
const agentCoreModule = jest.requireMock(
  "@aws-sdk/client-bedrock-agentcore",
) as { BedrockAgentCoreClient: jest.Mock };
const libDynamo = jest.requireMock("@aws-sdk/lib-dynamodb") as {
  __docSend: jest.Mock;
};

// Distinctive strings that must never reach a console call.
const USER_TEXT = "CANARY-USER-TEXT-4f1c";
const META_TEXT = "CANARY-METADATA-7b2e";
const AGENT_TEXT = "CANARY-AGENT-REPLY-9d03";
const ERROR_TEXT = "CANARY-ERROR-MESSAGE-a55a";
const ALL_CANARIES = [USER_TEXT, META_TEXT, AGENT_TEXT, ERROR_TEXT];

function makeStream(chunks: string[]): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (const chunk of chunks) {
      yield Buffer.from(chunk);
    }
  })();
}

const makeEvent = () =>
  ({
    id: "evt-hygiene-1",
    detail: {
      projectId: "proj-hygiene-1",
      agentId: "agent-hygiene-1",
      message: `please summarise ${USER_TEXT}`,
      messageId: "msg-hygiene-1",
      userId: "user-hygiene-1",
      timestamp: "2026-01-01T00:00:00.000Z",
      metadata: { note: META_TEXT },
    },
  }) as unknown as Parameters<Handler>[0];

describe("agent-message-handler: no conversation content in logs", () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let infoSpy: jest.SpyInstance;
  let debugSpy: jest.SpyInstance;
  let agentCoreSend: jest.Mock;
  let fetchMock: jest.Mock;

  /** Everything written to any console method, serialised. */
  const everythingLogged = (): string =>
    [
      ...logSpy.mock.calls,
      ...errorSpy.mock.calls,
      ...warnSpy.mock.calls,
      ...infoSpy.mock.calls,
      ...debugSpy.mock.calls,
    ]
      .map((args) =>
        args
          .map((a: unknown) =>
            typeof a === "string"
              ? a
              : JSON.stringify(a, Object.getOwnPropertyNames(Object(a))),
          )
          .join(" "),
      )
      .join("\n");

  const expectNoCanaries = (): void => {
    const logged = everythingLogged();
    for (const canary of ALL_CANARIES) {
      expect(logged).not.toContain(canary);
    }
  };

  beforeAll(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sut = require("../agent-message-handler");
    handler = sut.handler;
    resetCaches = sut._resetCaches;
  });

  beforeEach(() => {
    resetCaches();
    logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    debugSpy = jest.spyOn(console, "debug").mockImplementation(() => {});

    const ssmSend = (
      ssmModule.SSMClient.mock.results[0]?.value as { send: jest.Mock }
    ).send;
    ssmSend.mockReset();
    ssmSend.mockResolvedValue({
      Parameter: {
        Value: JSON.stringify({
          agentRuntimeArn: "arn:aws:bedrock:us-west-2:123:agent/intake",
        }),
      },
    });

    libDynamo.__docSend.mockReset();
    libDynamo.__docSend.mockImplementation(async (cmd: unknown) => {
      const c = cmd as { ProjectionExpression?: string };
      if (c.ProjectionExpression === "organization") {
        return { Item: { organization: "acme-corp" } };
      }
      return {};
    });

    agentCoreSend = jest.fn(async () => ({
      $metadata: { httpStatusCode: 200, requestId: "req-hygiene-1" },
      contentType: "text/event-stream",
      response: makeStream([`data: "${AGENT_TEXT}"\n`]),
    }));
    agentCoreModule.BedrockAgentCoreClient.mockImplementation(() => ({
      send: agentCoreSend,
    }));

    fetchMock = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: {} }),
    }));
    (global as unknown as { fetch: unknown }).fetch = fetchMock;
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
    infoSpy.mockRestore();
    debugSpy.mockRestore();
  });

  it("does not log message text, metadata or the streamed response on the streaming path", async () => {
    await handler(makeEvent());

    // The conversation content still reached the agent and the user.
    expect(agentCoreSend).toHaveBeenCalledTimes(1);
    const publishedBodies = fetchMock.mock.calls
      .map((c) => String((c[1] as { body?: string }).body))
      .join("\n");
    expect(publishedBodies).toContain(AGENT_TEXT);

    expectNoCanaries();
  });

  it("does not log the response on the non-streaming path", async () => {
    agentCoreSend.mockResolvedValue({
      $metadata: { httpStatusCode: 200, requestId: "req-hygiene-2" },
      contentType: "application/json",
      response: {
        transformToByteArray: async () =>
          Buffer.from(JSON.stringify({ response: AGENT_TEXT })),
      },
    });

    await handler(makeEvent());

    expectNoCanaries();
  });

  it("logs ids, sizes and the outcome for a successful turn", async () => {
    await handler(makeEvent());

    const logged = everythingLogged();
    expect(logged).toContain("proj-hygiene-1");
    expect(logged).toContain("agent-hygiene-1");
    expect(logged).toContain("msg-hygiene-1");
    expect(logged).toContain("req-hygiene-1");
    expect(logged).toContain("responseChars");
    expect(logged).toContain('"outcome":"responded"');
  });

  it("does not log an AgentCore error message, and logs the error name and ids instead", async () => {
    const err = new Error(`model said: ${ERROR_TEXT} ${USER_TEXT}`);
    err.name = "ThrottlingException";
    agentCoreSend.mockRejectedValue(err);

    await handler(makeEvent());

    expectNoCanaries();
    const logged = everythingLogged();
    expect(logged).toContain("ThrottlingException");
    expect(logged).toContain("msg-hygiene-1");
    expect(logged).toContain('"outcome":"error"');
  });

  it("does not log the SSM config failure message", async () => {
    const ssmSend = (
      ssmModule.SSMClient.mock.results[0]?.value as { send: jest.Mock }
    ).send;
    const err = new Error(`config broke ${ERROR_TEXT}`);
    err.name = "ParameterNotFound";
    ssmSend.mockRejectedValue(err);

    await handler(makeEvent());

    expectNoCanaries();
    expect(everythingLogged()).toContain("ParameterNotFound");
  });

  it("does not log AppSync error bodies that echo the published message", async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({
        errors: [
          {
            errorType: "MappingTemplate",
            message: `bad input: ${AGENT_TEXT} ${USER_TEXT}`,
          },
        ],
      }),
    });

    await handler(makeEvent());

    expectNoCanaries();
    expect(everythingLogged()).toContain("MappingTemplate");
  });

  it("does not log content when the project organisation is missing", async () => {
    libDynamo.__docSend.mockImplementation(async (cmd: unknown) => {
      const c = cmd as { ProjectionExpression?: string };
      if (c.ProjectionExpression === "organization") return { Item: {} };
      return {};
    });

    await handler(makeEvent());

    expect(agentCoreSend).not.toHaveBeenCalled();
    expectNoCanaries();
    expect(everythingLogged()).toContain('"outcome":"missing-project-org"');
  });
});
