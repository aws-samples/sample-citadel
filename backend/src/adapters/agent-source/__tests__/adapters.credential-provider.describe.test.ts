/**
 * Security regression: the AWS-native adapters' control-plane / management
 * clients (used by discover / describe / healthCheck) must be constructed with
 * the injected cross-account `credentialProvider` — the READ-ONLY credentials
 * assumed from the operator-supplied role — and with NO `credentials` key
 * (default chain, same-account) otherwise. Before this fix only the data-plane
 * invoke clients honoured the provider, so a cross-account describe still ran
 * under the platform identity.
 *
 * Only the SDK client classes are replaced (the real command classes are kept);
 * each fake client rejects on send so the test inspects the constructor config.
 */
const mockSend = jest.fn(async () => {
  throw new Error("stop-after-client-construction");
});

jest.mock("@aws-sdk/client-lambda", () => ({
  ...jest.requireActual("@aws-sdk/client-lambda"),
  LambdaClient: jest.fn(() => ({ send: mockSend })),
}));
jest.mock("@aws-sdk/client-bedrock-agentcore-control", () => ({
  ...jest.requireActual("@aws-sdk/client-bedrock-agentcore-control"),
  BedrockAgentCoreControlClient: jest.fn(() => ({ send: mockSend })),
}));
jest.mock("@aws-sdk/client-bedrock-agent", () => ({
  ...jest.requireActual("@aws-sdk/client-bedrock-agent"),
  BedrockAgentClient: jest.fn(() => ({ send: mockSend })),
}));

import { buildDefaultAgentSourceRegistry } from "../registry-factory";
import type { InvokeCredentials } from "../invoke-support";

const ASSUMED: InvokeCredentials = {
  accessKeyId: "ASIA-DESCRIBE-ASSUMED",
  secretAccessKey: "assumed-describe-secret-NEVER-LOG",
  sessionToken: "assumed-describe-token",
};

const LAMBDA_ARN = "arn:aws:lambda:us-east-1:999988887777:function:imported";
const RUNTIME_ARN =
  "arn:aws:bedrock-agentcore:us-east-1:999988887777:runtime/imported-abc";
const BEDROCK_ARN = "AGENT12345/ALIAS12345";

const clientCtor = (mod: string, name: string): jest.Mock =>
  jest.requireMock(mod)[name] as jest.Mock;
const lambdaCtor = (): jest.Mock =>
  clientCtor("@aws-sdk/client-lambda", "LambdaClient");
const agentCoreControlCtor = (): jest.Mock =>
  clientCtor(
    "@aws-sdk/client-bedrock-agentcore-control",
    "BedrockAgentCoreControlClient",
  );
const bedrockAgentCtor = (): jest.Mock =>
  clientCtor("@aws-sdk/client-bedrock-agent", "BedrockAgentClient");

beforeEach(() => {
  jest.clearAllMocks();
});

const cases: ReadonlyArray<{
  protocol: "LAMBDA_INVOKE" | "AGENTCORE_RUNTIME" | "BEDROCK_AGENT";
  ref: string;
  ctor: () => jest.Mock;
}> = [
  { protocol: "LAMBDA_INVOKE", ref: LAMBDA_ARN, ctor: lambdaCtor },
  {
    protocol: "AGENTCORE_RUNTIME",
    ref: RUNTIME_ARN,
    ctor: agentCoreControlCtor,
  },
  { protocol: "BEDROCK_AGENT", ref: BEDROCK_ARN, ctor: bedrockAgentCtor },
];

describe.each(cases)(
  "$protocol describe() control-plane client credentials",
  ({ protocol, ref, ctor }) => {
    it("is constructed WITH the assumed credentials when a credentialProvider is set", async () => {
      const registry = buildDefaultAgentSourceRegistry({
        credentialProvider: ASSUMED,
      });

      await registry
        .resolve(protocol)
        .describe(ref)
        .catch(() => undefined);

      expect(ctor()).toHaveBeenCalled();
      const cfg = ctor().mock.calls[0][0] as Record<string, unknown>;
      expect(cfg.credentials).toEqual(ASSUMED);
      expect(typeof cfg.region).toBe("string");
    });

    it("is constructed with NO credentials key when no credentialProvider (same-account, unchanged)", async () => {
      const registry = buildDefaultAgentSourceRegistry();

      await registry
        .resolve(protocol)
        .describe(ref)
        .catch(() => undefined);

      expect(ctor()).toHaveBeenCalled();
      const cfg = ctor().mock.calls[0][0] as Record<string, unknown>;
      expect(cfg).not.toHaveProperty("credentials");
      expect(typeof cfg.region).toBe("string");
    });
  },
);
