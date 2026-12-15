/**
 * CIT-697 (decision 34441a33 option B, staged by consensus option C):
 * approveExecutionSpecification refuses an approver who created the
 * specification when the mode parameter says strict, counts it and allows it
 * in shadow and permissive, and reads an unreadable parameter as strict.
 *
 * The mode is read through the real reader over a mocked SSM client, so the
 * whole path from the parameter to the refusal is exercised.
 */
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  EventBridgeClient,
  PutEventsCommand,
} from "@aws-sdk/client-eventbridge";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";
import type { AuthContext } from "../../types";

const ddbMock = mockClient(DynamoDBDocumentClient);
const ebMock = mockClient(EventBridgeClient);
const ssmMock = mockClient(SSMClient);

process.env.EXECUTION_SPECS_TABLE = "citadel-execution-specifications-test";
process.env.EVENT_BUS_NAME = "citadel-agents-test";
process.env.PROJECTS_TABLE = "citadel-projects-test";
const PARAM = "/citadel/governance/separation-of-duties/test";

import {
  approveExecutionSpecification,
  createExecutionSpecification,
  rejectExecutionSpecification,
  reviseExecutionSpecification,
  submitExecutionSpecification,
} from "../execspec-resolver";
import { __resetSeparationOfDutiesModeForTest } from "../../utils/separation-of-duties-mode";
import { __resetGovernanceNotifierForTest } from "../../utils/notifier-base";

function architect(userId: string): AuthContext {
  return { userId, username: userId, groups: [], roles: ["architect"] };
}

function pendingSpec(
  createdBy: string | undefined,
  contributors: { submittedBy?: string; revisedBy?: string[] } = {},
) {
  return {
    specId: "spec-1",
    projectId: "proj-1",
    sourceAdrIds: ["adr-1"],
    structuredPayload: "{}",
    narrativeS3Uri:
      "s3://citadel-governance-transcripts-dev-123456789012-us-west-2/projects/proj-1/n.md",
    status: "PENDING_REVIEW",
    version: 2,
    createdAt: "2026-04-29T00:00:00.000Z",
    ...(createdBy === undefined ? {} : { createdBy }),
    ...contributors,
  };
}

function stubMode(value: string): void {
  ssmMock
    .on(GetParameterCommand, { Name: PARAM })
    .resolves({ Parameter: { Value: value } });
}

function stubSpec(
  createdBy: string | undefined,
  contributors: { submittedBy?: string; revisedBy?: string[] } = {},
): void {
  const spec = pendingSpec(createdBy, contributors);
  ddbMock.on(GetCommand).resolves({ Item: spec });
  ddbMock.on(UpdateCommand).resolves({
    Attributes: { ...spec, status: "APPROVED", version: 3 },
  });
}

function specUpdates() {
  return ddbMock
    .commandCalls(UpdateCommand)
    .filter(
      (c) =>
        c.args[0].input.TableName === "citadel-execution-specifications-test",
    );
}

describe("approveExecutionSpecification — separation of duties (CIT-697)", () => {
  let logs: string[];
  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    ssmMock.reset();
    ebMock.on(PutEventsCommand).resolves({
      FailedEntryCount: 0,
      Entries: [{ EventId: "evt-1" }],
    });
    __resetGovernanceNotifierForTest();
    __resetSeparationOfDutiesModeForTest();
    process.env.SEPARATION_OF_DUTIES_PARAMETER = PARAM;
    logs = [];
    jest.spyOn(console, "log").mockImplementation((l) => {
      logs.push(String(l));
    });
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    delete process.env.SEPARATION_OF_DUTIES_PARAMETER;
    jest.restoreAllMocks();
  });

  function metricNames(): string[] {
    return logs
      .filter((l) => l.includes("CloudWatchMetrics"))
      .flatMap((l) =>
        (
          JSON.parse(l)._aws.CloudWatchMetrics as Array<{
            Metrics: Array<{ Name: string }>;
          }>
        ).flatMap((m) => m.Metrics.map((x) => x.Name)),
      );
  }

  test("strict: the creator cannot approve; no spec write and no approval event", async () => {
    stubMode("strict");
    stubSpec("user-a");

    await expect(
      approveExecutionSpecification("spec-1", architect("user-a")),
    ).rejects.toThrow(/SeparationOfDutiesError/);

    expect(specUpdates()).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
    expect(metricNames()).toContain("SeparationOfDutiesRefused");
  });

  test("strict: a second architect can approve the same specification", async () => {
    stubMode("strict");
    stubSpec("user-a");

    const result = await approveExecutionSpecification(
      "spec-1",
      architect("user-b"),
    );

    expect(result.status).toBe("APPROVED");
    expect(specUpdates()).toHaveLength(1);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(1);
    expect(metricNames()).not.toContain("SeparationOfDutiesRefused");
  });

  test.each(["shadow", "permissive"])(
    "%s: the creator can approve, and the would-block count is emitted",
    async (mode) => {
      stubMode(mode);
      stubSpec("user-a");

      const result = await approveExecutionSpecification(
        "spec-1",
        architect("user-a"),
      );

      expect(result.status).toBe("APPROVED");
      expect(specUpdates()).toHaveLength(1);
      expect(metricNames()).toContain("SeparationOfDutiesWouldBlock");
    },
  );

  test("an unreadable parameter reads strict: the creator is refused", async () => {
    ssmMock.on(GetParameterCommand).rejects(new Error("AccessDenied"));
    stubSpec("user-a");

    await expect(
      approveExecutionSpecification("spec-1", architect("user-a")),
    ).rejects.toThrow(/SeparationOfDutiesError/);
    expect(specUpdates()).toHaveLength(0);
  });

  test("an unset parameter name reads strict: the creator is refused", async () => {
    delete process.env.SEPARATION_OF_DUTIES_PARAMETER;
    stubSpec("user-a");

    await expect(
      approveExecutionSpecification("spec-1", architect("user-a")),
    ).rejects.toThrow(/SeparationOfDutiesError/);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  test("a specification with no recorded creator is not a self-approval, and reads no mode", async () => {
    ssmMock.on(GetParameterCommand).rejects(new Error("AccessDenied"));
    stubSpec(undefined);

    const result = await approveExecutionSpecification(
      "spec-1",
      architect("user-a"),
    );

    expect(result.status).toBe("APPROVED");
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  test("the refusal comes after the permission check: a developer still gets UnauthorizedError", async () => {
    stubMode("strict");
    stubSpec("user-dev");

    await expect(
      approveExecutionSpecification("spec-1", {
        userId: "user-dev",
        username: "dev",
        groups: [],
        roles: ["developer"],
      }),
    ).rejects.toThrow(/UnauthorizedError.*spec:approve/);
  });
});

describe("approveExecutionSpecification — reviser and submitter (CIT-818)", () => {
  beforeEach(() => {
    ddbMock.reset();
    ebMock.reset();
    ssmMock.reset();
    ebMock.on(PutEventsCommand).resolves({
      FailedEntryCount: 0,
      Entries: [{ EventId: "evt-1" }],
    });
    __resetGovernanceNotifierForTest();
    __resetSeparationOfDutiesModeForTest();
    process.env.SEPARATION_OF_DUTIES_PARAMETER = PARAM;
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    delete process.env.SEPARATION_OF_DUTIES_PARAMETER;
    jest.restoreAllMocks();
  });

  test("strict: a reviser who is not the creator cannot approve", async () => {
    stubMode("strict");
    stubSpec("user-a", { revisedBy: ["user-b"], submittedBy: "user-c" });

    await expect(
      approveExecutionSpecification("spec-1", architect("user-b")),
    ).rejects.toThrow(/SeparationOfDutiesError/);
    expect(specUpdates()).toHaveLength(0);
    expect(ebMock.commandCalls(PutEventsCommand)).toHaveLength(0);
  });

  test("strict: an earlier reviser, not only the last one, cannot approve", async () => {
    stubMode("strict");
    stubSpec("user-a", { revisedBy: ["user-b", "user-d"] });

    await expect(
      approveExecutionSpecification("spec-1", architect("user-b")),
    ).rejects.toThrow(/SeparationOfDutiesError/);
  });

  test("strict: the submitter cannot approve", async () => {
    stubMode("strict");
    stubSpec("user-a", { submittedBy: "user-c" });

    await expect(
      approveExecutionSpecification("spec-1", architect("user-c")),
    ).rejects.toThrow(/SeparationOfDutiesError/);
    expect(specUpdates()).toHaveLength(0);
  });

  test("strict: the creator is still refused when revisers and a submitter are recorded", async () => {
    stubMode("strict");
    stubSpec("user-a", { revisedBy: ["user-b"], submittedBy: "user-c" });

    await expect(
      approveExecutionSpecification("spec-1", architect("user-a")),
    ).rejects.toThrow(/SeparationOfDutiesError/);
  });

  test("strict: a fourth architect can approve a revised and submitted specification", async () => {
    stubMode("strict");
    stubSpec("user-a", { revisedBy: ["user-b"], submittedBy: "user-c" });

    const result = await approveExecutionSpecification(
      "spec-1",
      architect("user-d"),
    );

    expect(result.status).toBe("APPROVED");
    expect(specUpdates()).toHaveLength(1);
  });

  test("a specification with no revisedBy or submittedBy (an old row) is unchanged: a second architect approves", async () => {
    stubMode("strict");
    stubSpec("user-a");

    const result = await approveExecutionSpecification(
      "spec-1",
      architect("user-b"),
    );

    expect(result.status).toBe("APPROVED");
  });

  test("an old row whose creator is unknown still reads no mode, even with a submitter that is someone else", async () => {
    ssmMock.on(GetParameterCommand).rejects(new Error("AccessDenied"));
    stubSpec(undefined, { submittedBy: "user-c" });

    const result = await approveExecutionSpecification(
      "spec-1",
      architect("user-b"),
    );

    expect(result.status).toBe("APPROVED");
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  test("shadow: a reviser can approve and the would-block count is emitted", async () => {
    stubMode("shadow");
    stubSpec("user-a", { revisedBy: ["user-b"] });
    const logs: string[] = [];
    jest.spyOn(console, "log").mockImplementation((l) => {
      logs.push(String(l));
    });

    const result = await approveExecutionSpecification(
      "spec-1",
      architect("user-b"),
    );

    expect(result.status).toBe("APPROVED");
    expect(logs.join("\n")).toContain("SeparationOfDutiesWouldBlock");
  });

  describe("the write paths record who revised and who submitted", () => {
    function updateValues(): Array<Record<string, unknown>> {
      return specUpdates().map(
        (c) =>
          (c.args[0].input.ExpressionAttributeValues ?? {}) as Record<
            string,
            unknown
          >,
      );
    }
    const REVISE_INPUT = {
      structuredPayload: "{}",
      narrativeS3Uri:
        "s3://citadel-governance-transcripts-dev-123456789012-us-west-2/projects/proj-1/n.md",
    };

    test("submit records the submitter", async () => {
      const draft = { ...pendingSpec("user-a"), status: "DRAFT" };
      ddbMock.on(GetCommand).resolves({ Item: draft });
      ddbMock.on(UpdateCommand).resolves({ Attributes: draft });

      await submitExecutionSpecification("spec-1", architect("user-c"));

      expect(updateValues()[0][":submittedBy"]).toBe("user-c");
    });

    test("revise appends the reviser to the earlier ones, once", async () => {
      const rejected = {
        ...pendingSpec("user-a", { revisedBy: ["user-b"] }),
        status: "REJECTED",
      };
      ddbMock.on(GetCommand).resolves({ Item: rejected });
      ddbMock.on(UpdateCommand).resolves({ Attributes: rejected });

      await reviseExecutionSpecification(
        "spec-1",
        REVISE_INPUT,
        architect("user-d"),
      );
      await reviseExecutionSpecification(
        "spec-1",
        REVISE_INPUT,
        architect("user-b"),
      );

      expect(updateValues()[0][":revisedBy"]).toEqual(["user-b", "user-d"]);
      expect(updateValues()[1][":revisedBy"]).toEqual(["user-b"]);
    });

    test("revise on a row with no revisedBy starts the list", async () => {
      const rejected = { ...pendingSpec("user-a"), status: "REJECTED" };
      ddbMock.on(GetCommand).resolves({ Item: rejected });
      ddbMock.on(UpdateCommand).resolves({ Attributes: rejected });

      await reviseExecutionSpecification(
        "spec-1",
        REVISE_INPUT,
        architect("user-b"),
      );

      expect(updateValues()[0][":revisedBy"]).toEqual(["user-b"]);
    });
  });

  test("the attack end to end: A creates, B rejects, revises, submits and approves alone", async () => {
    stubMode("strict");
    // In-memory table: Put stores, Get reads, Update applies the SET parts.
    let row: Record<string, unknown> | undefined;
    ddbMock.on(PutCommand).callsFake((input) => {
      row = { ...input.Item };
      return {};
    });
    ddbMock.on(GetCommand).callsFake(() => ({ Item: row }));
    ddbMock.on(UpdateCommand).callsFake((input) => {
      const names = input.ExpressionAttributeNames as Record<string, string>;
      const values = input.ExpressionAttributeValues as Record<string, unknown>;
      for (const part of (input.UpdateExpression as string)
        .replace(/^SET /, "")
        .split(", ")) {
        const [n, v] = part.split(" = ");
        row = { ...row, [names[n]]: values[v] };
      }
      return { Attributes: row };
    });
    const uri =
      "s3://citadel-governance-transcripts-dev-123456789012-us-west-2/projects/proj-1/n.md";

    const created = await createExecutionSpecification(
      {
        projectId: "proj-1",
        sourceAdrIds: ["adr-1"],
        structuredPayload: "{}",
        narrativeS3Uri: uri,
      },
      architect("user-a"),
    );
    await submitExecutionSpecification(created.specId, architect("user-a"));
    await rejectExecutionSpecification(
      created.specId,
      "needs work",
      architect("user-b"),
    );
    await reviseExecutionSpecification(
      created.specId,
      { structuredPayload: '{"b":1}', narrativeS3Uri: uri },
      architect("user-b"),
    );
    await submitExecutionSpecification(created.specId, architect("user-b"));

    await expect(
      approveExecutionSpecification(created.specId, architect("user-b")),
    ).rejects.toThrow(/SeparationOfDutiesError/);
    expect(row?.status).toBe("PENDING_REVIEW");

    // A is the creator and an earlier submitter, but the content is B's;
    // the creator rule still refuses A, and a third architect may approve.
    await expect(
      approveExecutionSpecification(created.specId, architect("user-a")),
    ).rejects.toThrow(/SeparationOfDutiesError/);
    const approved = await approveExecutionSpecification(
      created.specId,
      architect("user-e"),
    );
    expect(approved.status).toBe("APPROVED");
  });
});
