/**
 * CIT-780: two GA events that share one EventBridge `time` (one-second
 * resolution) must both take effect, an older event must never overwrite a
 * newer state, and a replay must change nothing.
 *
 * The agents table is modelled by a small in-memory fake that parses and
 * evaluates the ConditionExpression on registryRecordUpdatedAt that the code
 * sends, so the tests check what the
 * row ends up holding, not just which commands were sent.
 */

process.env.AGENT_CONFIG_TABLE = "test-agents-table";
process.env.TOOLS_CONFIG_TABLE = "test-tools-table";
process.env.REGISTRY_ID = "test-registry-id";
process.env.DLQ_URL = "https://sqs.us-east-1.amazonaws.com/123456789/test-dlq";

import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBDocumentClient,
  UpdateCommand,
  GetCommand,
  PutCommand,
} from "@aws-sdk/lib-dynamodb";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import type { RegistryRecord } from "../../services/registry-service";

const mockGetResource = jest.fn();
jest.mock("../../services/registry-service", () => {
  const actual = jest.requireActual("../../services/registry-service");
  return {
    ...actual,
    RegistryService: jest.fn().mockImplementation(() => ({
      getResource: mockGetResource,
    })),
  };
});

import {
  handler,
  staleGaEventReason,
  syncNameKeyedRow,
  writeProjectionRow,
} from "../registry-sync";
import type { RegistryEvent } from "../registry-sync";

const ddbMock = mockClient(DynamoDBDocumentClient);
const sqsMock = mockClient(SQSClient);
const cwMock = mockClient(CloudWatchClient);

const RECORD_ID = "RecSameSec001";
const NAME_KEY = "SameSecAgent";
const SAME_SECOND = "2026-01-01T00:00:03Z";

function makeGaEvent(state: string, time: string): RegistryEvent {
  return {
    version: "0",
    id: `evt-${state}-${time}`,
    "detail-type": `Registry Record State changed to ${state}`,
    source: "aws.agent-registry",
    account: "123456789012",
    time,
    region: "us-west-2",
    resources: [],
    detail: { registryRecordId: RECORD_ID, registryId: "RegTest000001" },
  } as unknown as RegistryEvent;
}

const COMPLETE_CONFIG = {
  name: "SameSecAgent",
  description: "A complete agent config",
  schema: { type: "object", properties: {} },
};

function record(status: string, updatedAt: string): RegistryRecord {
  return {
    recordId: RECORD_ID,
    name: "SameSecAgent",
    description: `agent in ${status}`,
    status,
    customDescriptorContent: JSON.stringify({
      categories: ["worker"],
      icon: "",
      state: status,
      config: COMPLETE_CONFIG,
    }),
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    updatedAt: new Date(updatedAt),
  } as RegistryRecord;
}

// The registry's record in its two versions: submitted, then approved.
const PENDING = record("PENDING_APPROVAL", "2026-01-01T00:00:01.100Z");
const APPROVED = record("APPROVED", "2026-01-01T00:00:02.200Z");

interface FakeRow {
  createdBy?: string;
  projectionVersion?: number;
  registryStatus?: string;
  lastRegistryEventAt?: string;
  registryRecordUpdatedAt?: string;
}

/**
 * Evaluates the version clause of the ConditionExpression the code sends,
 * `attribute_not_exists(#x) OR #x <op> :x`, against the version the row holds.
 * The clause is parsed from the sent expression and the matched operator is
 * applied, so a changed operator or a dropped clause changes the outcome.
 * Throws the conditional-check error when the clause is false.
 */
function enforceVersionCondition(
  input: {
    ConditionExpression?: string;
    ExpressionAttributeNames?: Record<string, string>;
    ExpressionAttributeValues?: Record<string, unknown>;
  },
  held: string | undefined,
): void {
  const cond = input.ConditionExpression;
  if (!cond) return;
  const names = input.ExpressionAttributeNames ?? {};
  const aliases = Object.entries(names)
    .filter(([, n]) => n === "registryRecordUpdatedAt")
    .map(([alias]) => alias);
  const mentioned =
    cond.includes("registryRecordUpdatedAt") ||
    aliases.some((alias) => cond.includes(alias));
  if (!mentioned) return;
  const m = /attribute_not_exists\((#\w+)\) OR \1 (<=|<|>=|>) (:\w+)/.exec(
    cond,
  );
  if (!m || names[m[1]] !== "registryRecordUpdatedAt") {
    throw new Error(`unrecognised version condition: ${cond}`);
  }
  const [, , op, valueKey] = m;
  const sent = input.ExpressionAttributeValues?.[valueKey] as string;
  if (held === undefined) return; // attribute_not_exists(...) is true
  const ok =
    op === "<="
      ? held <= sent
      : op === "<"
        ? held < sent
        : op === ">="
          ? held >= sent
          : held > sent;
  if (!ok) {
    const err = new Error("The conditional request failed");
    err.name = "ConditionalCheckFailedException";
    throw err;
  }
}

/** In-memory agents row for RECORD_ID; `writes` counts applied updates. */
function installFakeRow(
  initial: FakeRow | null,
  opts: {
    staleGuardReads?: number;
    nameRow?: FakeRow | null;
    /** Holds the first Get of the name-keyed row until released. */
    nameGetGate?: Promise<void>;
  } = {},
): {
  row: () => FakeRow | null;
  nameRow: () => FakeRow | null;
  writes: () => number;
  nameWrites: () => number;
} {
  let row: FakeRow | null = initial ? { ...initial } : null;
  // The name-keyed row the dispatch gate reads; it mirrors the same record.
  let nameRow: FakeRow | null =
    opts.nameRow === undefined
      ? { registryStatus: "NONE" }
      : opts.nameRow
        ? { ...opts.nameRow }
        : null;
  let writes = 0;
  let nameWrites = 0;
  let nameGetGate = opts.nameGetGate;
  let staleGuardReads = opts.staleGuardReads ?? 0;
  ddbMock.on(GetCommand).callsFake(async (input) => {
    if (input.Key?.agentId === NAME_KEY) {
      // The read returns the row as it was when the read was issued; a held
      // read is therefore stale by the time it is released.
      const snapshot = nameRow ? { ...nameRow } : null;
      if (nameGetGate) {
        const gate = nameGetGate;
        nameGetGate = undefined;
        await gate;
      }
      return snapshot
        ? {
            Item: {
              agentId: NAME_KEY,
              registryRecordId: RECORD_ID,
              ...snapshot,
            },
          }
        : {};
    }
    if (input.Key?.agentId !== RECORD_ID) return {};
    // The stale-event guard reads lastRegistryEventAt; a stale read models
    // another invocation's write landing after this read.
    if (
      staleGuardReads > 0 &&
      String(input.ProjectionExpression).includes("lastRegistryEventAt")
    ) {
      staleGuardReads--;
      return { Item: { agentId: RECORD_ID } };
    }
    return row ? { Item: { agentId: RECORD_ID, ...row } } : {};
  });
  ddbMock.on(PutCommand).resolves({});
  ddbMock.on(UpdateCommand).callsFake((input) => {
    const v = input.ExpressionAttributeValues ?? {};
    if (input.Key?.agentId === NAME_KEY) {
      const nameRruKey = Object.keys(v).find((k) =>
        k.toLowerCase().endsWith("registryrecordupdatedat"),
      );
      const nameRru = nameRruKey ? (v[nameRruKey] as string) : undefined;
      enforceVersionCondition(input, nameRow?.registryRecordUpdatedAt);
      const nextName: FakeRow = { ...(nameRow ?? {}) };
      if (v[":registryStatus"] !== undefined)
        nextName.registryStatus = v[":registryStatus"] as string;
      if (nameRru) nextName.registryRecordUpdatedAt = nameRru;
      nameRow = nextName;
      nameWrites++;
      return {};
    }
    if (input.Key?.agentId !== RECORD_ID) return {};
    enforceVersionCondition(input, row?.registryRecordUpdatedAt);
    const next: FakeRow = { ...(row ?? {}) };
    for (const [k, val] of Object.entries(v)) {
      const lk = k.toLowerCase();
      if (lk.endsWith("registrystatus")) next.registryStatus = val as string;
      if (lk.endsWith("lastregistryeventat"))
        next.lastRegistryEventAt = val as string;
      if (lk.endsWith("registryrecordupdatedat"))
        next.registryRecordUpdatedAt = val as string;
    }
    row = next;
    writes++;
    return {};
  });
  return {
    row: () => row,
    nameRow: () => nameRow,
    writes: () => writes,
    nameWrites: () => nameWrites,
  };
}

beforeEach(() => {
  ddbMock.reset();
  sqsMock.reset();
  cwMock.reset();
  mockGetResource.mockReset();
  sqsMock.on(SendMessageCommand).resolves({});
  cwMock.on(PutMetricDataCommand).resolves({});
  jest.spyOn(console, "log").mockImplementation();
  jest.spyOn(console, "warn").mockImplementation();
  jest.spyOn(console, "error").mockImplementation();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("CIT-780 same-second GA events", () => {
  test("the Approved event is applied after a Pending event of the same second hydrated a pending record", async () => {
    const fake = installFakeRow(null);

    // Pending event: the approval had not landed when it hydrated.
    mockGetResource.mockResolvedValueOnce(PENDING);
    await handler(makeGaEvent("Pending Approval", SAME_SECOND));
    expect(fake.row()?.registryStatus).toBe("PENDING_APPROVAL");

    // Approved event, same `time`: used to be skipped as stale.
    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", SAME_SECOND));

    expect(fake.row()?.registryStatus).toBe("APPROVED");
  });

  test("the Approved event of the same second applied first is not undone by the Pending event", async () => {
    const fake = installFakeRow(null);

    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", SAME_SECOND));
    // The Pending event is processed late; hydration is live, so it sees APPROVED.
    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Pending Approval", SAME_SECOND));

    expect(fake.row()?.registryStatus).toBe("APPROVED");
  });

  test("a Pending write that hydrated before the approval cannot overwrite the approved row, even when the guard read was stale", async () => {
    const fake = installFakeRow(
      {
        registryStatus: "APPROVED",
        lastRegistryEventAt: SAME_SECOND,
        registryRecordUpdatedAt: APPROVED.updatedAt!.toISOString(),
      },
      { staleGuardReads: 1 },
    );

    mockGetResource.mockResolvedValueOnce(PENDING);
    await expect(
      handler(makeGaEvent("Pending Approval", SAME_SECOND)),
    ).resolves.toBeUndefined();

    expect(fake.row()?.registryStatus).toBe("APPROVED");
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  test("an event from an older second is ignored after a newer one was applied", async () => {
    const fake = installFakeRow(null);

    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", "2026-01-01T00:00:04Z"));
    const writes = fake.writes();

    mockGetResource.mockResolvedValueOnce(PENDING);
    await handler(makeGaEvent("Pending Approval", "2026-01-01T00:00:03Z"));

    expect(fake.writes()).toBe(writes);
    expect(fake.row()?.registryStatus).toBe("APPROVED");
  });

  test("replaying an applied event writes nothing", async () => {
    const fake = installFakeRow(null);

    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", SAME_SECOND));
    const after = { ...fake.row() };
    const writes = fake.writes();

    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", SAME_SECOND));

    expect(fake.writes()).toBe(writes);
    expect(fake.row()).toEqual(after);
  });

  test("a row stuck behind the registry by the old guard (no record version stored) is repaired by an equal-time event", async () => {
    const fake = installFakeRow({
      registryStatus: "PENDING_APPROVAL",
      lastRegistryEventAt: SAME_SECOND,
    });

    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", SAME_SECOND));

    expect(fake.row()?.registryStatus).toBe("APPROVED");
  });

  test("an equal record version with a different status is applied: the row ends APPROVED", async () => {
    const fake = installFakeRow({
      registryStatus: "PENDING_APPROVAL",
      lastRegistryEventAt: SAME_SECOND,
      registryRecordUpdatedAt: APPROVED.updatedAt!.toISOString(),
    });

    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", SAME_SECOND));

    expect(fake.row()?.registryStatus).toBe("APPROVED");
  });

  test.each([
    ["pending first", ["PENDING", "APPROVED"]],
    ["approved first", ["APPROVED", "PENDING"]],
  ])(
    "every processing order of the two same-second events ends at the registry's state (%s)",
    async (_label, order) => {
      const fake = installFakeRow(null);
      for (const which of order) {
        // Hydration is live: a handler that runs after the approval sees it.
        const seesApproved = order[0] === "APPROVED" || which === "APPROVED";
        mockGetResource.mockResolvedValueOnce(
          seesApproved ? APPROVED : PENDING,
        );
        await handler(
          makeGaEvent(
            which === "APPROVED" ? "Approved" : "Pending Approval",
            SAME_SECOND,
          ),
        );
      }
      expect(fake.row()?.registryStatus).toBe("APPROVED");
    },
  );

  test("an older Pending event that reaches its name-keyed write after the Approved event finished cannot leave the name-keyed row behind", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fake = installFakeRow(null, { nameGetGate: gate });

    // P hydrated before the approval, upserts the id-keyed row, then blocks
    // on its first read of the name-keyed row.
    mockGetResource.mockResolvedValueOnce(PENDING);
    const pending = handler(makeGaEvent("Pending Approval", SAME_SECOND));
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.row()?.registryStatus).toBe("PENDING_APPROVAL");

    // A runs to completion in the meantime.
    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", SAME_SECOND));
    expect(fake.nameRow()?.registryStatus).toBe("APPROVED");

    release();
    await pending;

    expect(fake.row()?.registryStatus).toBe("APPROVED");
    expect(fake.nameRow()?.registryStatus).toBe("APPROVED");
    // A version refusal is not a name-key collision.
    expect(cwMock.commandCalls(PutMetricDataCommand)).toHaveLength(0);
  });

  test("an older Pending event whose name-keyed read already shows the approval skips the name-keyed write", async () => {
    const fake = installFakeRow(null, {
      nameRow: {
        registryStatus: "APPROVED",
        registryRecordUpdatedAt: APPROVED.updatedAt!.toISOString(),
      },
    });

    mockGetResource.mockResolvedValueOnce(PENDING);
    await handler(makeGaEvent("Pending Approval", SAME_SECOND));

    expect(fake.nameWrites()).toBe(0);
    expect(fake.nameRow()?.registryStatus).toBe("APPROVED");
    expect(cwMock.commandCalls(PutMetricDataCommand)).toHaveLength(0);
  });

  test("replaying an applied event leaves the name-keyed row unchanged", async () => {
    const fake = installFakeRow(null);

    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", SAME_SECOND));
    const after = { ...fake.nameRow() };

    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", SAME_SECOND));

    expect(fake.nameRow()).toEqual(after);
    expect(fake.nameRow()?.registryStatus).toBe("APPROVED");
  });

  test("a name-keyed row without a stored record version accepts the next event and then stores it", async () => {
    const fake = installFakeRow(null, {
      nameRow: { registryStatus: "PENDING_APPROVAL" },
    });

    mockGetResource.mockResolvedValueOnce(APPROVED);
    await handler(makeGaEvent("Approved", SAME_SECOND));

    expect(fake.nameRow()?.registryStatus).toBe("APPROVED");
    expect(fake.nameRow()?.registryRecordUpdatedAt).toBe(
      APPROVED.updatedAt!.toISOString(),
    );
  });
});

describe("staleGaEventReason", () => {
  const T = SAME_SECOND;
  const held = APPROVED.updatedAt!.toISOString();

  test("no row: applied", () => {
    expect(staleGaEventReason(T, undefined, APPROVED)).toBeUndefined();
  });

  test("an earlier second than lastRegistryEventAt: skipped", () => {
    expect(
      staleGaEventReason(
        "2026-01-01T00:00:02Z",
        { lastRegistryEventAt: T },
        APPROVED,
      ),
    ).toMatch(/<\s*lastRegistryEventAt/);
  });

  test("the same second with a newer record version: applied", () => {
    expect(
      staleGaEventReason(
        T,
        {
          lastRegistryEventAt: T,
          registryRecordUpdatedAt: PENDING.updatedAt!.toISOString(),
          registryStatus: "PENDING_APPROVAL",
        },
        APPROVED,
      ),
    ).toBeUndefined();
  });

  test("the same second, same version, same status (replay): skipped", () => {
    expect(
      staleGaEventReason(
        T,
        {
          lastRegistryEventAt: T,
          registryRecordUpdatedAt: held,
          registryStatus: "APPROVED",
        },
        APPROVED,
      ),
    ).toMatch(/replays/);
  });

  test("the same second, same version, different status: applied", () => {
    expect(
      staleGaEventReason(
        T,
        {
          lastRegistryEventAt: T,
          registryRecordUpdatedAt: held,
          registryStatus: "PENDING_APPROVAL",
        },
        APPROVED,
      ),
    ).toBeUndefined();
  });

  test("a hydrated record older than the held version: skipped whatever the event time", () => {
    expect(
      staleGaEventReason(
        "2026-01-01T00:00:09Z",
        {
          lastRegistryEventAt: T,
          registryRecordUpdatedAt: held,
          registryStatus: "APPROVED",
        },
        PENDING,
      ),
    ).toMatch(/older than the row's/);
  });

  test("the same second and a row with no stored version: applied", () => {
    expect(
      staleGaEventReason(
        T,
        { lastRegistryEventAt: T, registryStatus: "APPROVED" },
        APPROVED,
      ),
    ).toBeUndefined();
  });
});

describe("CIT-780 ordering condition on each live write path", () => {
  test("a seeder-owned row already at a newer record version is not overwritten by an older hydrated record, and the write carries the condition", async () => {
    const fake = installFakeRow(
      {
        createdBy: "seedConfig",
        projectionVersion: 1,
        registryStatus: "APPROVED",
        lastRegistryEventAt: SAME_SECOND,
        registryRecordUpdatedAt: APPROVED.updatedAt!.toISOString(),
      },
      { staleGuardReads: 1 },
    );

    mockGetResource.mockResolvedValueOnce(PENDING);
    await expect(
      handler(makeGaEvent("Pending Approval", SAME_SECOND)),
    ).resolves.toBeUndefined();

    expect(fake.row()?.registryStatus).toBe("APPROVED");
    expect(fake.row()?.registryRecordUpdatedAt).toBe(
      APPROVED.updatedAt!.toISOString(),
    );
    // The seeder path was taken: its write is the one that names the
    // condition on the record-id-keyed row.
    const seederWrites = ddbMock
      .commandCalls(UpdateCommand)
      .map((c) => c.args[0].input)
      .filter(
        (i) =>
          i.Key?.agentId === RECORD_ID &&
          String(i.UpdateExpression).includes("#registryStatus") &&
          String(i.UpdateExpression).includes("#statusUpdatedAt"),
      );
    expect(seederWrites.length).toBeGreaterThan(0);
    for (const w of seederWrites) {
      expect(w.ConditionExpression).toContain("registryRecordUpdatedAt");
    }
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  test("writeProjectionRow sets the record version and refuses an older one through a ConditionExpression", async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await writeProjectionRow(
      ddbMock as unknown as DynamoDBDocumentClient,
      "test-agents-table",
      "agent",
      RECORD_ID,
      APPROVED,
      SAME_SECOND,
    );

    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toContain("registryRecordUpdatedAt");
    expect(Object.values(input.ExpressionAttributeNames ?? {})).toContain(
      "registryRecordUpdatedAt",
    );
    expect(Object.values(input.ExpressionAttributeValues ?? {})).toContain(
      APPROVED.updatedAt!.toISOString(),
    );
  });

  test("writeProjectionRow sends no ConditionExpression without an event time", async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await writeProjectionRow(
      ddbMock as unknown as DynamoDBDocumentClient,
      "test-agents-table",
      "agent",
      RECORD_ID,
      APPROVED,
    );

    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBeUndefined();
  });

  test("writeProjectionRow sends no ConditionExpression for a record without updatedAt", async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await writeProjectionRow(
      ddbMock as unknown as DynamoDBDocumentClient,
      "test-agents-table",
      "agent",
      RECORD_ID,
      { ...APPROVED, updatedAt: undefined } as unknown as RegistryRecord,
      SAME_SECOND,
    );

    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).toBeUndefined();
  });

  test("syncNameKeyedRow names the record version in the condition of its write", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { agentId: NAME_KEY } });
    ddbMock.on(UpdateCommand).resolves({});

    await syncNameKeyedRow("test-agents-table", RECORD_ID, APPROVED);

    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.Key?.agentId).toBe(NAME_KEY);
    expect(input.ConditionExpression).toContain("registryRecordUpdatedAt");
    expect(Object.values(input.ExpressionAttributeValues ?? {})).toContain(
      APPROVED.updatedAt!.toISOString(),
    );
  });

  test("syncNameKeyedRow sends no version condition for a record without updatedAt", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { agentId: NAME_KEY } });
    ddbMock.on(UpdateCommand).resolves({});

    await syncNameKeyedRow("test-agents-table", RECORD_ID, {
      ...APPROVED,
      updatedAt: undefined,
    });

    const input = ddbMock.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.ConditionExpression).not.toContain("registryRecordUpdatedAt");
  });
});
