/**
 * CIT-489: migrate-datastore-roles.ts covers every AWS datastore type, counts
 * the roles it would narrow per type, and runs a read-only ownership check
 * (the adapter preflight) on the types whose resource tags it does not write.
 *
 * No test makes an AWS call: the DynamoDB scan, IAM and PolicyManager are
 * fakes, and the adapters' `preflight` is stubbed.
 */
import * as fs from "fs";
import * as path from "path";
import { runMigration, MIGRATED_TYPES } from "../migrate-datastore-roles";
import { getAdapter } from "../../src/lambda/adapters/registry";
import { ResourceOwnershipError } from "../../src/lambda/adapters/resource-ownership";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const ORG = "org-acme";

type Doc = { Statement: Array<{ Action: string[]; Resource: string[] }> };

function fakeDdb(rows: Record<string, unknown>[]) {
  const inputs: Array<Record<string, unknown>> = [];
  let calls = 0;
  return {
    inputs,
    send: async (command: {
      constructor: { name: string };
      input?: Record<string, unknown>;
    }) => {
      if (command.constructor.name !== "ScanCommand") {
        throw new Error(`Unexpected DDB command: ${command.constructor.name}`);
      }
      inputs.push(command.input ?? {});
      return { Items: calls++ === 0 ? rows : [], LastEvaluatedKey: undefined };
    },
  };
}

function fakeIam(policies: Record<string, Doc>) {
  const writes: string[] = [];
  return {
    writes,
    send: async (command: {
      constructor: { name: string };
      input?: Record<string, unknown>;
    }) => {
      const name = command.constructor.name;
      const roleName = command.input?.RoleName as string;
      if (name === "GetRolePolicyCommand") {
        const doc = policies[roleName];
        if (!doc) {
          const err = new Error("NoSuchEntity") as Error & { name: string };
          err.name = "NoSuchEntityException";
          throw err;
        }
        return { PolicyDocument: encodeURIComponent(JSON.stringify(doc)) };
      }
      if (name === "GetRoleCommand") return { Role: { RoleName: roleName } };
      if (name === "ListRoleTagsCommand") {
        return {
          Tags: [
            { Key: "citadel:orgId", Value: ORG },
            {
              Key: "citadel:dataStoreId",
              Value: roleName.replace("citadel-ds-", ""),
            },
          ],
        };
      }
      writes.push(name);
      return {};
    },
  };
}

function fakePm() {
  return { ensureRole: jest.fn(async () => undefined) };
}

function deps(
  ddb: ReturnType<typeof fakeDdb>,
  iam: ReturnType<typeof fakeIam>,
  pm: ReturnType<typeof fakePm>,
) {
  const unexpected = {
    send: async () => {
      throw new Error("a resource tag API was called");
    },
  };
  return {
    ddb: ddb as never,
    iam: iam as never,
    dynamodbResource: unexpected as never,
    rds: unexpected as never,
    oss: unexpected as never,
    pm: pm as never,
    accountId: ACCOUNT,
    region: REGION,
  };
}

const NEPTUNE_CLUSTER = "tenant-graph";
const NEPTUNE_ARN = `arn:aws:rds:${REGION}:${ACCOUNT}:cluster:${NEPTUNE_CLUSTER}`;

function neptuneRow(overrides: Record<string, unknown> = {}) {
  return {
    dataStoreId: "ds-nep-1",
    type: "NEPTUNE",
    status: "CONNECTED",
    orgId: ORG,
    config: JSON.stringify({ dbClusterIdentifier: NEPTUNE_CLUSTER }),
    ...overrides,
  };
}

const WIDE_NEPTUNE: Doc = {
  Statement: [
    {
      Action: ["rds:DescribeDBClusters"],
      Resource: [`arn:aws:rds:${REGION}:${ACCOUNT}:cluster:*`],
    },
  ],
};

afterEach(() => {
  jest.restoreAllMocks();
});

describe("MIGRATED_TYPES covers every AWS datastore type (CIT-489)", () => {
  const registry = fs.readFileSync(
    path.resolve(__dirname, "../../src/lambda/adapters/registry.ts"),
    "utf-8",
  );
  const registered = Array.from(
    registry.matchAll(/^\s{2}([A-Z][A-Z0-9_]+):\s*new\s/gm),
    (m) => m[1],
  );

  it("finds the registered types", () => {
    expect(registered.length).toBeGreaterThanOrEqual(26);
  });

  it.each(
    registered.filter(
      (t) => getAdapter(t).spec.provider === "Amazon Web Services",
    ),
  )("%s is migrated", (type) => {
    expect(MIGRATED_TYPES.has(type)).toBe(true);
  });

  it.each(
    registered.filter(
      (t) => getAdapter(t).spec.provider !== "Amazon Web Services",
    ),
  )("%s (not AWS) is not migrated", (type) => {
    expect(MIGRATED_TYPES.has(type)).toBe(false);
  });

  it("asks the scan for the new types", async () => {
    const ddb = fakeDdb([]);
    await runMigration("t", false, undefined, deps(ddb, fakeIam({}), fakePm()));
    const values = Object.values(
      ddb.inputs[0].ExpressionAttributeValues as Record<string, string>,
    );
    expect(values).toEqual(
      expect.arrayContaining(["NEPTUNE", "AURORA_POSTGRESQL", "OPENSEARCH"]),
    );
  });
});

describe("a type added by CIT-489 (NEPTUNE)", () => {
  const ROLE = "citadel-ds-ds-nep-1";

  it("narrows a wide policy that holds no wildcard resource or Delete action", async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(getAdapter("NEPTUNE"), "preflight").mockResolvedValue(undefined);
    const pm = fakePm();
    const summary = await runMigration(
      "t",
      true,
      undefined,
      deps(fakeDdb([neptuneRow()]), fakeIam({ [ROLE]: WIDE_NEPTUNE }), pm),
    );

    expect(summary.policyChanged).toBe(1);
    expect(pm.ensureRole).toHaveBeenCalledWith(
      "ds-nep-1",
      [{ actions: ["rds:DescribeDBClusters"], resources: [NEPTUNE_ARN] }],
      ACCOUNT,
      "datastore",
    );
  });

  it("is read-only in dry-run and counts the roles per type", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(getAdapter("NEPTUNE"), "preflight").mockResolvedValue(undefined);
    const pm = fakePm();
    const iam = fakeIam({ [ROLE]: WIDE_NEPTUNE });
    const summary = await runMigration(
      "t",
      false,
      undefined,
      deps(fakeDdb([neptuneRow()]), iam, pm),
    );

    expect(pm.ensureRole).not.toHaveBeenCalled();
    expect(iam.writes).toEqual([]);
    expect(summary.byType.NEPTUNE).toEqual({ total: 1, policyChanged: 1 });
    expect(log.mock.calls.map((c) => c[0]).join("\n")).toContain(
      "NEPTUNE: 1 of 1",
    );
  });

  it("leaves an already narrowed policy alone", async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(getAdapter("NEPTUNE"), "preflight").mockResolvedValue(undefined);
    const pm = fakePm();
    const narrowed: Doc = {
      Statement: [
        { Action: ["rds:DescribeDBClusters"], Resource: [NEPTUNE_ARN] },
      ],
    };
    const summary = await runMigration(
      "t",
      true,
      undefined,
      deps(fakeDdb([neptuneRow()]), fakeIam({ [ROLE]: narrowed }), pm),
    );

    expect(summary.policyAlreadyClean).toBe(1);
    expect(summary.policyChanged).toBe(0);
    expect(pm.ensureRole).not.toHaveBeenCalled();
  });

  it("runs the adapter preflight as the resolver does on connect", async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    const preflight = jest
      .spyOn(getAdapter("NEPTUNE"), "preflight")
      .mockResolvedValue(undefined);
    await runMigration(
      "t",
      false,
      undefined,
      deps(
        fakeDdb([neptuneRow()]),
        fakeIam({ [ROLE]: WIDE_NEPTUNE }),
        fakePm(),
      ),
    );

    expect(preflight).toHaveBeenCalledWith(
      expect.objectContaining({
        dbClusterIdentifier: NEPTUNE_CLUSTER,
        dataStoreId: "ds-nep-1",
        orgId: ORG,
      }),
      {
        dataStoreId: "ds-nep-1",
        orgId: ORG,
        provisionMode: "CONNECT_EXISTING",
        accountId: ACCOUNT,
        region: REGION,
      },
    );
  });

  it("reports a datastore the preflight refuses as would fail closed, without writing a tag", async () => {
    const log = jest.spyOn(console, "log").mockImplementation(() => {});
    jest
      .spyOn(getAdapter("NEPTUNE"), "preflight")
      .mockRejectedValue(new ResourceOwnershipError("resource"));
    const iam = fakeIam({ [ROLE]: WIDE_NEPTUNE });
    const summary = await runMigration(
      "t",
      true,
      undefined,
      deps(fakeDdb([neptuneRow()]), iam, fakePm()),
    );

    expect(summary.preflightRefused).toBe(1);
    expect(summary.errors).toBe(0);
    expect(iam.writes).not.toContain("TagRoleCommand");
    const out = log.mock.calls.map((c) => c[0]).join("\n");
    expect(out).toContain("WOULD FAIL CLOSED");
    expect(out).not.toContain(ORG);
  });

  it("skips the check, not the migration, when the row has no orgId", async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    const preflight = jest.spyOn(getAdapter("NEPTUNE"), "preflight");
    const summary = await runMigration(
      "t",
      false,
      undefined,
      deps(
        fakeDdb([neptuneRow({ orgId: undefined })]),
        fakeIam({ [ROLE]: WIDE_NEPTUNE }),
        fakePm(),
      ),
    );

    expect(preflight).not.toHaveBeenCalled();
    expect(summary.preflightRefused).toBe(0);
    expect(summary.policyChanged).toBe(1);
  });

  it("does not rewrite the role when no connect grant can be built", async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(getAdapter("NEPTUNE"), "preflight").mockResolvedValue(undefined);
    const pm = fakePm();
    const summary = await runMigration(
      "t",
      true,
      undefined,
      deps(
        fakeDdb([neptuneRow({ config: JSON.stringify({}) })]),
        fakeIam({ [ROLE]: WIDE_NEPTUNE }),
        pm,
      ),
    );

    expect(pm.ensureRole).not.toHaveBeenCalled();
    expect(summary.skipped).toBe(1);
    expect(summary.policyChanged).toBe(0);
  });
});

describe("OPENSEARCH: the preflight resolves the id the grant is built from", () => {
  it("builds the connect grant from the id the preflight recorded", async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest
      .spyOn(getAdapter("OPENSEARCH"), "preflight")
      .mockImplementation(async (config) => {
        config.collectionId = "abc123def456";
      });
    const pm = fakePm();
    const row = {
      dataStoreId: "ds-os-1",
      type: "OPENSEARCH",
      status: "CONNECTED",
      orgId: ORG,
      config: JSON.stringify({ collectionName: "tenant-search" }),
    };
    const wide: Doc = {
      Statement: [
        {
          Action: ["aoss:BatchGetCollection"],
          Resource: [`arn:aws:aoss:${REGION}:${ACCOUNT}:collection/*`],
        },
      ],
    };
    await runMigration(
      "t",
      true,
      undefined,
      deps(fakeDdb([row]), fakeIam({ "citadel-ds-ds-os-1": wide }), pm),
    );

    expect(pm.ensureRole).toHaveBeenCalledWith(
      "ds-os-1",
      [
        {
          actions: ["aoss:BatchGetCollection"],
          resources: [
            `arn:aws:aoss:${REGION}:${ACCOUNT}:collection/abc123def456`,
          ],
        },
      ],
      ACCOUNT,
      "datastore",
    );
  });
});

describe("types the script tags itself", () => {
  it("does not run the read-only ownership check on DYNAMODB", async () => {
    jest.spyOn(console, "log").mockImplementation(() => {});
    const preflight = jest.spyOn(getAdapter("DYNAMODB"), "preflight");
    const row = {
      dataStoreId: "ds-ddb-1",
      type: "DYNAMODB",
      status: "CONNECTED",
      orgId: ORG,
      config: JSON.stringify({ tableName: "orders" }),
    };
    const tableArn = `arn:aws:dynamodb:${REGION}:${ACCOUNT}:table/orders`;
    const doc: Doc = {
      Statement: [
        {
          Action: ["dynamodb:DescribeTable"],
          Resource: [tableArn],
        },
      ],
    };
    const dynamodbResource = {
      send: async () => ({
        Tags: [
          { Key: "citadel:dataStoreId", Value: "ds-ddb-1" },
          { Key: "citadel:orgId", Value: ORG },
        ],
      }),
    };
    await runMigration("t", false, undefined, {
      ...deps(
        fakeDdb([row]),
        fakeIam({ "citadel-ds-ds-ddb-1": doc }),
        fakePm(),
      ),
      dynamodbResource: dynamodbResource as never,
    });

    expect(preflight).not.toHaveBeenCalled();
  });
});
