/**
 * CIT-593: the health monitor probes EXTERNAL_* data stores with the
 * credentials read from the stored secret.
 *
 * An external MongoDB store keeps its connection string only in the secret.
 * Under IAM_ROLE auth the monitor never read the secret, so testConnection saw
 * no connection string and the store flipped to ERROR on the first run.
 */
import net from "net";
import {
  STSClient,
  GetCallerIdentityCommand,
  AssumeRoleCommand,
} from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { processHealthChecks } from "../health-monitor";
import { getAdapter } from "../adapters/registry";
import type { ExternalDatabaseAdapter } from "../adapters/external-adapter";

const stsMock = mockClient(STSClient);

const SECRET_ARN = "arn:aws:secretsmanager:us-west-2:123456789012:secret:ext";
const MONGO_SECRET = {
  connectionString: "mongodb://svc:pw@db.example.com:27017/app",
};

function makeStore(type: string, config: Record<string, unknown>) {
  return {
    dataStoreId: `ds-${type.toLowerCase()}`,
    orgId: "org-test",
    type,
    status: "CONNECTED",
    config: JSON.stringify(config),
    secretArn: SECRET_ARN,
  };
}

let connectSpy: jest.SpyInstance;
let savedAwsRegion: string | undefined;

beforeEach(() => {
  savedAwsRegion = process.env.AWS_REGION;
  process.env.AWS_REGION = "us-west-2";
  stsMock.reset();
  stsMock.on(GetCallerIdentityCommand).resolves({ Account: "123456789012" });
  stsMock.on(AssumeRoleCommand).rejects(new Error("no scoped role"));
  // Every TCP probe succeeds against the pinned public address.
  connectSpy = jest
    .spyOn(net.Socket.prototype, "connect")
    .mockImplementation(function (this: net.Socket) {
      process.nextTick(() => this.emit("connect"));
      return this;
    } as unknown as typeof net.Socket.prototype.connect);
  for (const t of ["EXTERNAL_MONGODB", "EXTERNAL_POSTGRESQL"]) {
    (getAdapter(t) as ExternalDatabaseAdapter)._dnsLookup = async () => [
      "93.184.216.34",
    ];
  }
});

afterEach(() => {
  connectSpy.mockRestore();
  for (const t of ["EXTERNAL_MONGODB", "EXTERNAL_POSTGRESQL"]) {
    (getAdapter(t) as ExternalDatabaseAdapter)._dnsLookup = undefined;
  }
  if (savedAwsRegion !== undefined) process.env.AWS_REGION = savedAwsRegion;
  else delete process.env.AWS_REGION;
});

describe("health monitor with EXTERNAL_* adapters (CIT-593)", () => {
  test("MongoDB: the connection string comes from the stored secret", async () => {
    const getStoredCredentials = jest.fn().mockResolvedValue(MONGO_SECRET);
    const update = jest.fn().mockResolvedValue(undefined);

    const [result] = await processHealthChecks(
      [makeStore("EXTERNAL_MONGODB", {})],
      (store) => getAdapter(store.type),
      update,
      10,
      getStoredCredentials,
    );

    expect(getStoredCredentials).toHaveBeenCalledWith(
      expect.objectContaining({ secretArn: SECRET_ARN }),
    );
    expect(result.newStatus).toBe("CONNECTED");
  });

  test("MongoDB: a missing secret is reported, not probed as healthy", async () => {
    const [result] = await processHealthChecks(
      [makeStore("EXTERNAL_MONGODB", {})],
      (store) => getAdapter(store.type),
      jest.fn().mockResolvedValue(undefined),
      10,
      jest.fn().mockResolvedValue(undefined),
    );

    expect(result.newStatus).toBe("ERROR");
  });

  test("PostgreSQL: reads the stored secret and never assumes a scoped role", async () => {
    const getStoredCredentials = jest
      .fn()
      .mockResolvedValue({ username: "svc", password: "pw" });

    const [result] = await processHealthChecks(
      [
        makeStore("EXTERNAL_POSTGRESQL", {
          host: "db.example.com",
          port: 5432,
        }),
      ],
      (store) => getAdapter(store.type),
      jest.fn().mockResolvedValue(undefined),
      10,
      getStoredCredentials,
    );

    expect(getStoredCredentials).toHaveBeenCalledTimes(1);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(0);
    expect(result.newStatus).toBe("CONNECTED");
  });
});
