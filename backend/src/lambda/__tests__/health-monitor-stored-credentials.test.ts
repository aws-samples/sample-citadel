/**
 * CIT-572: the health monitor probes credential-backed data stores (Snowflake,
 * Databricks) with the credentials stored in Secrets Manager.
 *
 * Their specs declare BASIC_AUTH / BEARER_TOKEN, so no scoped IAM role exists
 * for them. Before this change the monitor always handed testConnection the
 * scoped-role credentials (undefined here), the adapter threw for missing
 * credentials, and a store that connected at creation flipped to ERROR on the
 * next 15-minute run.
 */
import {
  STSClient,
  GetCallerIdentityCommand,
  AssumeRoleCommand,
} from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { processHealthChecks } from "../health-monitor";
import { isScopedCredentials } from "../adapters/credential-guard";

const stsMock = mockClient(STSClient);

const SECRET_ARN = "arn:aws:secretsmanager:us-west-2:123456789012:secret:s";
const STORED = { username: "svc-user", password: "pw-123" };

function makeStore(overrides: Record<string, unknown> = {}) {
  return {
    dataStoreId: "ds-snow-1",
    orgId: "org-test",
    type: "SNOWFLAKE",
    status: "CONNECTED",
    config: JSON.stringify({ accountIdentifier: "acct" }),
    secretArn: SECRET_ARN,
    ...overrides,
  };
}

function makeAdapter(method: string) {
  const testConnection = jest
    .fn<
      Promise<{ success: boolean; message: string }>,
      [Record<string, unknown>, Record<string, unknown> | undefined]
    >()
    .mockResolvedValue({ success: true, message: "OK" });
  return {
    spec: { authentication: { method } },
    testConnection,
  };
}

let savedAwsRegion: string | undefined;

beforeEach(() => {
  savedAwsRegion = process.env.AWS_REGION;
  process.env.AWS_REGION = "us-west-2";
  stsMock.reset();
  stsMock.on(GetCallerIdentityCommand).resolves({ Account: "123456789012" });
  stsMock.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAIOSFODNN7EXAMPLE",
      SecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      SessionToken: "FwoGZXIvYXdzE...",
      Expiration: new Date("2099-01-01"),
    },
  });
});

afterEach(() => {
  if (savedAwsRegion !== undefined) process.env.AWS_REGION = savedAwsRegion;
  else delete process.env.AWS_REGION;
});

describe.each(["BASIC_AUTH", "BEARER_TOKEN"])(
  "health monitor with a %s adapter (CIT-572)",
  (method) => {
    test("probes with the credentials read from the stored secret", async () => {
      const adapter = makeAdapter(method);
      const getStoredCredentials = jest.fn().mockResolvedValue(STORED);
      const update = jest.fn().mockResolvedValue(undefined);

      const [result] = await processHealthChecks(
        [makeStore()],
        () => adapter,
        update,
        10,
        getStoredCredentials,
      );

      expect(getStoredCredentials).toHaveBeenCalledWith(
        expect.objectContaining({ secretArn: SECRET_ARN }),
      );
      expect(adapter.testConnection).toHaveBeenCalledTimes(1);
      expect(adapter.testConnection.mock.calls[0][1]).toEqual(STORED);
      expect(result.newStatus).toBe("CONNECTED");
    });

    test("does not try to assume a scoped role that does not exist", async () => {
      const adapter = makeAdapter(method);
      await processHealthChecks(
        [makeStore()],
        () => adapter,
        jest.fn().mockResolvedValue(undefined),
        10,
        jest.fn().mockResolvedValue(STORED),
      );

      expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(0);
      expect(isScopedCredentials(adapter.testConnection.mock.calls[0][1])).toBe(
        false,
      );
    });

    test("a failed secret read marks the store ERROR with the reason", async () => {
      const adapter = makeAdapter(method);
      const update = jest.fn().mockResolvedValue(undefined);

      const [result] = await processHealthChecks(
        [makeStore()],
        () => adapter,
        update,
        10,
        jest
          .fn()
          .mockRejectedValue(new Error("secret is scheduled for deletion")),
      );

      expect(adapter.testConnection).not.toHaveBeenCalled();
      expect(result.newStatus).toBe("ERROR");
      expect(update).toHaveBeenCalledWith(
        "ds-snow-1",
        "ERROR",
        "secret is scheduled for deletion",
      );
    });

    test("an AccessDenied secret read keeps the current status", async () => {
      const adapter = makeAdapter(method);
      const denied = Object.assign(new Error("not authorized"), {
        name: "AccessDeniedException",
      });

      const [result] = await processHealthChecks(
        [makeStore()],
        () => adapter,
        jest.fn().mockResolvedValue(undefined),
        10,
        jest.fn().mockRejectedValue(denied),
      );

      expect(result.newStatus).toBe("CONNECTED");
    });

    test("a store with no secretArn is probed with no credentials", async () => {
      const adapter = makeAdapter(method);
      const getStoredCredentials = jest.fn().mockResolvedValue(undefined);

      await processHealthChecks(
        [makeStore({ secretArn: undefined })],
        () => adapter,
        jest.fn().mockResolvedValue(undefined),
        10,
        getStoredCredentials,
      );

      expect(adapter.testConnection.mock.calls[0][1]).toBeUndefined();
    });
  },
);

describe("health monitor with an IAM_ROLE adapter (unchanged)", () => {
  test("probes with scoped-role credentials and never reads the stored secret", async () => {
    const adapter = makeAdapter("IAM_ROLE");
    const getStoredCredentials = jest.fn().mockResolvedValue(STORED);

    await processHealthChecks(
      [makeStore({ type: "S3" })],
      () => adapter,
      jest.fn().mockResolvedValue(undefined),
      10,
      getStoredCredentials,
    );

    expect(getStoredCredentials).not.toHaveBeenCalled();
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);
    expect(isScopedCredentials(adapter.testConnection.mock.calls[0][1])).toBe(
      true,
    );
  });

  test("an adapter without a spec keeps the scoped-role path", async () => {
    const testConnection = jest
      .fn()
      .mockResolvedValue({ success: true, message: "OK" });
    await processHealthChecks(
      [makeStore({ type: "S3" })],
      () => ({ testConnection }),
      jest.fn().mockResolvedValue(undefined),
    );
    expect(isScopedCredentials(testConnection.mock.calls[0][1])).toBe(true);
  });
});
