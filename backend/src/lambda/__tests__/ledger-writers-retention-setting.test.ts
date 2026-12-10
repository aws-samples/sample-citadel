/**
 * ledger-writers-retention-setting.test.ts — CIT-649.
 *
 * Every TypeScript writer into the governance ledger table stamps its `ttl`
 * from the `LEDGER_RETENTION_DAYS` setting (default 365). A non-default value
 * changes the ttl each writer writes; the default is unchanged; an unusable
 * value keeps 365 instead of failing the write.
 *
 * The six writers are the ones named in utils/__tests__/ledger-retention.test.ts
 * (`WRITERS`). The Python writers are covered by
 * arbiter/governance/__tests__/test_ledger_retention.py.
 */
process.env.GOVERNANCE_LEDGER_TABLE = "citadel-governance-ledger-test";

import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { writeAuditRow } from "../../utils/governance-ledger-writer";
import { handleDriftDetected } from "../eval-drift-finding-writer";
import { writeAutoRollbackFinding } from "../utils/auto-rollback-finding-writer";
import { writeReleaseGateFinding } from "../utils/release-gate-finding-writer";
import { writeReleasePromotionApprovalFinding } from "../utils/release-promotion-approval-writer";
import { writeToolApprovalGrant } from "../utils/tool-approval-grant-writer";

const ddbMock = mockClient(DynamoDBDocumentClient);
const DAY = 86400;
const SETTING = "LEDGER_RETENTION_DAYS";

/** One call of a writer, resolving once its ledger row has been put. */
interface Writer {
  name: string;
  write: () => Promise<unknown>;
}

const WRITERS: Writer[] = [
  {
    name: "governance-ledger-writer (writeAuditRow, ordinary scope)",
    write: () =>
      writeAuditRow({
        scope: "registry-approval",
        decision: "permit",
        requestingAgent: "registry-approval",
        targetAgent: "agent-record-1",
        reason: "Approved agent-record-1",
        orgId: "org-1",
        decidedBy: "user-sub-1",
      }),
  },
  {
    name: "eval-drift-finding-writer",
    write: () =>
      handleDriftDetected({
        agentId: "agent-1",
        dimension: "policy_compliance",
        baseline: { passRate: 0.95, sampleCount: 50 },
        current: { passRate: 0.6, sampleCount: 50 },
        delta: 0.35,
        window: { from: "2026-08-03T12", to: "2026-08-04T12" },
      }),
  },
  {
    name: "release-gate-finding-writer",
    write: () =>
      writeReleaseGateFinding({
        orgId: "org-1",
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
        decidedBy: "user-architect",
        decision: "deny",
        expectedPointerVersion: 1,
        reasons: ["MATERIAL_REGRESSION"],
        scoreVector: [
          { dimension: "task_success", passRate: 0.5, scoredCount: 10 },
        ],
        mode: "strict",
      }),
  },
  {
    name: "release-promotion-approval-writer",
    write: () =>
      writeReleasePromotionApprovalFinding({
        orgId: "org-1",
        agentTargetId: "agent-1",
        environment: "PROD",
        releaseId: "release-1",
        decidedBy: "user-architect",
        decision: "permit",
        expectedPointerVersion: 1,
      }),
  },
  {
    name: "auto-rollback-finding-writer",
    write: () =>
      writeAutoRollbackFinding({
        orgId: "org-1",
        agentTargetId: "agent-1",
        environment: "staging",
        fromVersion: 7,
        action: "AUTO_ABORT_CANARY",
        evidence: {
          metric: "costPerInvocation",
          arm: "candidate",
          observedValue: 1500,
          threshold: 1000,
          sampleCount: 100,
          windowStart: "2026-08-18T20:00:00.000Z",
          windowEnd: "2026-08-18T20:15:00.000Z",
          candidateReleaseId: "rel-candidate",
          stableReleaseId: "rel-stable",
          fromReleaseId: "rel-stable",
          toReleaseId: "rel-stable",
          action: "AUTO_ABORT_CANARY",
          fromVersion: 7,
        },
      }),
  },
  {
    name: "tool-approval-grant-writer",
    write: () =>
      writeToolApprovalGrant({
        orgId: "org-1",
        workflowDefinitionId: "wf-def-1",
        nodeId: "node-1",
        toolName: "tool-1",
        decidedBy: "user-sub-1",
      }),
  },
];

/** The ttl of the single ledger row the writer put, in days from now (rounded). */
async function writtenTtlDays(writer: Writer): Promise<number> {
  ddbMock.reset();
  ddbMock.on(PutCommand).resolves({});
  const before = Date.now() / 1000;
  await writer.write();
  const after = Date.now() / 1000;
  const calls = ddbMock.commandCalls(PutCommand);
  expect(calls).toHaveLength(1);
  const ttl = Number(
    (calls[0].args[0].input.Item as Record<string, unknown>).ttl,
  );
  // Each writer stamps the ttl from its own clock reading, so it lies within
  // a day-count of the midpoint of this call.
  return Math.round((ttl - (before + after) / 2) / DAY);
}

describe("ledger writers read the LEDGER_RETENTION_DAYS setting (CIT-649)", () => {
  afterEach(() => {
    delete process.env[SETTING];
  });

  describe.each(WRITERS)("$name", (writer) => {
    test("keeps 365 days when the setting is unset", async () => {
      delete process.env[SETTING];
      expect(await writtenTtlDays(writer)).toBe(365);
    });

    test("writes a longer ttl for a longer setting", async () => {
      process.env[SETTING] = "730";
      expect(await writtenTtlDays(writer)).toBe(730);
    });

    test("writes a shorter ttl for a shorter setting", async () => {
      process.env[SETTING] = "90";
      expect(await writtenTtlDays(writer)).toBe(90);
    });

    test("keeps 365 days for an unusable setting instead of failing", async () => {
      process.env[SETTING] = "abc";
      expect(await writtenTtlDays(writer)).toBe(365);
    });
  });

  test("a scope that is overridden to 365 days is not shortened by a shorter setting", async () => {
    process.env[SETTING] = "30";
    const deleteScope: Writer = {
      name: "app-delete",
      write: () =>
        writeAuditRow({
          scope: "app-delete",
          decision: "permit",
          requestingAgent: "app-delete",
          targetAgent: "app-1",
          reason: "App deleted",
          orgId: "org-1",
          decidedBy: "user-sub-1",
        }),
    };
    expect(await writtenTtlDays(deleteScope)).toBe(365);
  });
});
