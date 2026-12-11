/**
 * organization-resolver-atomic-audit.test.ts (CIT-698)
 *
 * setOrganizationEnforcementMode and setOrganizationTrustedRoleArns commit
 * the organisation row change and its ledger row ('org-enforcement-mode',
 * 'org-trusted-accounts') in ONE TransactWriteItems call. The real ledger
 * writer runs here; only DynamoDB is mocked. A failed ledger write leaves the
 * organisation row as it was and logs no "set" line.
 */
process.env.ORGANIZATIONS_TABLE = "test-orgs";
process.env.USER_POOL_ID = "us-east-1_testpool";
process.env.USER_ORG_MEMBERSHIP_TABLE = "test-user-org-membership";
process.env.GOVERNANCE_LEDGER_TABLE = "test-ledger";

import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

const dynamoMock = mockClient(DynamoDBDocumentClient);

jest.mock("../../utils/live-authz", () => ({
  assertLiveAuthority: jest.fn().mockResolvedValue(undefined),
}));

import { handler } from "../organization-resolver";

const ORG = "11111111-1111-4111-8111-111111111111";
const ARN = "arn:aws:iam::222222222222:role/citadel-access";
const admin = {
  sub: "admin-1",
  "custom:role": "admin",
  "cognito:groups": ["admin"],
};

const OLD_ROW: Record<string, unknown> = {
  orgId: ORG,
  name: "acme",
  description: "",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const event = (fieldName: string, args: Record<string, unknown>) =>
  ({ info: { fieldName }, arguments: args, identity: admin }) as never;

function cancelled(codes: string[]): Error {
  return Object.assign(new Error("Transaction cancelled"), {
    name: "TransactionCanceledException",
    CancellationReasons: codes.map((Code) => ({ Code })),
  });
}

function emfNames(spy: jest.SpyInstance): string[] {
  return spy.mock.calls
    .map((c) => {
      try {
        return JSON.parse(String(c[0]));
      } catch {
        return null;
      }
    })
    .filter((l) => l && l._aws)
    .map((l) => l._aws.CloudWatchMetrics[0].Metrics[0].Name);
}

function infoMessages(spy: jest.SpyInstance): string[] {
  return spy.mock.calls.map((c) => {
    try {
      return String(JSON.parse(String(c[0])).message);
    } catch {
      return "";
    }
  });
}

let logSpy: jest.SpyInstance;
let infoSpy: jest.SpyInstance;

beforeEach(() => {
  dynamoMock.reset();
  dynamoMock.on(GetCommand).resolves({ Item: { ...OLD_ROW } });
  dynamoMock.on(TransactWriteCommand).resolves({});
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  infoSpy = jest.spyOn(console, "info").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const CASES = [
  {
    name: "setOrganizationEnforcementMode",
    args: { orgId: ORG, mode: "strict" },
    scope: "org-enforcement-mode",
    logMessage: "organization-resolver: enforcement_mode_set",
    stored: { enforcementMode: "shadow" },
    prevCondition: "enforcementMode = :prevMode",
  },
  {
    name: "setOrganizationTrustedRoleArns",
    args: { orgId: ORG, roleArns: [ARN] },
    scope: "org-trusted-accounts",
    logMessage: "organization-resolver: trusted_role_arns_set",
    stored: { trustedCrossAccountRoleArns: [ARN] },
    prevCondition: "trustedCrossAccountRoleArns = :prevValue",
  },
] as const;

describe.each(CASES)(
  "$name commits the change and its ledger row together (CIT-698)",
  (c) => {
    test("one transaction: the org update, then the ledger put; no separate write", async () => {
      await handler(event(c.name, c.args));

      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(dynamoMock.commandCalls(PutCommand)).toHaveLength(0);
      const calls = dynamoMock.commandCalls(TransactWriteCommand);
      expect(calls).toHaveLength(1);
      const [update, put] = calls[0].args[0].input.TransactItems!;
      expect(update.Update!.TableName).toBe("test-orgs");
      expect(update.Update!.Key).toEqual({ orgId: ORG });
      expect(update.Update!.ConditionExpression).toContain(
        "attribute_exists(orgId) AND attribute_not_exists(itemType)",
      );
      expect(put.Put!.TableName).toBe("test-ledger");
      expect(put.Put!.Item).toMatchObject({
        scope_evaluated: c.scope,
        decision: "permit",
        orgId: "acme",
        decided_by: "admin-1",
      });
    });

    test("the organisation row is read with a consistent read", async () => {
      await handler(event(c.name, c.args));
      const gets = dynamoMock
        .commandCalls(GetCommand)
        .filter((g) => g.args[0].input.TableName === "test-orgs");
      expect(gets.length).toBeGreaterThan(0);
      expect(gets.some((g) => g.args[0].input.ConsistentRead === true)).toBe(
        true,
      );
    });

    test("a failed ledger write changes nothing, logs no set line and counts the failure", async () => {
      dynamoMock
        .on(TransactWriteCommand)
        .rejects(cancelled(["None", "ProvisionedThroughputExceeded"]));

      await expect(handler(event(c.name, c.args))).rejects.toThrow(
        /not committed/,
      );

      expect(dynamoMock.commandCalls(UpdateCommand)).toHaveLength(0);
      expect(infoMessages(infoSpy)).not.toContain(c.logMessage);
      expect(emfNames(logSpy)).toEqual(["LedgerWriteError"]);
    });

    test("logs the set line after the commit", async () => {
      await handler(event(c.name, c.args));
      expect(infoMessages(infoSpy)).toContain(c.logMessage);
    });

    test("an organisation that does not exist is a ValidationError and starts no transaction", async () => {
      dynamoMock.on(GetCommand).resolves({ Item: undefined });
      await expect(handler(event(c.name, c.args))).rejects.toThrow(
        /ValidationError: organization .* does not exist/,
      );
      expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    });

    test("a reservation or policy row that shares the table is not an organisation", async () => {
      dynamoMock
        .on(GetCommand)
        .resolves({ Item: { ...OLD_ROW, itemType: "RESERVATION" } });
      await expect(handler(event(c.name, c.args))).rejects.toThrow(
        /does not exist/,
      );
      expect(dynamoMock.commandCalls(TransactWriteCommand)).toHaveLength(0);
    });

    test("the update is conditioned on the value the ledger row reports as 'before'", async () => {
      dynamoMock.on(GetCommand).resolves({ Item: { ...OLD_ROW, ...c.stored } });

      await handler(event(c.name, c.args));

      const update =
        dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
          .TransactItems![0].Update!;
      expect(update.ConditionExpression).toContain(c.prevCondition);
    });

    test("a row that changed after the read is a Conflict and logs nothing", async () => {
      dynamoMock
        .on(TransactWriteCommand)
        .rejects(cancelled(["ConditionalCheckFailed", "None"]));

      await expect(handler(event(c.name, c.args))).rejects.toThrow(
        /Conflict: organization was modified concurrently/,
      );
      expect(infoMessages(infoSpy)).not.toContain(c.logMessage);
      expect(emfNames(logSpy)).toEqual([]);
    });
  },
);

describe("setOrganizationTrustedRoleArns clearing an empty allowlist (CIT-698)", () => {
  test("sends no ExpressionAttributeValues, which DynamoDB refuses when empty", async () => {
    await handler(
      event("setOrganizationTrustedRoleArns", { orgId: ORG, roleArns: [] }),
    );

    const update =
      dynamoMock.commandCalls(TransactWriteCommand)[0].args[0].input
        .TransactItems![0].Update!;
    expect(update.UpdateExpression).toBe("REMOVE trustedCrossAccountRoleArns");
    expect(update.ExpressionAttributeValues).toBeUndefined();
  });
});
