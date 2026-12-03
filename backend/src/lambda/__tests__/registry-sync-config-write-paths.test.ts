/**
 * Config completeness rule on every registry-sync write path (follow-up to
 * PR #784, which covered buildAgentCacheRecord, buildAgentProjectionRow and
 * buildGaMergeFields).
 *
 * Leftovers covered here:
 *  1. handleStatusChanged and syncSeederOwnedRow must not set a row `active`
 *     when its config is one the supervisor cannot build a tool from.
 *  2. writeProjectionRow must not overwrite a non-empty existing config with
 *     "{}" when the record carries no config.
 *  3. A complete config write clears a stale `configStatus: "incomplete"`
 *     (convention: a complete row has no configStatus attribute).
 */

process.env.AGENT_CONFIG_TABLE = "test-agents-table";
process.env.TOOLS_CONFIG_TABLE = "test-tools-table";
process.env.REGISTRY_ID = "test-registry-id";
process.env.DLQ_URL = "https://sqs.us-east-1.amazonaws.com/123456789/test-dlq";

import { mockClient } from "aws-sdk-client-mock";
import {
  DynamoDBDocumentClient,
  GetCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { SQSClient } from "@aws-sdk/client-sqs";
import { CloudWatchClient } from "@aws-sdk/client-cloudwatch";
import type { RegistryRecord } from "../../services/registry-service";

jest.mock("../../services/registry-service", () => {
  const actual = jest.requireActual("../../services/registry-service");
  return {
    ...actual,
    RegistryService: jest.fn().mockImplementation(() => ({
      getResource: jest.fn(),
    })),
  };
});

import {
  handleGaUpsert,
  handleStatusChanged,
  syncSeederOwnedRow,
  writeProjectionRow,
} from "../registry-sync";

const ddbMock = mockClient(DynamoDBDocumentClient);
const sqsMock = mockClient(SQSClient);
const cwMock = mockClient(CloudWatchClient);

const TABLE = "test-agents-table";
const RECORD_ID = "RecCfgPath01";

const COMPLETE_CONFIG = {
  name: "CompleteAgent",
  description: "Does a well-defined job",
  schema: { type: "object", properties: {} },
};
// Has a name and a schema but no description.
const INCOMPLETE_CONFIG = { name: "HalfAgent", schema: {} };

function makeRecord(config: unknown, status = "APPROVED"): RegistryRecord {
  return {
    recordId: RECORD_ID,
    name: "CfgPathAgent",
    description: "Config write path fixture",
    status,
    registryId: "test-registry-id",
    recordType: "CUSTOM",
    createdAt: new Date("2026-09-26T00:00:00Z"),
    updatedAt: new Date("2026-10-01T00:00:00Z"),
    customDescriptorContent: JSON.stringify({
      orgId: "org-1",
      ...(config === undefined ? {} : { config }),
    }),
  };
}

type UpdateInput = {
  UpdateExpression?: string;
  ConditionExpression?: string;
  ExpressionAttributeNames?: Record<string, string>;
  ExpressionAttributeValues?: Record<string, unknown>;
};

function updates(): UpdateInput[] {
  return ddbMock.commandCalls(UpdateCommand).map((c) => c.args[0].input);
}

function incompleteWarns(): unknown[][] {
  return (console.warn as jest.Mock).mock.calls.filter(
    (call) =>
      typeof call[0] === "string" &&
      call[0].includes("incomplete agent config"),
  );
}

function keepConfigLogs(): unknown[][] {
  return (console.warn as jest.Mock).mock.calls.filter(
    (call) =>
      typeof call[0] === "string" &&
      call[0].includes("keeping existing config"),
  );
}

beforeEach(() => {
  ddbMock.reset();
  sqsMock.reset();
  cwMock.reset();
  jest.spyOn(console, "log").mockImplementation();
  jest.spyOn(console, "warn").mockImplementation();
  jest.spyOn(console, "error").mockImplementation();
});

afterEach(() => {
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// (1a) handleStatusChanged
// ---------------------------------------------------------------------------
describe("handleStatusChanged — config completeness", () => {
  test("APPROVED on a row with an incomplete config is written inactive + configStatus incomplete, raw status kept", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { agentId: "a-1", config: INCOMPLETE_CONFIG, state: "maintenance" },
    });
    ddbMock.on(UpdateCommand).resolves({});

    await handleStatusChanged(TABLE, "agent", "a-1", "APPROVED");

    const input = updates()[0];
    expect(input.ExpressionAttributeValues![":newState"]).toBe("inactive");
    expect(input.ExpressionAttributeValues![":configStatus"]).toBe(
      "incomplete",
    );
    expect(input.ExpressionAttributeValues![":newStatus"]).toBe("APPROVED");
    expect(
      input.UpdateExpression!.match(/#configStatus = /g) ?? [],
    ).toHaveLength(1);
    expect(incompleteWarns()).toHaveLength(1);
  });

  test("a row with a missing config attribute is also kept inactive", async () => {
    ddbMock.on(GetCommand).resolves({ Item: { agentId: "a-1" } });
    ddbMock.on(UpdateCommand).resolves({});

    await handleStatusChanged(TABLE, "agent", "a-1", "APPROVED");

    expect(updates()[0].ExpressionAttributeValues![":newState"]).toBe(
      "inactive",
    );
  });

  test("the demoted write still lands when the row is already inactive, so registryStatus is not lost", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        agentId: "a-1",
        config: INCOMPLETE_CONFIG,
        state: "inactive",
        configStatus: "incomplete",
        registryStatus: "DRAFT",
      },
    });
    ddbMock.on(UpdateCommand).resolves({});

    await handleStatusChanged(TABLE, "agent", "a-1", "APPROVED");

    const cond = updates()[0].ConditionExpression!;
    expect(cond).toContain("attribute_exists");
    expect(cond).toContain("#registryStatus <> :newStatus");
  });

  test("APPROVED on a row with a complete config is active and clears a stale configStatus", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        agentId: "a-1",
        config: JSON.stringify(COMPLETE_CONFIG),
        state: "inactive",
        configStatus: "incomplete",
      },
    });
    ddbMock.on(UpdateCommand).resolves({});

    await handleStatusChanged(TABLE, "agent", "a-1", "APPROVED");

    const input = updates()[0];
    expect(input.ExpressionAttributeValues![":newState"]).toBe("active");
    expect(input.ExpressionAttributeValues![":configStatus"]).toBeUndefined();
    expect(input.UpdateExpression).toMatch(/REMOVE\s+#configStatus/);
    expect(input.ConditionExpression).not.toContain("#registryStatus <>");
    expect(incompleteWarns()).toHaveLength(0);
  });

  test("a complete config lets the write through when the state already equals the mapped state, so a stale configStatus is cleared", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        agentId: "a-1",
        config: JSON.stringify(COMPLETE_CONFIG),
        state: "active",
        configStatus: "incomplete",
        registryStatus: "APPROVED",
      },
    });
    ddbMock.on(UpdateCommand).resolves({});

    await handleStatusChanged(TABLE, "agent", "a-1", "APPROVED");

    const input = updates()[0];
    expect(input.UpdateExpression).toMatch(/REMOVE\s+#configStatus/);
    expect(input.ConditionExpression).toContain(
      "attribute_exists(#configStatus)",
    );
    expect(input.ExpressionAttributeNames!["#configStatus"]).toBe(
      "configStatus",
    );
  });

  test("a tool's condition never mentions configStatus", async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await handleStatusChanged("test-tools-table", "tool", "t-1", "APPROVED");

    expect(updates()[0].ConditionExpression).not.toContain("configStatus");
  });

  test("a row that cannot be read leaves the mapped state alone and warns", async () => {
    ddbMock.on(GetCommand).rejects(new Error("throttled"));
    ddbMock.on(UpdateCommand).resolves({});

    await handleStatusChanged(TABLE, "agent", "a-1", "APPROVED");

    const input = updates()[0];
    expect(input.ExpressionAttributeValues![":newState"]).toBe("active");
    expect(input.UpdateExpression).not.toContain("configStatus");
    expect(
      (console.warn as jest.Mock).mock.calls.some(
        (c) => typeof c[0] === "string" && c[0].includes("completeness"),
      ),
    ).toBe(true);
  });

  test("tools are not read and not demoted", async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await handleStatusChanged("test-tools-table", "tool", "t-1", "APPROVED");

    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    const input = updates()[0];
    expect(input.ExpressionAttributeValues![":newState"]).toBe("active");
    expect(input.UpdateExpression).not.toContain("configStatus");
  });
});

// ---------------------------------------------------------------------------
// (1b) syncSeederOwnedRow
// ---------------------------------------------------------------------------
describe("syncSeederOwnedRow — config completeness", () => {
  test("APPROVED on a seeder-owned row with an incomplete config is inactive + configStatus incomplete", async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await syncSeederOwnedRow(
      TABLE,
      RECORD_ID,
      makeRecord(undefined),
      undefined,
      { config: INCOMPLETE_CONFIG },
    );

    const input = updates()[0];
    expect(input.ExpressionAttributeValues![":state"]).toBe("inactive");
    expect(input.ExpressionAttributeValues![":configStatus"]).toBe(
      "incomplete",
    );
    expect(incompleteWarns()).toHaveLength(1);
  });

  test("APPROVED on a seeder-owned row with a complete config is active and clears a stale configStatus", async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await syncSeederOwnedRow(
      TABLE,
      RECORD_ID,
      makeRecord(undefined),
      undefined,
      { config: COMPLETE_CONFIG },
    );

    const input = updates()[0];
    expect(input.ExpressionAttributeValues![":state"]).toBe("active");
    expect(input.ExpressionAttributeValues![":configStatus"]).toBeUndefined();
    expect(input.UpdateExpression).toMatch(/REMOVE\s+#configStatus/);
  });

  test("never writes the config attribute itself", async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await syncSeederOwnedRow(
      TABLE,
      RECORD_ID,
      makeRecord(undefined),
      undefined,
      { config: INCOMPLETE_CONFIG },
    );

    expect(Object.values(updates()[0].ExpressionAttributeNames!)).not.toContain(
      "config",
    );
  });

  test("reads the row itself when the caller passes none", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { agentId: RECORD_ID, config: INCOMPLETE_CONFIG },
    });
    ddbMock.on(UpdateCommand).resolves({});

    await syncSeederOwnedRow(TABLE, RECORD_ID, makeRecord(undefined));

    expect(updates()[0].ExpressionAttributeValues![":state"]).toBe("inactive");
  });

  test("an unreadable row leaves the mapped state alone", async () => {
    ddbMock.on(GetCommand).rejects(new Error("throttled"));
    ddbMock.on(UpdateCommand).resolves({});

    await syncSeederOwnedRow(TABLE, RECORD_ID, makeRecord(undefined));

    const input = updates()[0];
    expect(input.ExpressionAttributeValues![":state"]).toBe("active");
    expect(input.UpdateExpression).not.toContain("configStatus");
  });

  test("handleGaUpsert hands the guard's row to the seeder path (no second read)", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        agentId: RECORD_ID,
        createdBy: "seedConfig",
        projectionVersion: 1,
        config: INCOMPLETE_CONFIG,
      },
    });
    ddbMock.on(UpdateCommand).resolves({});

    await handleGaUpsert(TABLE, "agent", RECORD_ID, makeRecord(undefined));

    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1);
    expect(updates()).toHaveLength(1);
    expect(updates()[0].ExpressionAttributeValues![":state"]).toBe("inactive");
  });
});

// ---------------------------------------------------------------------------
// (2) + (3) writeProjectionRow
// ---------------------------------------------------------------------------
describe("writeProjectionRow — existing config and configStatus", () => {
  const client = ddbMock as unknown as DynamoDBDocumentClient;

  async function write(record: RegistryRecord): Promise<UpdateInput> {
    await writeProjectionRow(client, TABLE, "agent", RECORD_ID, record);
    return updates()[updates().length - 1];
  }

  test("keeps a non-empty existing config when the record has none, and logs once", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { agentId: RECORD_ID, config: COMPLETE_CONFIG },
    });
    ddbMock.on(UpdateCommand).resolves({});

    const input = await write(makeRecord(undefined));

    expect(Object.values(input.ExpressionAttributeNames!)).not.toContain(
      "config",
    );
    expect(input.UpdateExpression).not.toContain("#p_config ");
    expect(keepConfigLogs()).toHaveLength(1);
  });

  test("the kept config decides state: complete existing config projects active and clears configStatus", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        agentId: RECORD_ID,
        config: JSON.stringify(COMPLETE_CONFIG),
        configStatus: "incomplete",
      },
    });
    ddbMock.on(UpdateCommand).resolves({});

    const input = await write(makeRecord(undefined));

    expect(input.ExpressionAttributeValues![":p_state"]).toBe("active");
    expect(input.ExpressionAttributeValues![":p_configStatus"]).toBeUndefined();
    expect(input.UpdateExpression).toMatch(/REMOVE\s+#p_configStatus/);
    expect(incompleteWarns()).toHaveLength(0);
  });

  test("a kept but incomplete existing config still demotes", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { agentId: RECORD_ID, config: INCOMPLETE_CONFIG },
    });
    ddbMock.on(UpdateCommand).resolves({});

    const input = await write(makeRecord(undefined));

    expect(input.ExpressionAttributeValues![":p_state"]).toBe("inactive");
    expect(input.ExpressionAttributeValues![":p_configStatus"]).toBe(
      "incomplete",
    );
    expect(input.UpdateExpression).not.toMatch(/REMOVE/);
  });

  test('an empty existing config is replaced by the record\'s "{}" as before', async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { agentId: RECORD_ID, config: "{}" },
    });
    ddbMock.on(UpdateCommand).resolves({});

    const input = await write(makeRecord(undefined));

    expect(input.ExpressionAttributeValues![":p_config"]).toBe("{}");
    expect(input.ExpressionAttributeValues![":p_state"]).toBe("inactive");
    expect(keepConfigLogs()).toHaveLength(0);
  });

  test('no existing row writes the record\'s "{}"', async () => {
    ddbMock.on(GetCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});

    const input = await write(makeRecord(undefined));

    expect(input.ExpressionAttributeValues![":p_config"]).toBe("{}");
    expect(keepConfigLogs()).toHaveLength(0);
  });

  test("a record that carries a config always wins over the existing one", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { agentId: RECORD_ID, config: INCOMPLETE_CONFIG },
    });
    ddbMock.on(UpdateCommand).resolves({});

    const input = await write(makeRecord(COMPLETE_CONFIG));

    expect(input.ExpressionAttributeValues![":p_config"]).toEqual(
      COMPLETE_CONFIG,
    );
    expect(keepConfigLogs()).toHaveLength(0);
  });

  test("an unreadable existing row never clobbers: config is written with if_not_exists", async () => {
    ddbMock.on(GetCommand).rejects(new Error("throttled"));
    ddbMock.on(UpdateCommand).resolves({});

    const input = await write(makeRecord(undefined));

    expect(input.UpdateExpression).toContain(
      "#p_config = if_not_exists(#p_config, :p_config)",
    );
  });

  test("a complete config written from the record clears a stale configStatus", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { agentId: RECORD_ID, config: "{}", configStatus: "incomplete" },
    });
    ddbMock.on(UpdateCommand).resolves({});

    const input = await write(makeRecord(COMPLETE_CONFIG));

    expect(input.ExpressionAttributeValues![":p_state"]).toBe("active");
    expect(input.ExpressionAttributeValues![":p_configStatus"]).toBeUndefined();
    expect(input.UpdateExpression).toMatch(/REMOVE\s+#p_configStatus/);
    // SET and REMOVE must not name the same attribute.
    expect(
      input.UpdateExpression!.match(/#p_configStatus/g) ?? [],
    ).toHaveLength(1);
  });

  test("an incomplete config sets configStatus and does not REMOVE it", async () => {
    ddbMock.on(GetCommand).resolves({});
    ddbMock.on(UpdateCommand).resolves({});

    const input = await write(makeRecord(INCOMPLETE_CONFIG));

    expect(input.ExpressionAttributeValues![":p_configStatus"]).toBe(
      "incomplete",
    );
    expect(input.UpdateExpression).not.toMatch(/REMOVE/);
  });

  test("tools are not read and get no REMOVE clause", async () => {
    ddbMock.on(UpdateCommand).resolves({});

    await writeProjectionRow(
      client,
      "test-tools-table",
      "tool",
      "t-1",
      makeRecord(undefined),
    );

    expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    expect(updates()[0].UpdateExpression).not.toMatch(/REMOVE/);
  });
});

// ---------------------------------------------------------------------------
// (3) GA merge path clears a stale configStatus
// ---------------------------------------------------------------------------
describe("handleGaUpsert merge — clears configStatus on a complete config", () => {
  test("record carries a complete config: the merge REMOVEs configStatus and sets state active", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { agentId: RECORD_ID, config: "{}", configStatus: "incomplete" },
    });
    ddbMock.on(UpdateCommand).resolves({});

    await handleGaUpsert(
      TABLE,
      "agent",
      RECORD_ID,
      makeRecord(COMPLETE_CONFIG),
    );

    const merge = updates()[0];
    expect(merge.ExpressionAttributeValues![":state"]).toBe("active");
    expect(merge.ExpressionAttributeValues![":configStatus"]).toBeUndefined();
    expect(merge.UpdateExpression).toMatch(/REMOVE\s+#configStatus/);
  });

  test("record carries no config but the existing row's config is complete: configStatus is cleared", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: {
        agentId: RECORD_ID,
        config: COMPLETE_CONFIG,
        configStatus: "incomplete",
        state: "inactive",
      },
    });
    ddbMock.on(UpdateCommand).resolves({});

    await handleGaUpsert(TABLE, "agent", RECORD_ID, makeRecord(undefined));

    const merge = updates()[0];
    expect(merge.ExpressionAttributeValues![":state"]).toBe("active");
    expect(merge.UpdateExpression).toMatch(/REMOVE\s+#configStatus/);
  });

  test("an incomplete config keeps SETting configStatus once and never REMOVEs it", async () => {
    ddbMock.on(GetCommand).resolves({
      Item: { agentId: RECORD_ID, config: COMPLETE_CONFIG },
    });
    ddbMock.on(UpdateCommand).resolves({});

    await handleGaUpsert(
      TABLE,
      "agent",
      RECORD_ID,
      makeRecord(INCOMPLETE_CONFIG),
    );

    const merge = updates()[0];
    expect(merge.ExpressionAttributeValues![":configStatus"]).toBe(
      "incomplete",
    );
    expect(merge.UpdateExpression).not.toMatch(/REMOVE/);
    expect(
      merge.UpdateExpression!.match(/#configStatus = /g) ?? [],
    ).toHaveLength(1);
  });

  test("an unreadable existing row with no record config does not REMOVE configStatus", async () => {
    ddbMock.on(GetCommand).rejects(new Error("throttled"));
    ddbMock.on(UpdateCommand).resolves({});

    await handleGaUpsert(TABLE, "agent", RECORD_ID, makeRecord(undefined));

    expect(updates()[0].UpdateExpression).not.toMatch(/REMOVE/);
  });
});
