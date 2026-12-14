/**
 * CIT-565 — composite alarms that group the telemetry stack's SLO alarms per
 * subsystem (workflow, api, cost, governance).
 *
 * A composite is a roll-up: it is in ALARM while any member is. It carries no
 * action of its own, because every member already notifies the alarm topic and
 * a second notification per incident would be noise. A composite that paged
 * differently from its members needs a second topic, which is a separate
 * decision (docs/adr/0001-per-environment-alarm-thresholds.md).
 *
 * What this suite pins:
 *   - the four composites exist, with the membership below;
 *   - every member a composite names is an alarm in the same template;
 *   - every SLO alarm of the stack sits in exactly one composite, so adding an
 *     alarm without placing it in a subsystem fails here;
 *   - the composites add no cdk-nag finding;
 *   - the dashboard shows the roll-up and the runbook anchor exists.
 */
import * as fs from "fs";
import * as path from "path";
import { Template } from "aws-cdk-lib/assertions";
import { AwsSolutionsChecks } from "cdk-nag";
import { SLO_SUBSYSTEMS } from "../lib/slo-subsystems";
import { createTelemetryTestStack } from "./helpers/telemetry-stack-fixture";

type Resource = { Type: string; Properties?: Record<string, unknown> };

/** Pinned on purpose: moving an alarm between subsystems is a deliberate act. */
const EXPECTED: Record<string, string[]> = {
  workflow: [
    "citadel-workflow-node-failure",
    "citadel-workflow-queue-wait",
    "citadel-dlq-not-empty",
    "citadel-dlq-not-empty-shared",
  ],
  api: [
    "citadel-appsync-5xx",
    "citadel-apps-meta-reconciler",
    "citadel-provisioner-role-sweeper",
    "citadel-deploy-smoke-failed",
  ],
  cost: [
    "citadel-cost-reconciler-stalled",
    "citadel-cost-drift-high",
    "citadel-model-prices-stale",
  ],
  governance: [
    "citadel-eval-drift",
    "citadel-role-gate-mode-unresolved",
    "citadel-live-membership-mode-unresolved",
    "citadel-platform-admin-cross-org-write",
    "citadel-release-dispatch-would-block",
    "citadel-separation-of-duties-would-block",
    "citadel-ledger-write-error",
  ],
};

const RUNBOOKS = fs.readFileSync(
  path.join(__dirname, "..", "..", "docs", "RUNBOOKS.md"),
  "utf8",
);

function resourcesOfType(template: Template, type: string) {
  return template.findResources(type) as Record<string, Resource>;
}

/** Logical ids named by `Fn::GetAtt` anywhere inside a CloudFormation value. */
export function referencedLogicalIds(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(referencedLogicalIds);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const getAtt = record["Fn::GetAtt"];
    if (Array.isArray(getAtt) && typeof getAtt[0] === "string") {
      return [getAtt[0]];
    }
    return Object.values(record).flatMap(referencedLogicalIds);
  }
  return [];
}

/** Literal text of a rule, with every reference replaced by `<ref>`. */
function ruleText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(ruleText).join("");
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("Fn::Join" in record) {
      const [sep, parts] = record["Fn::Join"] as [string, unknown[]];
      return parts.map(ruleText).join(sep);
    }
    return "<ref>";
  }
  return "";
}

/**
 * Members a composite names that are not alarms of the template. The single
 * predicate shared by the real assertion and the bite proof below.
 */
export function danglingMembers(
  composite: Resource,
  alarms: Record<string, Resource>,
): string[] {
  return referencedLogicalIds(composite.Properties?.AlarmRule).filter(
    (id) => !(id in alarms) || alarms[id].Type !== "AWS::CloudWatch::Alarm",
  );
}

describe.each(["dev", "prod"])(
  "TelemetryStack SLO composite alarms (%s)",
  (environment) => {
    let template: Template;
    let alarms: Record<string, Resource>;
    let composites: Record<string, Resource>;
    const compositeId = (subsystem: string) => {
      const found = Object.entries(composites).find(
        ([, c]) =>
          c.Properties?.AlarmName === `citadel-slo-${subsystem}-${environment}`,
      );
      expect(found).toBeDefined();
      return found![0];
    };
    const nameOf = (logicalId: string) =>
      alarms[logicalId].Properties?.AlarmName as string;

    beforeAll(() => {
      ({ template } = createTelemetryTestStack(environment));
      alarms = resourcesOfType(template, "AWS::CloudWatch::Alarm");
      composites = resourcesOfType(template, "AWS::CloudWatch::CompositeAlarm");
    });

    test("creates exactly one composite per subsystem", () => {
      const names = Object.values(composites)
        .map((c) => c.Properties?.AlarmName as string)
        .sort();
      expect(names).toEqual(
        Object.keys(EXPECTED)
          .map((s) => `citadel-slo-${s}-${environment}`)
          .sort(),
      );
    });

    test.each(Object.keys(EXPECTED))(
      "%s composite references only alarms that exist in the stack",
      (subsystem) => {
        const composite = composites[compositeId(subsystem)];
        expect(
          referencedLogicalIds(composite.Properties?.AlarmRule),
        ).not.toEqual([]);
        expect(danglingMembers(composite, alarms)).toEqual([]);
      },
    );

    test.each(Object.keys(EXPECTED))(
      "%s composite has the pinned members",
      (subsystem) => {
        const composite = composites[compositeId(subsystem)];
        const members = referencedLogicalIds(composite.Properties?.AlarmRule)
          .map((id) => nameOf(id).replace(new RegExp(`-${environment}$`), ""))
          .sort();
        expect(members).toEqual([...EXPECTED[subsystem]].sort());
      },
    );

    test.each(Object.keys(EXPECTED))(
      "%s composite is in ALARM when any member is (OR of ALARM states)",
      (subsystem) => {
        const text = ruleText(
          composites[compositeId(subsystem)].Properties?.AlarmRule,
        );
        const members = EXPECTED[subsystem].length;
        expect(text.match(/ALARM\("<ref>"\)/g)).toHaveLength(members);
        expect(text.match(/ OR /g)).toHaveLength(members - 1);
        expect(text).not.toMatch(/ AND |NOT /);
      },
    );

    test("every alarm of the stack is a member of exactly one composite", () => {
      const counts = new Map<string, number>();
      for (const c of Object.values(composites)) {
        for (const id of referencedLogicalIds(c.Properties?.AlarmRule)) {
          counts.set(id, (counts.get(id) ?? 0) + 1);
        }
      }
      expect([...counts.values()].every((n) => n === 1)).toBe(true);
      expect([...counts.keys()].sort()).toEqual(Object.keys(alarms).sort());
    });

    test("composites carry no action: the members already notify", () => {
      for (const c of Object.values(composites)) {
        expect(c.Properties?.AlarmActions).toBeUndefined();
        expect(c.Properties?.OKActions).toBeUndefined();
        expect(c.Properties?.InsufficientDataActions).toBeUndefined();
      }
    });

    test("every composite description links an existing runbook anchor", () => {
      for (const c of Object.values(composites)) {
        const description = c.Properties?.AlarmDescription as string;
        const anchor = description.match(/RUNBOOKS\.md#([a-z0-9-]+)/)?.[1];
        expect(anchor).toBeDefined();
        expect(RUNBOOKS).toContain(`<a id="${anchor}"></a>`);
      }
    });

    test("the platform-health dashboard shows every composite", () => {
      const body = JSON.stringify(
        resourcesOfType(template, "AWS::CloudWatch::Dashboard"),
      );
      for (const subsystem of Object.keys(EXPECTED)) {
        expect(body).toContain(`citadel-slo-${subsystem}-${environment}`);
      }
    });
  },
);

describe("SLO_SUBSYSTEMS", () => {
  test("lists the same membership as the pinned expectation", () => {
    const actual = Object.fromEntries(
      SLO_SUBSYSTEMS.map((s) => [s.id, [...s.alarms]]),
    );
    expect(actual).toEqual(EXPECTED);
  });
});

describe("cdk-nag", () => {
  test("the composites add no AwsSolutions finding", () => {
    const { stack } = createTelemetryTestStack("dev");
    const report = new AwsSolutionsChecks(stack.node.root).validateScope(
      stack.node.root,
    );
    // The pack ran over this stack: it still reports findings on other
    // resources (their suppressions live in bin/app.ts), so an empty result
    // for the composites is not an empty scan.
    expect(report.violations.length).toBeGreaterThan(0);
    const onComposites = report.violations.filter((v) =>
      v.violatingResources.some((r) =>
        /Slo\w*CompositeAlarm/.test(r.constructPath ?? ""),
      ),
    );
    expect(onComposites.map((v) => v.ruleName)).toEqual([]);
  });
});

describe("bite proof", () => {
  test("danglingMembers reports a composite that names a missing alarm", () => {
    const alarms: Record<string, Resource> = {
      RealAlarm: { Type: "AWS::CloudWatch::Alarm" },
    };
    const composite: Resource = {
      Type: "AWS::CloudWatch::CompositeAlarm",
      Properties: {
        AlarmRule: {
          "Fn::Join": [
            "",
            [
              "ALARM(",
              { "Fn::GetAtt": ["RealAlarm", "Arn"] },
              ") OR ALARM(",
              { "Fn::GetAtt": ["GhostAlarm", "Arn"] },
              ")",
            ],
          ],
        },
      },
    };
    expect(danglingMembers(composite, alarms)).toEqual(["GhostAlarm"]);
  });

  test("danglingMembers reports a member that is not an alarm", () => {
    const alarms: Record<string, Resource> = {
      Topic: { Type: "AWS::SNS::Topic" },
    };
    const composite: Resource = {
      Type: "AWS::CloudWatch::CompositeAlarm",
      Properties: { AlarmRule: { "Fn::GetAtt": ["Topic", "Arn"] } },
    };
    expect(danglingMembers(composite, alarms)).toEqual(["Topic"]);
  });
});
