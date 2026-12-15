import * as fs from "fs";
import * as path from "path";
import { runIamEquivalence } from "../../scripts/split-gates/rails/rail6-iam-equivalence";
import {
  StackBaseline,
  NormalizedPolicyStatement,
} from "../../scripts/split-gates/types";
import { normalizePolicyStatements } from "../../scripts/split-gates/template-utils";
import { ALLOWED_SATELLITE_ADDED_STATEMENTS } from "../../scripts/split-gates/move-manifest";

function stmt(
  actions: string[],
  resources: string[],
  effect = "Allow",
): NormalizedPolicyStatement {
  return {
    effect,
    actions: [...actions].sort(),
    resources: [...resources].sort(),
    conditionKeys: [],
    conditions: [],
    notActions: [],
    notResources: [],
  } as NormalizedPolicyStatement;
}

function makeBaseline(
  lambdaRolePolicies: Record<string, NormalizedPolicyStatement[]>,
): StackBaseline {
  return {
    stackName: "citadel-backend-dev",
    capturedAt: new Date().toISOString(),
    resources: {},
    resolvers: {},
    dataSources: {},
    lambdaRolePolicies,
    exports: {},
  };
}

describe("rail 6 — IAM privilege-equivalence (positive)", () => {
  it("passes trivially with an empty move manifest", () => {
    const baseline = makeBaseline({});
    const result = runIamEquivalence(baseline, {}, []);
    expect(result.passed).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it("passes when the satellite role's statements are an exact subset of baseline", () => {
    const baseline = makeBaseline({
      RegistryAgentRecordResolverFn: [
        stmt(
          ["dynamodb:GetItem", "dynamodb:PutItem"],
          ["arn:aws:dynamodb:*:*:table/citadel-apps-dev"],
        ),
      ],
    });
    const result = runIamEquivalence(
      baseline,
      {
        RegistryAgentRecordResolverFnSat: [
          stmt(
            ["dynamodb:GetItem"],
            ["arn:aws:dynamodb:*:*:table/citadel-apps-dev"],
          ),
        ],
      },
      [
        {
          baselineLogicalId: "RegistryAgentRecordResolverFn",
          satelliteLogicalId: "RegistryAgentRecordResolverFnSat",
          satelliteStackName: "citadel-registry-dev",
        },
      ],
    );
    expect(result.passed).toBe(true);
  });

  it("CIT-125 slice A: passes when the added statement matches an allowed-added-statement entry for that satellite logical ID", () => {
    const baseline = makeBaseline({
      DesignProgressNotifier61A5E671: [
        stmt(["appsync:GraphQL"], ["arn:aws:appsync:*:*:apis/x/types/*"]),
      ],
    });
    const result = runIamEquivalence(
      baseline,
      {
        DesignProgressNotifier61A5E671: [
          stmt(["appsync:GraphQL"], ["arn:aws:appsync:*:*:apis/x/types/*"]),
          stmt(["sqs:SendMessage"], ["citadel-projects-async-dlq"]),
        ],
      },
      [
        {
          baselineLogicalId: "DesignProgressNotifier61A5E671",
          satelliteLogicalId: "DesignProgressNotifier61A5E671",
          satelliteStackName: "citadel-projects-dev",
        },
      ],
      {
        DesignProgressNotifier61A5E671: [
          stmt(["sqs:SendMessage"], ["citadel-projects-async-dlq"]),
        ],
      },
    );
    expect(result.passed).toBe(true);
    expect(result.violations).toHaveLength(0);
  });

  it("CIT-125 slice A: any OTHER broadening on an allowlisted satellite still violates", () => {
    const baseline = makeBaseline({
      DesignProgressNotifier61A5E671: [
        stmt(["appsync:GraphQL"], ["arn:aws:appsync:*:*:apis/x/types/*"]),
      ],
    });
    const result = runIamEquivalence(
      baseline,
      {
        DesignProgressNotifier61A5E671: [
          stmt(["appsync:GraphQL"], ["arn:aws:appsync:*:*:apis/x/types/*"]),
          stmt(["sqs:SendMessage"], ["citadel-projects-async-dlq"]),
          // Not allowlisted — an unrelated broadening slipped in.
          stmt(["dynamodb:DeleteItem"], ["arn:aws:dynamodb:*:*:table/x"]),
        ],
      },
      [
        {
          baselineLogicalId: "DesignProgressNotifier61A5E671",
          satelliteLogicalId: "DesignProgressNotifier61A5E671",
          satelliteStackName: "citadel-projects-dev",
        },
      ],
      {
        DesignProgressNotifier61A5E671: [
          stmt(["sqs:SendMessage"], ["citadel-projects-async-dlq"]),
        ],
      },
    );
    expect(result.passed).toBe(false);
    expect(
      result.violations.some((v) => v.message.includes("dynamodb:DeleteItem")),
    ).toBe(true);
  });
});

describe("rail 6 — IAM privilege-equivalence (negative: doctored broadened statement must FAIL correctly)", () => {
  it("FAILS when the satellite role adds an action not present in baseline", () => {
    const baseline = makeBaseline({
      AgentImportResolverFn: [
        stmt(
          ["secretsmanager:GetSecretValue"],
          ["arn:aws:secretsmanager:*:*:secret:citadel/agent-import/*"],
        ),
      ],
    });
    const result = runIamEquivalence(
      baseline,
      {
        AgentImportResolverFnSat: [
          stmt(
            ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"],
            ["arn:aws:secretsmanager:*:*:secret:citadel/agent-import/*"],
          ),
        ],
      },
      [
        {
          baselineLogicalId: "AgentImportResolverFn",
          satelliteLogicalId: "AgentImportResolverFnSat",
          satelliteStackName: "citadel-registry-dev",
        },
      ],
    );
    expect(result.passed).toBe(false);
    expect(
      result.violations.some(
        (v) =>
          v.logicalId === "AgentImportResolverFnSat" &&
          /not covered by the baseline/.test(v.message),
      ),
    ).toBe(true);
  });

  it("FAILS when the satellite role widens Resource from a scoped ARN to a wildcard", () => {
    const baseline = makeBaseline({
      AgentImportResolverFn: [
        stmt(
          ["sts:AssumeRole"],
          ["arn:aws:iam::123456789012:role/citadel-import-scoped"],
        ),
      ],
    });
    const result = runIamEquivalence(
      baseline,
      {
        AgentImportResolverFnSat: [stmt(["sts:AssumeRole"], ["*"])],
      },
      [
        {
          baselineLogicalId: "AgentImportResolverFn",
          satelliteLogicalId: "AgentImportResolverFnSat",
          satelliteStackName: "citadel-registry-dev",
        },
      ],
    );
    expect(result.passed).toBe(false);
    expect(
      result.violations.some((v) => v.logicalId === "AgentImportResolverFnSat"),
    ).toBe(true);
  });

  it("FAILS when no baseline policy exists for the mapped Lambda", () => {
    const baseline = makeBaseline({});
    const result = runIamEquivalence(
      baseline,
      { SomeSatFn: [stmt(["dynamodb:Query"], ["*"])] },
      [
        {
          baselineLogicalId: "MissingBaselineFn",
          satelliteLogicalId: "SomeSatFn",
          satelliteStackName: "citadel-registry-dev",
        },
      ],
    );
    expect(result.passed).toBe(false);
    expect(
      result.violations.some((v) => v.logicalId === "MissingBaselineFn"),
    ).toBe(true);
  });

  // Regression test for finding ef02d366: a manifest entry whose
  // satelliteLogicalId is absent from the satellite-derived
  // lambdaRolePolicies map (e.g. because the satellite template was
  // synthesized stale, or the moved Lambda's construct ID drifted) must
  // FAIL LOUD naming the missing entry — it must NEVER be treated as "zero
  // statements, therefore trivially covered" and pass. This simulates
  // removing one manifest entry's logical ID from a fixture template: the
  // satelliteLambdaPolicies map here plays the role of "what was actually
  // found by parsing the satellite templates", and
  // AgentImportResolverFnSat is simply never populated in it — as if its
  // template were stale/missing the moved Lambda.
  it("FAILS LOUD when a manifest entry's satellite logical ID is entirely absent from the satellite templates (finding ef02d366 regression)", () => {
    const baseline = makeBaseline({
      AgentImportResolverFn: [
        stmt(
          ["secretsmanager:GetSecretValue"],
          ["arn:aws:secretsmanager:*:*:secret:citadel/agent-import/*"],
        ),
      ],
      RegistryAgentRecordResolverFn: [
        stmt(
          ["dynamodb:GetItem"],
          ["arn:aws:dynamodb:*:*:table/citadel-apps-dev"],
        ),
      ],
    });
    // Only RegistryAgentRecordResolverFnSat was found in the (fixture)
    // satellite templates — AgentImportResolverFnSat is completely absent,
    // simulating a manifest entry that got "lost" (e.g. stale dist/synth or
    // a construct-ID drift), NOT a Lambda with zero IAM statements.
    const satelliteLambdaPolicies: Record<string, NormalizedPolicyStatement[]> =
      {
        RegistryAgentRecordResolverFnSat: [
          stmt(
            ["dynamodb:GetItem"],
            ["arn:aws:dynamodb:*:*:table/citadel-apps-dev"],
          ),
        ],
      };
    const result = runIamEquivalence(baseline, satelliteLambdaPolicies, [
      {
        baselineLogicalId: "AgentImportResolverFn",
        satelliteLogicalId: "AgentImportResolverFnSat",
        satelliteStackName: "citadel-registry-dev",
      },
      {
        baselineLogicalId: "RegistryAgentRecordResolverFn",
        satelliteLogicalId: "RegistryAgentRecordResolverFnSat",
        satelliteStackName: "citadel-registry-dev",
      },
    ]);
    expect(result.passed).toBe(false);
    // Names the missing entry explicitly rather than silently contributing
    // zero violations for it.
    expect(
      result.violations.some(
        (v) =>
          v.logicalId === "AgentImportResolverFnSat" &&
          /NOT FOUND/.test(v.message) &&
          /AgentImportResolverFn/.test(v.message),
      ),
    ).toBe(true);
    // The found entry must still pass on its own merits — this proves the
    // fix doesn't just fail everything, it correctly isolates the missing
    // entry.
    expect(
      result.violations.some(
        (v) => v.logicalId === "RegistryAgentRecordResolverFnSat",
      ),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// CIT-692: rail 6 compares condition operators, keys and values, and reads
// NotAction / NotResource as what they are. These tests start from raw
// CloudFormation policy documents so the normaliser and the rail are
// exercised together, the way run-rails.ts uses them.
// ---------------------------------------------------------------------------

type RawStatement = Record<string, unknown>;

function doc(...statements: RawStatement[]): unknown {
  return { Version: "2012-10-17", Statement: statements };
}

const BOUNDARY_ARN = "arn:aws:iam::000000000000:policy/citadel-agent-boundary";
const ROLE_ARN = "arn:aws:iam::000000000000:role/citadel-agent-*";

function allowRole(extra: RawStatement = {}): RawStatement {
  return {
    Effect: "Allow",
    Action: "iam:CreateRole",
    Resource: ROLE_ARN,
    Condition: {
      StringEquals: { "iam:PermissionsBoundary": BOUNDARY_ARN },
      ...((extra.Condition as Record<string, unknown>) ?? {}),
    },
    ...Object.fromEntries(
      Object.entries(extra).filter(([k]) => k !== "Condition"),
    ),
  };
}

function rail6(
  baselineStatements: RawStatement[],
  satelliteStatements: RawStatement[],
  allowedAdded: RawStatement[] = [],
) {
  const baseline = makeBaseline({
    MovedFn: normalizePolicyStatements(doc(...baselineStatements)),
  });
  return runIamEquivalence(
    baseline,
    { MovedFnSat: normalizePolicyStatements(doc(...satelliteStatements)) },
    [
      {
        baselineLogicalId: "MovedFn",
        satelliteLogicalId: "MovedFnSat",
        satelliteStackName: "citadel-registry-dev",
      },
    ],
    allowedAdded.length > 0
      ? { MovedFnSat: normalizePolicyStatements(doc(...allowedAdded)) }
      : {},
  );
}

describe("CIT-692 normaliser keeps what rail 6 must compare", () => {
  it("records each condition as operator, key and value", () => {
    const [a] = normalizePolicyStatements(doc(allowRole()));
    const [b] = normalizePolicyStatements(
      doc(
        allowRole({
          Condition: {
            StringEquals: { "iam:PermissionsBoundary": `${BOUNDARY_ARN}-x` },
          },
        }),
      ),
    );
    expect(a.conditions).not.toEqual(b.conditions);
    expect(a.conditions.join("\n")).toContain(BOUNDARY_ARN);
  });

  it("treats the order of values inside a condition as irrelevant", () => {
    const [a] = normalizePolicyStatements(
      doc({
        Effect: "Allow",
        Action: "sts:AssumeRole",
        Resource: "*",
        Condition: { StringEquals: { "sts:ExternalId": ["a", "b"] } },
      }),
    );
    const [b] = normalizePolicyStatements(
      doc({
        Effect: "Allow",
        Action: "sts:AssumeRole",
        Resource: "*",
        Condition: { StringEquals: { "sts:ExternalId": ["b", "a"] } },
      }),
    );
    expect(a.conditions).toEqual(b.conditions);
  });

  it("keeps NotAction and NotResource apart from Action and Resource", () => {
    const [s] = normalizePolicyStatements(
      doc({
        Effect: "Allow",
        NotAction: ["iam:*", "organizations:*"],
        NotResource: "arn:aws:s3:::keep-out/*",
      }),
    );
    expect(s.actions).toEqual([]);
    expect(s.resources).toEqual([]);
    expect(s.notActions).toEqual(["iam:*", "organizations:*"]);
    expect(s.notResources).toEqual(["arn:aws:s3:::keep-out/*"]);
  });
});

describe("CIT-692 rail 6 compares conditions", () => {
  it("passes when the satellite statement equals the baseline statement", () => {
    expect(rail6([allowRole()], [allowRole()]).passed).toBe(true);
  });

  it("passes when the satellite lists the same condition values in another order", () => {
    const two = (v: string[]) => ({
      Effect: "Allow",
      Action: "sts:AssumeRole",
      Resource: ROLE_ARN,
      Condition: { StringEquals: { "sts:ExternalId": v } },
    });
    expect(rail6([two(["a", "b"])], [two(["b", "a"])]).passed).toBe(true);
  });

  it("passes when the satellite adds a condition (a narrower grant)", () => {
    const narrower = allowRole({
      Condition: { Bool: { "aws:SecureTransport": "true" } },
    });
    expect(rail6([allowRole()], [narrower]).passed).toBe(true);
  });

  it("FAILS when the satellite drops the PermissionsBoundary condition", () => {
    const dropped = {
      Effect: "Allow",
      Action: "iam:CreateRole",
      Resource: ROLE_ARN,
    };
    const result = rail6([allowRole()], [dropped]);
    expect(result.passed).toBe(false);
    expect(result.violations[0].message).toMatch(/not covered/);
  });

  it("FAILS when the satellite drops the ExternalId condition", () => {
    const withExt = {
      Effect: "Allow",
      Action: "sts:AssumeRole",
      Resource: ROLE_ARN,
      Condition: { StringEquals: { "sts:ExternalId": "citadel" } },
    };
    const without = { ...withExt, Condition: undefined };
    expect(rail6([withExt], [without]).passed).toBe(false);
  });

  it("FAILS when a condition value is weakened to a wildcard", () => {
    const weaker = allowRole({
      Condition: { StringEquals: { "iam:PermissionsBoundary": "*" } },
    });
    // allowRole spreads extra conditions after the default, so the value is replaced.
    expect(rail6([allowRole()], [weaker]).passed).toBe(false);
  });

  it("FAILS when a condition value changes to another policy", () => {
    const other = allowRole({
      Condition: {
        StringEquals: { "iam:PermissionsBoundary": `${BOUNDARY_ARN}-other` },
      },
    });
    expect(rail6([allowRole()], [other]).passed).toBe(false);
  });

  it("FAILS when a condition operator is relaxed (StringEquals to StringLike)", () => {
    const like = {
      Effect: "Allow",
      Action: "iam:CreateRole",
      Resource: ROLE_ARN,
      Condition: { StringLike: { "iam:PermissionsBoundary": BOUNDARY_ARN } },
    };
    expect(rail6([allowRole()], [like]).passed).toBe(false);
  });

  it("applies the same condition check to an allowed-added statement", () => {
    const added = allowRole();
    const droppedAdded = {
      Effect: "Allow",
      Action: "iam:CreateRole",
      Resource: ROLE_ARN,
    };
    // Baseline holds a different statement, so only the allowlist can cover it.
    const baseline = [
      { Effect: "Allow", Action: "s3:GetObject", Resource: "*" },
    ];
    expect(rail6(baseline, [added], [added]).passed).toBe(true);
    expect(rail6(baseline, [droppedAdded], [added]).passed).toBe(false);
  });

  it("FAILS closed when a baseline statement has condition keys but no recorded values", () => {
    const legacy: NormalizedPolicyStatement = {
      effect: "Allow",
      actions: ["iam:CreateRole"],
      resources: [ROLE_ARN],
      conditionKeys: ["StringEquals:iam:PermissionsBoundary"],
    } as NormalizedPolicyStatement;
    const result = runIamEquivalence(
      makeBaseline({ MovedFn: [legacy] }),
      { MovedFnSat: normalizePolicyStatements(doc(allowRole())) },
      [
        {
          baselineLogicalId: "MovedFn",
          satelliteLogicalId: "MovedFnSat",
          satelliteStackName: "citadel-registry-dev",
        },
      ],
    );
    expect(result.passed).toBe(false);
  });
});

describe("CIT-692 rail 6 reads NotAction and NotResource as what they are", () => {
  const allowAction = {
    Effect: "Allow",
    Action: "s3:GetObject",
    Resource: "arn:aws:s3:::b/*",
  };

  it("FAILS when the satellite turns Action into NotAction", () => {
    const flipped = {
      Effect: "Allow",
      NotAction: "s3:GetObject",
      Resource: "arn:aws:s3:::b/*",
    };
    expect(rail6([allowAction], [flipped]).passed).toBe(false);
  });

  it("FAILS when the satellite turns Resource into NotResource", () => {
    const flipped = {
      Effect: "Allow",
      Action: "s3:GetObject",
      NotResource: "arn:aws:s3:::b/*",
    };
    expect(rail6([allowAction], [flipped]).passed).toBe(false);
  });

  it("FAILS when the satellite turns a NotAction grant into an Action grant", () => {
    const base = { Effect: "Allow", NotAction: "iam:*", Resource: "*" };
    const flipped = { Effect: "Allow", Action: "iam:*", Resource: "*" };
    expect(rail6([base], [flipped]).passed).toBe(false);
  });

  it("passes when a NotAction grant is unchanged", () => {
    const base = { Effect: "Allow", NotAction: "iam:*", Resource: "*" };
    expect(rail6([base], [{ ...base }]).passed).toBe(true);
  });

  it("passes when the satellite NotAction excludes more than the baseline", () => {
    const base = { Effect: "Allow", NotAction: "iam:*", Resource: "*" };
    const narrower = {
      Effect: "Allow",
      NotAction: ["iam:*", "organizations:*"],
      Resource: "*",
    };
    expect(rail6([base], [narrower]).passed).toBe(true);
  });

  it("FAILS when the satellite NotAction excludes less than the baseline", () => {
    const base = {
      Effect: "Allow",
      NotAction: ["iam:*", "organizations:*"],
      Resource: "*",
    };
    const wider = { Effect: "Allow", NotAction: "iam:*", Resource: "*" };
    expect(rail6([base], [wider]).passed).toBe(false);
  });

  it("FAILS when the satellite NotResource excludes less than the baseline", () => {
    const base = {
      Effect: "Allow",
      Action: "sts:AssumeRole",
      NotResource: ["arn:a", "arn:b"],
    };
    const wider = { ...base, NotResource: ["arn:a"] };
    expect(rail6([base], [wider]).passed).toBe(false);
  });
});

describe("CIT-692 rail 6 reads Deny statements by what they take away", () => {
  const deny = {
    Effect: "Deny",
    Action: ["lambda:InvokeFunction"],
    Resource: "arn:aws:lambda:*:000000000000:function:*",
    Condition: { StringEquals: { "aws:ResourceTag/Project": "Citadel" } },
  };

  it("passes when the satellite Deny is identical", () => {
    expect(rail6([deny], [{ ...deny }]).passed).toBe(true);
  });

  it("FAILS when the satellite Deny gains a condition (it denies less)", () => {
    const narrowed = {
      ...deny,
      Condition: {
        StringEquals: { "aws:ResourceTag/Project": "Citadel" },
        Bool: { "aws:SecureTransport": "true" },
      },
    };
    expect(rail6([deny], [narrowed]).passed).toBe(false);
  });

  it("FAILS when the satellite Deny changes the tag value it matches", () => {
    const other = {
      ...deny,
      Condition: { StringEquals: { "aws:ResourceTag/Project": "Other" } },
    };
    expect(rail6([deny], [other]).passed).toBe(false);
  });

  it("FAILS when the satellite Deny lists fewer actions (it denies less)", () => {
    const base = { ...deny, Action: ["lambda:InvokeFunction", "lambda:Get*"] };
    expect(rail6([base], [deny]).passed).toBe(false);
  });

  it("passes when the satellite Deny drops a condition (it denies more)", () => {
    const broader = { ...deny, Condition: undefined };
    expect(rail6([deny], [broader]).passed).toBe(true);
  });
});

describe("CIT-692 committed split-gates data carries condition values", () => {
  it.each(["dev", "test"])(
    "baseline %s: every statement with condition keys also records condition values",
    (env) => {
      const file = path.join(
        __dirname,
        "..",
        "..",
        "split-baseline",
        `citadel-backend-${env}.json`,
      );
      const parsed = JSON.parse(
        fs.readFileSync(file, "utf-8"),
      ) as StackBaseline;
      const lacking: string[] = [];
      for (const [fn, statements] of Object.entries(
        parsed.lambdaRolePolicies,
      )) {
        for (const s of statements) {
          if (s.conditionKeys.length > 0 && !(s.conditions?.length > 0)) {
            lacking.push(fn);
          }
        }
      }
      expect(lacking).toEqual([]);
    },
  );

  it("the allowed-added statements in move-manifest.ts record condition values", () => {
    for (const [fn, statements] of Object.entries(
      ALLOWED_SATELLITE_ADDED_STATEMENTS,
    )) {
      for (const s of statements) {
        if (s.conditionKeys.length > 0) {
          expect([fn, s.conditions.length > 0]).toEqual([fn, true]);
        }
      }
    }
  });

  it("a satellite PutMetricData statement without the namespace condition is not covered by the allowlist", () => {
    const fn = "RegistryAgentRecordResolverFunction5D7EA0BC";
    const bare = {
      Effect: "Allow",
      Action: "cloudwatch:PutMetricData",
      Resource: "*",
    };
    const withNamespace = {
      ...bare,
      Condition: {
        StringEquals: { "cloudwatch:namespace": "Citadel/Registry" },
      },
    };
    const run = (statement: RawStatement) =>
      runIamEquivalence(
        makeBaseline({ [fn]: [] }),
        { [fn]: normalizePolicyStatements(doc(statement)) },
        [
          {
            baselineLogicalId: fn,
            satelliteLogicalId: fn,
            satelliteStackName: "citadel-registry-dev",
          },
        ],
        ALLOWED_SATELLITE_ADDED_STATEMENTS,
      );
    expect(run(withNamespace).passed).toBe(true);
    expect(run(bare).passed).toBe(false);
    expect(
      run({
        ...bare,
        Condition: { StringEquals: { "cloudwatch:namespace": "Other" } },
      }).passed,
    ).toBe(false);
  });
});
