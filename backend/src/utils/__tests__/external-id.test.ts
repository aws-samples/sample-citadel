/**
 * Organisation-minted STS external id (confused-deputy guard).
 *
 * Citadel, not the tenant, chooses the external id it presents when assuming a
 * customer's role. One id per organisation, stored as an `EXTERNAL_ID#<org
 * name>` sibling row in the organisations table (same keying as the tag policy
 * rows), minted write-once with a conditional put.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";

type Item = Record<string, unknown>;
const store = new Map<string, Item>();
const sent: Array<{ kind: "Get" | "Put"; key: string }> = [];

async function fakeSend(cmd: unknown): Promise<unknown> {
  // yield so concurrent callers interleave between their read and their write
  await Promise.resolve();
  if (cmd instanceof GetCommand) {
    const key = (cmd.input.Key as { orgId: string }).orgId;
    sent.push({ kind: "Get", key });
    const item = store.get(key);
    return { Item: item ? { ...item } : undefined };
  }
  if (cmd instanceof PutCommand) {
    const item = cmd.input.Item as Item;
    const key = item.orgId as string;
    sent.push({ kind: "Put", key });
    if (
      cmd.input.ConditionExpression === "attribute_not_exists(orgId)" &&
      store.has(key)
    ) {
      const err = new Error("conditional check failed");
      err.name = "ConditionalCheckFailedException";
      throw err;
    }
    store.set(key, { ...item });
    return {};
  }
  throw new Error("unexpected command");
}

jest.spyOn(DynamoDBDocumentClient, "from").mockReturnValue({
  send: (cmd: unknown) => fakeSend(cmd),
} as unknown as DynamoDBDocumentClient);

import {
  EXTERNAL_ID_MINTED_MESSAGE,
  OrgExternalIdError,
  __resetExternalIdCacheForTests,
  orgExternalIdKey,
  rejectClientExternalId,
  resolveHopExternalId,
  resolveOrgExternalId,
} from "../external-id";

const ORG_UUID = "5b0f9a0e-2f6b-4d6e-9d7e-0a3c1f1d9b11";

function seedLiveOrg(name: string): void {
  store.set(`NAME#${name}`, {
    orgId: `NAME#${name}`,
    itemType: "name_reservation",
    name,
    reservedOrgId: ORG_UUID,
  });
  store.set(ORG_UUID, { orgId: ORG_UUID, name });
}

beforeEach(() => {
  process.env.ORGANIZATIONS_TABLE = "orgs-test";
  delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
  store.clear();
  sent.length = 0;
  __resetExternalIdCacheForTests();
  jest.restoreAllMocks();
  jest.spyOn(DynamoDBDocumentClient, "from").mockReturnValue({
    send: (cmd: unknown) => fakeSend(cmd),
  } as unknown as DynamoDBDocumentClient);
});

describe("orgExternalIdKey", () => {
  it("keys the row by organisation NAME, like the tag policy rows", () => {
    expect(orgExternalIdKey("acme")).toBe("EXTERNAL_ID#acme");
  });
});

describe("resolveOrgExternalId", () => {
  it("mints a 192-bit base64url id exactly once and converges under concurrency", async () => {
    seedLiveOrg("acme");

    const ids = await Promise.all(
      Array.from({ length: 6 }, () =>
        resolveOrgExternalId("acme", { mint: true }),
      ),
    );

    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(store.get("EXTERNAL_ID#acme")?.externalId).toBe(ids[0]);
    // the losers really raced: more than one put was attempted
    expect(sent.filter((s) => s.kind === "Put").length).toBeGreaterThan(1);
  });

  it("keeps the first id when a later mint is attempted", async () => {
    seedLiveOrg("acme");
    const first = await resolveOrgExternalId("acme", { mint: true });
    __resetExternalIdCacheForTests();
    const second = await resolveOrgExternalId("acme", { mint: true });
    expect(second).toBe(first);
  });

  it("accepts the organisation UUID and keys the id by the org name", async () => {
    seedLiveOrg("acme");
    const id = await resolveOrgExternalId(ORG_UUID, { mint: true });
    expect(store.get("EXTERNAL_ID#acme")?.externalId).toBe(id);
    expect(store.has(`EXTERNAL_ID#${ORG_UUID}`)).toBe(false);
  });

  it("fails closed when the organisation does not exist, and writes nothing", async () => {
    await expect(
      resolveOrgExternalId("ghost", { mint: true }),
    ).rejects.toBeInstanceOf(OrgExternalIdError);
    expect(sent.some((s) => s.kind === "Put")).toBe(false);
  });

  it("fails closed for a tombstoned organisation name", async () => {
    store.set("NAME#old", {
      orgId: "NAME#old",
      itemType: "name_tombstone",
      name: "old",
    });
    await expect(
      resolveOrgExternalId("old", { mint: true }),
    ).rejects.toBeInstanceOf(OrgExternalIdError);
  });

  it("without mint, throws when no id was issued yet and never writes", async () => {
    seedLiveOrg("acme");
    await expect(resolveOrgExternalId("acme")).rejects.toThrow(
      /has not been issued/,
    );
    expect(sent.some((s) => s.kind === "Put")).toBe(false);
  });

  it("reads an issued id without minting", async () => {
    seedLiveOrg("acme");
    const minted = await resolveOrgExternalId("acme", { mint: true });
    __resetExternalIdCacheForTests();
    sent.length = 0;
    expect(await resolveOrgExternalId("acme")).toBe(minted);
    expect(sent.some((s) => s.kind === "Put")).toBe(false);
  });

  it("caches for 60 s and re-reads after that", async () => {
    seedLiveOrg("acme");
    const t0 = 1_000_000;
    const now = jest.spyOn(Date, "now").mockReturnValue(t0);
    await resolveOrgExternalId("acme", { mint: true });
    sent.length = 0;

    now.mockReturnValue(t0 + 59_000);
    await resolveOrgExternalId("acme");
    expect(sent).toHaveLength(0);

    now.mockReturnValue(t0 + 61_000);
    await resolveOrgExternalId("acme");
    expect(sent.filter((s) => s.kind === "Get").length).toBeGreaterThan(0);
  });

  it("never writes the id to any console stream", async () => {
    seedLiveOrg("acme");
    const spies = [
      jest.spyOn(console, "log").mockImplementation(() => undefined),
      jest.spyOn(console, "info").mockImplementation(() => undefined),
      jest.spyOn(console, "warn").mockImplementation(() => undefined),
      jest.spyOn(console, "error").mockImplementation(() => undefined),
    ];
    const id = await resolveOrgExternalId("acme", { mint: true });
    await resolveOrgExternalId("acme");
    for (const spy of spies) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(id);
    }
  });
});

describe("rejectClientExternalId", () => {
  it("throws the platform-minted message for a non-blank value", () => {
    expect(() => rejectClientExternalId("tenant-chosen")).toThrow(
      EXTERNAL_ID_MINTED_MESSAGE,
    );
    expect(EXTERNAL_ID_MINTED_MESSAGE).toBe(
      "external id is minted by the platform",
    );
  });

  it("ignores absent and blank values", () => {
    expect(() => rejectClientExternalId(undefined)).not.toThrow();
    expect(() => rejectClientExternalId("")).not.toThrow();
    expect(() => rejectClientExternalId("   ")).not.toThrow();
  });

  it("uses the supplied error factory", () => {
    class Custom extends Error {}
    expect(() => rejectClientExternalId("x", (m) => new Custom(m))).toThrow(
      Custom,
    );
  });
});

describe("resolveHopExternalId (legacy rule)", () => {
  let logSpy: jest.SpyInstance;
  beforeEach(() => {
    seedLiveOrg("acme");
    logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  });

  function emfLines(): Array<Record<string, unknown>> {
    return logSpy.mock.calls
      .map((c) => {
        try {
          return JSON.parse(String(c[0])) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .filter((x): x is Record<string, unknown> => !!x && "_aws" in x);
  }

  it("uses the organisation id when the record carries no stored id", async () => {
    const minted = await resolveOrgExternalId("acme", { mint: true });
    const got = await resolveHopExternalId({
      org: "acme",
      hop: "datastore",
    });
    expect(got).toBe(minted);
    expect(emfLines()).toHaveLength(0);
  });

  it("uses the stored legacy id and emits ExternalIdLegacyUsed during a grace period", async () => {
    process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2999-01-01T00:00:00Z";
    const got = await resolveHopExternalId({
      org: "acme",
      hop: "datastore",
      legacyId: "tenant-old-id",
    });
    expect(got).toBe("tenant-old-id");
    const lines = emfLines();
    expect(lines).toHaveLength(1);
    const meta = (
      lines[0]._aws as {
        CloudWatchMetrics: Array<{
          Namespace: string;
          Dimensions: string[][];
          Metrics: Array<{ Name: string }>;
        }>;
      }
    ).CloudWatchMetrics[0];
    expect(meta.Namespace).toBe("Citadel/Authz");
    expect(meta.Metrics[0].Name).toBe("ExternalIdLegacyUsed");
    expect(meta.Dimensions[0]).toContain("Hop");
    expect(lines[0].Hop).toBe("datastore");
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain("tenant-old-id");
  });

  it("still uses the stored id before a future cutoff", async () => {
    process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2999-01-01T00:00:00Z";
    const got = await resolveHopExternalId({
      org: "acme",
      hop: "import-invoke",
      legacyId: "tenant-old-id",
    });
    expect(got).toBe("tenant-old-id");
    expect(emfLines()).toHaveLength(1);
    expect(emfLines()[0].Hop).toBe("import-invoke");
  });

  it("refuses a stored id after the cutoff and points to re-attestation", async () => {
    process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2000-01-01T00:00:00Z";
    await expect(
      resolveHopExternalId({
        org: "acme",
        hop: "datastore",
        legacyId: "tenant-old-id",
      }),
    ).rejects.toThrow(/re-attest/i);
    expect(emfLines()).toHaveLength(0);
  });

  it("the cutoff does not affect records without a stored id", async () => {
    process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2000-01-01T00:00:00Z";
    const minted = await resolveOrgExternalId("acme", { mint: true });
    expect(await resolveHopExternalId({ org: "acme", hop: "datastore" })).toBe(
      minted,
    );
  });

  it.each(["import-discover", "import-describe", "import-propose"] as const)(
    "the %s hop has no stored id: it presents the organisation's id after the cutoff and emits no legacy metric",
    async (hop) => {
      process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2000-01-01T00:00:00Z";
      const minted = await resolveOrgExternalId("acme", { mint: true });
      expect(await resolveHopExternalId({ org: "acme", hop })).toBe(minted);
      expect(emfLines()).toHaveLength(0);
    },
  );

  it("a legacy id on a discovery hop is counted under its own Hop dimension", async () => {
    process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2999-01-01T00:00:00Z";
    await resolveHopExternalId({
      org: "acme",
      hop: "import-describe",
      legacyId: "tenant-old-id",
    });
    expect(emfLines()[0].Hop).toBe("import-describe");
  });

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", "   "],
  ])(
    "refuses a stored id when the cutoff is %s (refused by default) and emits no metric",
    async (_label, value) => {
      if (value === undefined) delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
      else process.env.EXTERNAL_ID_LEGACY_CUTOFF = value;
      const warn = jest
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      await expect(
        resolveHopExternalId({
          org: "acme",
          hop: "datastore",
          legacyId: "tenant-old-id",
        }),
      ).rejects.toThrow(OrgExternalIdError);
      expect(emfLines()).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it("refuses a stored id when the cutoff is unparseable, and warns once naming the variable", async () => {
    process.env.EXTERNAL_ID_LEGACY_CUTOFF = "next tuesday";
    const warn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);
    await expect(
      resolveHopExternalId({
        org: "acme",
        hop: "datastore",
        legacyId: "tenant-old-id",
      }),
    ).rejects.toThrow(/re-attest/i);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(
      "EXTERNAL_ID_LEGACY_CUTOFF",
    );
    expect(emfLines()).toHaveLength(0);
  });

  it("a record without a stored id is unaffected by an unset or unparseable cutoff", async () => {
    const minted = await resolveOrgExternalId("acme", { mint: true });
    expect(await resolveHopExternalId({ org: "acme", hop: "datastore" })).toBe(
      minted,
    );
    process.env.EXTERNAL_ID_LEGACY_CUTOFF = "next tuesday";
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await resolveHopExternalId({ org: "acme", hop: "datastore" })).toBe(
      minted,
    );
  });

  it("allows the stored id again at the boundary instant minus one and refuses at it (grace period end)", async () => {
    const at = Date.parse("2027-03-01T00:00:00Z");
    process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2027-03-01T00:00:00Z";
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(at - 1);
    await expect(
      resolveHopExternalId({
        org: "acme",
        hop: "datastore",
        legacyId: "tenant-old-id",
      }),
    ).resolves.toBe("tenant-old-id");
    now.mockReturnValue(at);
    await expect(
      resolveHopExternalId({
        org: "acme",
        hop: "datastore",
        legacyId: "tenant-old-id",
      }),
    ).rejects.toThrow(OrgExternalIdError);
  });

  it("fails closed when there is no stored id and the organisation is unknown", async () => {
    await expect(
      resolveHopExternalId({ org: "ghost", hop: "datastore" }),
    ).rejects.toBeInstanceOf(OrgExternalIdError);
  });
});
