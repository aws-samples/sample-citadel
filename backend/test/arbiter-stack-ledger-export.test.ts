/**
 * CIT-569 — governance ledger export wiring in ArbiterStack.
 *
 * Ledger rows expire through the table's `ttl` after 365 days. A scheduled
 * Lambda (arbiter/ledgerExport/index.py) copies every inserted row to a
 * KMS-encrypted, versioned, Object Lock bucket using DynamoDB's point-in-time
 * export, so the audit trail outlives the table. This suite pins the bucket
 * (Object Lock, KMS, retention knobs), the function and its schedule, the
 * least-privilege grants and the export-lag and error alarms.
 */
import * as cdk from "aws-cdk-lib";
import { Template, Match } from "aws-cdk-lib/assertions";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as sns from "aws-cdk-lib/aws-sns";
import { Bucket } from "aws-cdk-lib/aws-s3";
import {
  scaffoldBackendAssetDirs,
  scaffoldArbiterStubs,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs(["dist/lambda", "src/schema"]);
scaffoldArbiterStubs();

import { ArbiterStack } from "../lib/arbiter-stack";

function buildStack(opts: { platformAlarmTopic?: boolean } = {}): cdk.Stack {
  const app = new cdk.App({ context: { "aws:cdk:bundling-stacks": [] } });
  const backendStack = new cdk.Stack(app, "MockBackendStackLe", {
    env: { account: "123456789012", region: "us-east-1" },
  });
  const agentEventBus = new events.EventBus(backendStack, "AgentEventBus", {
    eventBusName: "citadel-agents-test-le",
  });
  const agentConfigTable = new dynamodb.Table(
    backendStack,
    "AgentConfigTable",
    {
      tableName: "citadel-agents-test-le",
      partitionKey: { name: "agentId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const codeBucket = new Bucket(backendStack, "CodeBucket", {
    bucketName: "citadel-code-test-le",
  });
  const executionSpecificationsTable = new dynamodb.Table(
    backendStack,
    "ExecutionSpecificationsTable",
    {
      tableName: "citadel-execution-specifications-test-le",
      partitionKey: { name: "specId", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    },
  );
  const alarmTopic = opts.platformAlarmTopic
    ? new sns.Topic(backendStack, "PlatformAlarmTopic", {
        topicName: "citadel-alarms-test-le",
      })
    : undefined;
  return new ArbiterStack(app, "TestArbiterStackLe", {
    environment: "test",
    env: { account: "123456789012", region: "us-east-1" },
    alarmTopic,
    agentEventBus,
    agentConfigTable,
    codeBucket,
    executionSpecificationsTable,
  });
}

type Statement = {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
  Condition?: { StringEquals?: Record<string, string | string[]> };
};
type Resource = {
  Type: string;
  Properties?: {
    AlarmName?: string;
    AlarmActions?: unknown[];
    InsufficientDataActions?: unknown[];
    TreatMissingData?: string;
    AlarmDescription?: unknown;
    Handler?: string;
    Layers?: unknown[];
    DeadLetterConfig?: { TargetArn?: unknown };
    Environment?: { Variables?: Record<string, unknown> };
    Role?: { "Fn::GetAtt": string[] };
    Roles?: Array<{ Ref?: string }>;
    PolicyDocument?: { Statement?: Statement[] };
  };
};

// Logical id of the lag alarm before CIT-638 (origin/main). The fix must not
// change it: a new id would replace the alarm.
const PRE_CHANGE_LAG_ALARM_LOGICAL_ID = "LedgerExportLagAlarmBB2021D1";

const actionsOf = (s: Statement): string[] => ([] as string[]).concat(s.Action);

describe("ArbiterStack — governance ledger export (CIT-569)", () => {
  let template: Template;
  let resources: Record<string, Resource>;

  beforeAll(() => {
    template = Template.fromStack(buildStack());
    resources = template.toJSON().Resources as Record<string, Resource>;
  });

  describe("archive bucket", () => {
    test("is Object Lock enabled with a GOVERNANCE default retention of 7 years", () => {
      template.hasResourceProperties("AWS::S3::Bucket", {
        BucketName: Match.stringLikeRegexp("^citadel-ledger-export-test-"),
        ObjectLockEnabled: true,
        ObjectLockConfiguration: {
          ObjectLockEnabled: "Enabled",
          Rule: { DefaultRetention: { Mode: "GOVERNANCE", Days: 2555 } },
        },
      });
    });

    test("is versioned, SSE-KMS encrypted with its own key and blocks public access", () => {
      template.hasResourceProperties("AWS::S3::Bucket", {
        BucketName: Match.stringLikeRegexp("^citadel-ledger-export-test-"),
        VersioningConfiguration: { Status: "Enabled" },
        BucketEncryption: {
          ServerSideEncryptionConfiguration: [
            Match.objectLike({
              ServerSideEncryptionByDefault: Match.objectLike({
                SSEAlgorithm: "aws:kms",
              }),
            }),
          ],
        },
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      });
    });

    test("is retained when the stack goes away", () => {
      const bucket = Object.values(resources).find(
        (r) =>
          r.Type === "AWS::S3::Bucket" &&
          JSON.stringify(r.Properties).includes("citadel-ledger-export-test-"),
      ) as Resource & { DeletionPolicy?: string };
      expect(bucket.DeletionPolicy).toBe("Retain");
    });

    test("its key rotates and is retained", () => {
      template.hasResource("AWS::KMS::Key", {
        Properties: Match.objectLike({
          EnableKeyRotation: true,
          Description: Match.stringLikeRegexp("ledger export"),
        }),
        DeletionPolicy: "Retain",
      });
    });

    test("denies any PutObject that is not SSE-KMS", () => {
      const policies = Object.values(resources).filter(
        (r) =>
          r.Type === "AWS::S3::BucketPolicy" &&
          JSON.stringify(r.Properties).includes("LedgerExportBucket"),
      );
      expect(policies).toHaveLength(1);
      const statements =
        policies[0].Properties?.PolicyDocument?.Statement ?? [];
      expect(
        statements.some(
          (s) =>
            s.Effect === "Deny" &&
            actionsOf(s).includes("s3:PutObject") &&
            JSON.stringify(s.Condition).includes("aws:kms"),
        ),
      ).toBe(true);
    });
  });

  describe("function and schedule", () => {
    function fn(): [string, Resource] {
      const found = Object.entries(resources).filter(
        ([id, r]) =>
          r.Type === "AWS::Lambda::Function" &&
          id.startsWith("LedgerExportFunction"),
      );
      expect(found).toHaveLength(1);
      return found[0];
    }

    test("runs index.handler from its own asset on the shared layer, with a DLQ", () => {
      const [, f] = fn();
      expect(f.Properties?.Handler).toBe("index.handler");
      expect(f.Properties?.Layers).toHaveLength(1);
      expect(f.Properties?.DeadLetterConfig?.TargetArn).toBeDefined();
    });

    test("is told the table, bucket, key and state parameter", () => {
      const [, f] = fn();
      const env = f.Properties?.Environment?.Variables ?? {};
      expect(Object.keys(env)).toEqual(
        expect.arrayContaining([
          "LEDGER_TABLE_ARN",
          "LEDGER_EXPORT_BUCKET",
          "LEDGER_EXPORT_PREFIX",
          "LEDGER_EXPORT_KMS_KEY_ARN",
          "LEDGER_EXPORT_STATE_PARAM",
        ]),
      );
      expect(env.LEDGER_EXPORT_STATE_PARAM).toBe(
        "/citadel/test/ledger-export/state",
      );
    });

    test("is triggered every 6 hours", () => {
      template.hasResourceProperties("AWS::Events::Rule", {
        Name: "citadel-ledger-export-test",
        ScheduleExpression: "rate(6 hours)",
      });
    });

    describe("least privilege", () => {
      function statements(): Statement[] {
        const [, f] = fn();
        const roleId = f.Properties?.Role?.["Fn::GetAtt"][0];
        const out: Statement[] = [];
        for (const r of Object.values(resources)) {
          if (r.Type !== "AWS::IAM::Policy") continue;
          if (!r.Properties?.Roles?.some((x) => x.Ref === roleId)) continue;
          out.push(...(r.Properties?.PolicyDocument?.Statement ?? []));
        }
        return out;
      }

      test("exports the ledger table and describes exports, nothing more on DynamoDB", () => {
        const actions = statements()
          .flatMap(actionsOf)
          .filter((a) => a.startsWith("dynamodb:"))
          .sort();
        expect(actions).toEqual(
          [
            "dynamodb:DescribeExport",
            "dynamodb:ExportTableToPointInTime",
          ].sort(),
        );
      });

      test("ExportTableToPointInTime is limited to the ledger table, DescribeExport to its exports", () => {
        const exportStmt = statements().find((s) =>
          actionsOf(s).includes("dynamodb:ExportTableToPointInTime"),
        )!;
        expect(JSON.stringify(exportStmt.Resource)).toContain(
          "GovernanceLedgerTable",
        );
        const describeStmt = statements().find((s) =>
          actionsOf(s).includes("dynamodb:DescribeExport"),
        )!;
        expect(JSON.stringify(describeStmt.Resource)).toMatch(/\/export\/\*/);
      });

      test("only the state parameter can be read and written in SSM", () => {
        const ssm = statements().filter((s) =>
          actionsOf(s).some((a) => a.startsWith("ssm:")),
        );
        expect(ssm).toHaveLength(1);
        expect(actionsOf(ssm[0]).sort()).toEqual(
          ["ssm:GetParameter", "ssm:PutParameter"].sort(),
        );
        expect(JSON.stringify(ssm[0].Resource)).toContain(
          "parameter/citadel/test/ledger-export/state",
        );
      });

      test("writes to the archive bucket and uses its key, and cannot delete from it", () => {
        const all = statements();
        const s3 = all.filter((s) =>
          actionsOf(s).some((a) => a.startsWith("s3:")),
        );
        const s3Actions = s3.flatMap(actionsOf);
        expect(s3Actions).toContain("s3:PutObject");
        expect(s3Actions.join(",")).not.toMatch(/Delete|BypassGovernance|\*/);
        expect(
          all.some((s) => actionsOf(s).includes("kms:GenerateDataKey")),
        ).toBe(true);
      });

      test("PutMetricData is allowed only in Citadel/Arbiter", () => {
        const pmd = statements().filter((s) =>
          actionsOf(s).includes("cloudwatch:PutMetricData"),
        );
        expect(pmd).toHaveLength(1);
        expect(
          pmd[0].Condition?.StringEquals?.["cloudwatch:namespace"],
        ).toEqual("Citadel/Arbiter");
      });
    });
  });

  describe("outputs for the go-live check (CIT-615)", () => {
    const outputs = () =>
      template.toJSON().Outputs as Record<
        string,
        { Value: unknown; Description?: string }
      >;

    test.each([
      ["LedgerExportBucketName", "LedgerExportBucket"],
      ["LedgerExportKeyArn", "LedgerExportKey"],
      ["LedgerExportFunctionName", "LedgerExportFunction"],
    ])("%s refers to the %s resource", (name, resource) => {
      const out = outputs()[name];
      expect(out).toBeDefined();
      expect(JSON.stringify(out.Value)).toContain(resource);
    });

    test("LedgerExportStateParameterName is the state parameter the function is given", () => {
      expect(outputs().LedgerExportStateParameterName.Value).toBe(
        "/citadel/test/ledger-export/state",
      );
    });

    test("LedgerTableName is the governance ledger table", () => {
      const out = outputs().LedgerTableName;
      expect(out).toBeDefined();
      expect(JSON.stringify(out.Value)).toContain("GovernanceLedgerTable");
    });

    test("every output has a description", () => {
      for (const name of [
        "LedgerExportBucketName",
        "LedgerExportKeyArn",
        "LedgerExportStateParameterName",
        "LedgerExportFunctionName",
        "LedgerTableName",
      ]) {
        expect(outputs()[name].Description).toBeTruthy();
      }
    });
  });

  describe("alarms", () => {
    const find = (name: string) =>
      Object.values(resources).find(
        (r) =>
          r.Type === "AWS::CloudWatch::Alarm" &&
          r.Properties?.AlarmName === name,
      );

    test("export-lag alarm: Maximum lag over 36h for 4 consecutive 6h periods; missing data is not a breach", () => {
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        AlarmName: "citadel-ledger-export-lag-test",
        Namespace: "Citadel/Arbiter",
        MetricName: "LedgerExportLagSeconds",
        Dimensions: [{ Name: "Component", Value: "LedgerExport" }],
        Statistic: "Maximum",
        Period: 21600,
        Threshold: 129600,
        EvaluationPeriods: 4,
        DatapointsToAlarm: 4,
        ComparisonOperator: "GreaterThanThreshold",
        TreatMissingData: "missing",
      });
    });

    test("export-lag alarm keeps its logical id (updated in place, not replaced)", () => {
      const ids = Object.entries(resources)
        .filter(
          ([, r]) =>
            r.Type === "AWS::CloudWatch::Alarm" &&
            r.Properties?.AlarmName === "citadel-ledger-export-lag-test",
        )
        .map(([id]) => id);
      expect(ids).toHaveLength(1);
      expect(ids[0]).toMatch(/^LedgerExportLagAlarm[0-9A-F]{8}$/);
      expect(ids[0]).toBe(PRE_CHANGE_LAG_ALARM_LOGICAL_ID);
    });

    test("export-lag alarm runs its notification action on INSUFFICIENT_DATA too", () => {
      const props = find("citadel-ledger-export-lag-test")!.Properties!;
      expect((props.AlarmActions ?? []).length).toBeGreaterThan(0);
      expect(props.InsufficientDataActions).toEqual(props.AlarmActions);
    });

    test("export-lag alarm: the same holds when the platform alarm topic is wired", () => {
      const t = Template.fromStack(buildStack({ platformAlarmTopic: true }));
      const alarm = Object.values(
        t.toJSON().Resources as Record<string, Resource>,
      ).find(
        (r) =>
          r.Type === "AWS::CloudWatch::Alarm" &&
          r.Properties?.AlarmName === "citadel-ledger-export-lag-test",
      )!;
      expect(JSON.stringify(alarm.Properties?.AlarmActions)).toContain(
        "PlatformAlarmTopic",
      );
      expect(alarm.Properties?.InsufficientDataActions).toEqual(
        alarm.Properties?.AlarmActions,
      );
    });

    test("error alarm gets no INSUFFICIENT_DATA action (its missing data is not a breach)", () => {
      expect(
        find("citadel-ledger-export-errors-test")!.Properties
          ?.InsufficientDataActions,
      ).toBeUndefined();
    });

    test("error alarm fires on a single failed run", () => {
      template.hasResourceProperties("AWS::CloudWatch::Alarm", {
        AlarmName: "citadel-ledger-export-errors-test",
        MetricName: "Errors",
        Threshold: 1,
        EvaluationPeriods: 1,
        ComparisonOperator: "GreaterThanOrEqualToThreshold",
        TreatMissingData: "notBreaching",
      });
    });

    test.each([
      ["citadel-ledger-export-lag-test", "citadel-ledger-export-lag"],
      ["citadel-ledger-export-errors-test", "citadel-ledger-export-errors"],
    ])("%s has an action and links to its runbook", (name, anchor) => {
      const alarm = find(name);
      expect(alarm).toBeDefined();
      expect((alarm!.Properties?.AlarmActions ?? []).length).toBeGreaterThan(0);
      expect(JSON.stringify(alarm!.Properties?.AlarmDescription)).toContain(
        `RUNBOOKS.md#${anchor}`,
      );
    });
  });
});

describe("ArbiterStack — ledger export knobs", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  test("LEDGER_EXPORT_LOCK_MODE=compliance and a custom retention are honoured", () => {
    process.env.LEDGER_EXPORT_LOCK_MODE = "compliance";
    process.env.LEDGER_EXPORT_RETENTION_DAYS = "3650";
    const t = Template.fromStack(buildStack());
    t.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: Match.stringLikeRegexp("^citadel-ledger-export-test-"),
      ObjectLockConfiguration: {
        ObjectLockEnabled: "Enabled",
        Rule: { DefaultRetention: { Mode: "COMPLIANCE", Days: 3650 } },
      },
    });
  });

  test("LEDGER_EXPORT_LOCK_MODE=GOVERNANCE (explicit, any case) gives a GOVERNANCE default retention", () => {
    process.env.LEDGER_EXPORT_LOCK_MODE = "GOVERNANCE";
    const t = Template.fromStack(buildStack());
    t.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: Match.stringLikeRegexp("^citadel-ledger-export-test-"),
      ObjectLockConfiguration: {
        ObjectLockEnabled: "Enabled",
        Rule: { DefaultRetention: { Mode: "GOVERNANCE", Days: 2555 } },
      },
    });
  });

  test("LEDGER_EXPORT_LOCK_MODE=COMPLIANCE (upper case) gives a COMPLIANCE default retention", () => {
    process.env.LEDGER_EXPORT_LOCK_MODE = "COMPLIANCE";
    const t = Template.fromStack(buildStack());
    t.hasResourceProperties("AWS::S3::Bucket", {
      BucketName: Match.stringLikeRegexp("^citadel-ledger-export-test-"),
      ObjectLockConfiguration: {
        ObjectLockEnabled: "Enabled",
        Rule: { DefaultRetention: { Mode: "COMPLIANCE", Days: 2555 } },
      },
    });
  });

  test.each([[undefined], [""], ["  "]])(
    "an unset or empty LEDGER_EXPORT_LOCK_MODE (%j) defaults to GOVERNANCE",
    (value) => {
      if (value === undefined) delete process.env.LEDGER_EXPORT_LOCK_MODE;
      else process.env.LEDGER_EXPORT_LOCK_MODE = value;
      const t = Template.fromStack(buildStack());
      t.hasResourceProperties("AWS::S3::Bucket", {
        BucketName: Match.stringLikeRegexp("^citadel-ledger-export-test-"),
        ObjectLockConfiguration: {
          Rule: { DefaultRetention: { Mode: "GOVERNANCE" } },
        },
      });
    },
  );

  test("the lock mode does not change the function's IAM statements", () => {
    const render = (mode?: string) => {
      if (mode === undefined) delete process.env.LEDGER_EXPORT_LOCK_MODE;
      else process.env.LEDGER_EXPORT_LOCK_MODE = mode;
      const policies =
        Template.fromStack(buildStack()).findResources("AWS::IAM::Policy");
      return JSON.stringify(policies);
    };
    expect(render("compliance")).toEqual(render("governance"));
  });

  test.each([
    ["LEDGER_EXPORT_LOCK_MODE", "permanent"],
    ["LEDGER_EXPORT_LOCK_MODE", "governance-ish"],
    ["LEDGER_EXPORT_RETENTION_DAYS", "0"],
    ["LEDGER_EXPORT_RETENTION_DAYS", "abc"],
    // CIT-649: the table TTL setting is validated the same way.
    ["LEDGER_RETENTION_DAYS", "abc"],
    ["LEDGER_RETENTION_DAYS", "29"],
    ["LEDGER_RETENTION_DAYS", "3651"],
  ])(
    "an invalid %s=%s is a synth error, not a silent default",
    (key, value) => {
      process.env[key] = value;
      expect(() => Template.fromStack(buildStack())).toThrow(new RegExp(key));
    },
  );
});
