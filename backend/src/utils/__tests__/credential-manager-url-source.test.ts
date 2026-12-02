/**
 * storeCredentials must validate and persist the configured server URL only.
 * A URL placed in `credentials` must not mask an unsafe `config` URL at write
 * time, and must not reject a safe `config` URL.
 */

import {
  SecretsManagerClient,
  CreateSecretCommand,
} from "@aws-sdk/client-secrets-manager";
import { SSMClient, PutParameterCommand } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";
import { storeCredentials } from "../credential-manager";

const smMock = mockClient(SecretsManagerClient);
const ssmMock = mockClient(SSMClient);

const ORG = "org-a";
const INTEGRATION = "int-1";
const GOOD_URL = "https://mcp.example.com";
const PRIVATE_URL = "http://169.254.169.254/latest";

beforeEach(() => {
  smMock.reset();
  ssmMock.reset();
  smMock.on(CreateSecretCommand).resolves({
    ARN: "arn:aws:secretsmanager:us-east-1:123456789012:secret:x",
  });
  ssmMock.on(PutParameterCommand).resolves({});
});

describe("storeCredentials - configured URL is the validated URL", () => {
  it("rejects an unsafe config.serverUrl even when credentials.serverUrl is a safe decoy", async () => {
    await expect(
      storeCredentials(
        "MCP_SERVER",
        INTEGRATION,
        ORG,
        { authMethod: "API_KEY", apiKey: "k", serverUrl: GOOD_URL },
        { serverUrl: PRIVATE_URL },
      ),
    ).rejects.toThrow(/Invalid endpoint for serverUrl/);
    expect(smMock.commandCalls(CreateSecretCommand)).toHaveLength(0);
    expect(ssmMock.commandCalls(PutParameterCommand)).toHaveLength(0);
  });

  it("accepts a safe config.serverUrl when credentials.serverUrl is an unsafe decoy, and never persists the decoy", async () => {
    await storeCredentials(
      "MCP_SERVER",
      INTEGRATION,
      ORG,
      { authMethod: "API_KEY", apiKey: "k", serverUrl: PRIVATE_URL },
      { serverUrl: GOOD_URL },
    );
    const secret = smMock.commandCalls(CreateSecretCommand)[0].args[0].input
      .SecretString as string;
    expect(JSON.parse(secret).serverUrl).toBe(GOOD_URL);
    expect(secret).not.toContain("169.254.169.254");
    const ssmValues = ssmMock
      .commandCalls(PutParameterCommand)
      .map((c) => c.args[0].input.Value);
    expect(ssmValues.join(" ")).not.toContain("169.254.169.254");
  });

  it("still validates a URL-typed field that is persisted from credentials (discoveryUrl)", async () => {
    await expect(
      storeCredentials(
        "MCP_SERVER",
        INTEGRATION,
        ORG,
        {
          authMethod: "OAUTH2",
          clientId: "c",
          clientSecret: "s",
          discoveryUrl: PRIVATE_URL,
        },
        { serverUrl: GOOD_URL },
      ),
    ).rejects.toThrow(/Invalid endpoint for discoveryUrl/);
  });
});
