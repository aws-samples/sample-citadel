/**
 * Tests for the IAM-backed trust-path attestation core in
 * backend/src/utils/trust-path.ts: effective-permission inspection of an
 * imported agent's execution role, the comparison against the manifest's
 * permission claims, and the computeTrustPath integration.
 *
 * The IAM client is always a hand-rolled stub, so no test reaches live AWS.
 */
import {
  GetPolicyCommand,
  GetPolicyVersionCommand,
  GetRoleCommand,
  GetRolePolicyCommand,
  IAMClient,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
} from "@aws-sdk/client-iam";
import {
  TrustPathInspectionError,
  compareClaimsToEffective,
  computeTrustPath,
  extractManifestPermissionClaims,
  inspectRoleEffectivePermissions,
  type EffectivePermissionsSummary,
} from "../trust-path";

const ROLE_ARN = "arn:aws:iam::123456789012:role/imported-agent-role";
const MANAGED_ARN = "arn:aws:iam::aws:policy/ReadOnlyThing";

function doc(
  statements: Array<Record<string, unknown>>,
  encode = false,
): string {
  const json = JSON.stringify({ Version: "2012-10-17", Statement: statements });
  return encode ? encodeURIComponent(json) : json;
}

interface World {
  inline?: Record<string, string>;
  attached?: Array<{ arn: string; document: string }>;
  /** Pages for ListAttachedRolePolicies; overrides `attached` when set. */
  attachedPages?: string[][];
  denyAction?: string;
}

function accessDenied(action: string): Error {
  const err = new Error(
    `User is not authorized to perform: ${action}`,
  ) as Error & { name: string };
  err.name = "AccessDenied";
  return err;
}

function iam(world: World): { client: IAMClient; send: jest.Mock } {
  const send = jest.fn(async (command: unknown) => {
    const denyFor = (name: string, action: string) => {
      if (world.denyAction === action) throw accessDenied(action);
      return name;
    };
    if (command instanceof GetRoleCommand) {
      denyFor("GetRole", "iam:GetRole");
      return {
        Role: {
          RoleName: "imported-agent-role",
          AssumeRolePolicyDocument: encodeURIComponent(
            JSON.stringify({
              Statement: [
                {
                  Effect: "Allow",
                  Principal: { AWS: "arn:aws:iam::999999999999:root" },
                  Action: "sts:AssumeRole",
                },
              ],
            }),
          ),
        },
      };
    }
    if (command instanceof ListRolePoliciesCommand) {
      denyFor("ListRolePolicies", "iam:ListRolePolicies");
      return { PolicyNames: Object.keys(world.inline ?? {}) };
    }
    if (command instanceof GetRolePolicyCommand) {
      denyFor("GetRolePolicy", "iam:GetRolePolicy");
      const name = command.input.PolicyName ?? "";
      const document = world.inline?.[name];
      if (document === undefined) {
        const err = new Error("NoSuchEntity") as Error & { name: string };
        err.name = "NoSuchEntityException";
        throw err;
      }
      return { PolicyName: name, PolicyDocument: encodeURIComponent(document) };
    }
    if (command instanceof ListAttachedRolePoliciesCommand) {
      denyFor("ListAttachedRolePolicies", "iam:ListAttachedRolePolicies");
      if (world.attachedPages) {
        const idx = command.input.Marker ? Number(command.input.Marker) : 0;
        const page = world.attachedPages[idx] ?? [];
        const more = idx + 1 < world.attachedPages.length;
        return {
          AttachedPolicies: page.map((arn) => ({ PolicyArn: arn })),
          IsTruncated: more,
          ...(more ? { Marker: String(idx + 1) } : {}),
        };
      }
      return {
        AttachedPolicies: (world.attached ?? []).map((p) => ({
          PolicyArn: p.arn,
          PolicyName: p.arn.split("/").pop(),
        })),
        IsTruncated: false,
      };
    }
    if (command instanceof GetPolicyCommand) {
      denyFor("GetPolicy", "iam:GetPolicy");
      return {
        Policy: { Arn: command.input.PolicyArn, DefaultVersionId: "v2" },
      };
    }
    if (command instanceof GetPolicyVersionCommand) {
      denyFor("GetPolicyVersion", "iam:GetPolicyVersion");
      expect(command.input.VersionId).toBe("v2");
      const found = (world.attached ?? []).find(
        (p) => p.arn === command.input.PolicyArn,
      );
      return {
        PolicyVersion: {
          Document: found ? encodeURIComponent(found.document) : undefined,
        },
      };
    }
    throw new Error(
      `unexpected IAM command ${(command as object).constructor.name}`,
    );
  });
  return { client: { send } as unknown as IAMClient, send };
}

function summary(
  over: Partial<EffectivePermissionsSummary> = {},
): EffectivePermissionsSummary {
  return {
    roleArn: ROLE_ARN,
    inlinePolicyNames: [],
    attachedPolicyArns: [],
    allowedActions: [],
    allowedResources: [],
    deniedActions: [],
    wildcardActions: [],
    wildcardResources: false,
    ...over,
  };
}

describe("inspectRoleEffectivePermissions", () => {
  test("summarises inline and attached managed policies from mocked IAM responses", async () => {
    const { client } = iam({
      inline: {
        InlineOne: doc([
          {
            Effect: "Allow",
            Action: ["s3:GetObject", "s3:ListBucket"],
            Resource: [
              "arn:aws:s3:::data-bucket",
              "arn:aws:s3:::data-bucket/*",
            ],
          },
          { Effect: "Deny", Action: "s3:DeleteObject", Resource: "*" },
        ]),
      },
      attached: [
        {
          arn: MANAGED_ARN,
          document: doc([
            {
              Effect: "Allow",
              Action: "dynamodb:Query",
              Resource: "arn:aws:dynamodb:us-east-1:123456789012:table/t",
            },
          ]),
        },
      ],
    });

    const result = await inspectRoleEffectivePermissions(client, ROLE_ARN);

    expect(result.roleArn).toBe(ROLE_ARN);
    expect(result.inlinePolicyNames).toEqual(["InlineOne"]);
    expect(result.attachedPolicyArns).toEqual([MANAGED_ARN]);
    expect(result.allowedActions).toEqual([
      "dynamodb:Query",
      "s3:GetObject",
      "s3:ListBucket",
    ]);
    expect(result.allowedResources).toEqual([
      "arn:aws:dynamodb:us-east-1:123456789012:table/t",
      "arn:aws:s3:::data-bucket",
      "arn:aws:s3:::data-bucket/*",
    ]);
    // A Deny never widens the allowed set; it is recorded separately.
    expect(result.deniedActions).toEqual(["s3:DeleteObject"]);
    expect(result.wildcardActions).toEqual([]);
    expect(result.wildcardResources).toBe(false);
  });

  test("flags an attached AdministratorAccess-style policy as wildcard action and resource", async () => {
    const { client } = iam({
      attached: [
        {
          arn: "arn:aws:iam::aws:policy/AdministratorAccess",
          document: doc([{ Effect: "Allow", Action: "*", Resource: "*" }]),
        },
      ],
    });

    const result = await inspectRoleEffectivePermissions(client, ROLE_ARN);

    expect(result.wildcardActions).toEqual(["*"]);
    expect(result.wildcardResources).toBe(true);
  });

  test("treats Allow + NotAction as a wildcard action (conservative)", async () => {
    const { client } = iam({
      inline: {
        P: doc([{ Effect: "Allow", NotAction: "iam:*", Resource: "*" }]),
      },
    });
    const result = await inspectRoleEffectivePermissions(client, ROLE_ARN);
    expect(result.wildcardActions).toContain("*");
  });

  test("follows ListAttachedRolePolicies pagination", async () => {
    const arnA = "arn:aws:iam::aws:policy/A";
    const arnB = "arn:aws:iam::aws:policy/B";
    const { client, send } = iam({
      attachedPages: [[arnA], [arnB]],
      attached: [
        {
          arn: arnA,
          document: doc([
            { Effect: "Allow", Action: "sqs:SendMessage", Resource: "*" },
          ]),
        },
        {
          arn: arnB,
          document: doc([
            { Effect: "Allow", Action: "sns:Publish", Resource: "*" },
          ]),
        },
      ],
    });

    const result = await inspectRoleEffectivePermissions(client, ROLE_ARN);

    expect(result.attachedPolicyArns).toEqual([arnA, arnB]);
    expect(result.allowedActions).toEqual(["sns:Publish", "sqs:SendMessage"]);
    const listCalls = send.mock.calls.filter(
      ([c]) => c instanceof ListAttachedRolePoliciesCommand,
    );
    expect(listCalls).toHaveLength(2);
  });

  test("missing iam:ListAttachedRolePolicies throws a clear TrustPathInspectionError naming the action", async () => {
    const { client } = iam({
      inline: {
        P: doc([{ Effect: "Allow", Action: "s3:GetObject", Resource: "*" }]),
      },
      denyAction: "iam:ListAttachedRolePolicies",
    });

    const err = await inspectRoleEffectivePermissions(client, ROLE_ARN).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(TrustPathInspectionError);
    const inspection = err as TrustPathInspectionError;
    expect(inspection.kind).toBe("access-denied");
    expect(inspection.missingAction).toBe("iam:ListAttachedRolePolicies");
    expect(inspection.message).toContain("iam:ListAttachedRolePolicies");
    expect(inspection.message).toContain(ROLE_ARN);
  });

  test("a non-permission IAM failure surfaces as kind 'failed', not 'access-denied'", async () => {
    const send = jest.fn(async () => {
      throw new Error("socket hang up");
    });
    const err = await inspectRoleEffectivePermissions(
      { send } as unknown as IAMClient,
      ROLE_ARN,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrustPathInspectionError);
    expect((err as TrustPathInspectionError).kind).toBe("failed");
  });
});

describe("extractManifestPermissionClaims", () => {
  test("reads iamPermissions.actions/resources from the manifest", () => {
    expect(
      extractManifestPermissionClaims({
        iamPermissions: {
          actions: ["s3:Get*"],
          resources: ["arn:aws:s3:::b/*"],
        },
      }),
    ).toEqual({
      declared: true,
      actions: ["s3:Get*"],
      resources: ["arn:aws:s3:::b/*"],
    });
  });

  test("an absent or malformed claim block means nothing was declared", () => {
    const none = { declared: false, actions: [], resources: [] };
    expect(extractManifestPermissionClaims(undefined)).toEqual(none);
    expect(extractManifestPermissionClaims({})).toEqual(none);
    expect(extractManifestPermissionClaims({ iamPermissions: "x" })).toEqual(
      none,
    );
    expect(
      extractManifestPermissionClaims({
        iamPermissions: { actions: [1, null] },
      }),
    ).toEqual(none);
  });
});

describe("compareClaimsToEffective", () => {
  test("no discrepancy when every effective action and resource is covered by a claim", () => {
    const result = compareClaimsToEffective(
      {
        declared: true,
        actions: ["s3:Get*", "s3:ListBucket"],
        resources: ["arn:aws:s3:::b*"],
      },
      summary({
        allowedActions: ["s3:GetObject", "s3:ListBucket"],
        allowedResources: ["arn:aws:s3:::b", "arn:aws:s3:::b/*"],
      }),
    );
    expect(result).toEqual([]);
  });

  test("an effective action the manifest never claimed is an undeclared-action discrepancy", () => {
    const result = compareClaimsToEffective(
      { declared: true, actions: ["s3:GetObject"], resources: [] },
      summary({ allowedActions: ["s3:GetObject", "dynamodb:DeleteTable"] }),
    );
    expect(result).toEqual(["undeclared-action: dynamodb:DeleteTable"]);
  });

  test("a claim of s3:Get* does not cover an effective s3:* (near miss)", () => {
    const result = compareClaimsToEffective(
      { declared: true, actions: ["s3:Get*"], resources: [] },
      summary({ allowedActions: ["s3:*"], wildcardActions: ["s3:*"] }),
    );
    expect(result).toContain("undeclared-action: s3:*");
  });

  test("action matching is case-insensitive, as IAM action names are", () => {
    const result = compareClaimsToEffective(
      { declared: true, actions: ["S3:getobject"], resources: [] },
      summary({ allowedActions: ["s3:GetObject"] }),
    );
    expect(result).toEqual([]);
  });

  test("an effective resource outside the claimed resources is an undeclared-resource discrepancy", () => {
    const result = compareClaimsToEffective(
      { declared: true, actions: ["s3:*"], resources: ["arn:aws:s3:::mine/*"] },
      summary({
        allowedActions: ["s3:GetObject"],
        allowedResources: ["arn:aws:s3:::mine/*", "*"],
        wildcardResources: true,
      }),
    );
    expect(result).toEqual(["undeclared-resource: *"]);
  });

  test("with no declared claims, an over-broad effective grant contradicts the implied least-privilege claim", () => {
    const result = compareClaimsToEffective(
      { declared: false, actions: [], resources: [] },
      summary({
        allowedActions: ["*"],
        allowedResources: ["*"],
        wildcardActions: ["*"],
        wildcardResources: true,
      }),
    );
    expect(result).toEqual(["over-broad-action: *", "over-broad-resource: *"]);
  });

  test("with no declared claims, a narrowly scoped role has no discrepancies", () => {
    const result = compareClaimsToEffective(
      { declared: false, actions: [], resources: [] },
      summary({
        allowedActions: ["s3:GetObject"],
        allowedResources: ["arn:aws:s3:::b/*"],
      }),
    );
    expect(result).toEqual([]);
  });
});

describe("computeTrustPath with attestFromIam", () => {
  const scoped = doc([
    {
      Effect: "Allow",
      Action: ["s3:GetObject"],
      Resource: ["arn:aws:s3:::b/*"],
    },
  ]);

  test("matching claims → iam status ok, no discrepancies, still clean", async () => {
    const { client } = iam({ inline: { DataStoreAccess: scoped } });
    const tp = await computeTrustPath(ROLE_ARN, {
      iamClient: client,
      attestFromIam: {
        claims: {
          declared: true,
          actions: ["s3:GetObject"],
          resources: ["arn:aws:s3:::b/*"],
        },
      },
    });
    expect(tp.clean).toBe(true);
    expect(tp.iam?.status).toBe("ok");
    expect(tp.iam?.discrepancies).toEqual([]);
    expect(tp.iam?.effective?.allowedActions).toEqual(["s3:GetObject"]);
  });

  test("a role with no DataStoreAccess policy but AdministratorAccess attached is no longer silently clean", async () => {
    const { client } = iam({
      attached: [
        {
          arn: "arn:aws:iam::aws:policy/AdministratorAccess",
          document: doc([{ Effect: "Allow", Action: "*", Resource: "*" }]),
        },
      ],
    });
    const tp = await computeTrustPath(ROLE_ARN, {
      iamClient: client,
      attestFromIam: {
        claims: { declared: false, actions: [], resources: [] },
      },
    });
    // The legacy named-policy check alone still reports clean; the IAM
    // inspection is what exposes the over-broad grant.
    expect(tp.iam?.status).toBe("ok");
    expect(tp.iam?.discrepancies).toEqual([
      "over-broad-action: *",
      "over-broad-resource: *",
    ]);
  });

  test("missing IAM read permission → iam status denied, finding recorded, clean false", async () => {
    const { client } = iam({
      inline: { DataStoreAccess: scoped },
      denyAction: "iam:ListAttachedRolePolicies",
    });
    const tp = await computeTrustPath(ROLE_ARN, {
      iamClient: client,
      attestFromIam: {
        claims: { declared: false, actions: [], resources: [] },
      },
    });
    expect(tp.clean).toBe(false);
    expect(tp.iam?.status).toBe("denied");
    expect(tp.iam?.effective).toBeUndefined();
    expect(tp.iam?.error).toContain("iam:ListAttachedRolePolicies");
    expect(
      tp.findings.some((f) => f.startsWith("iam-inspection-denied:")),
    ).toBe(true);
  });

  test("a transient IAM failure → iam status error, finding recorded, clean false", async () => {
    const { client } = iam({ inline: { DataStoreAccess: scoped } });
    (client.send as jest.Mock).mockImplementation(async (command: unknown) => {
      if (command instanceof ListRolePoliciesCommand)
        throw new Error("Throttling");
      if (command instanceof GetRoleCommand) {
        return {
          Role: {
            AssumeRolePolicyDocument: JSON.stringify({
              Statement: [{ Principal: { AWS: "x" } }],
            }),
          },
        };
      }
      if (command instanceof GetRolePolicyCommand) {
        return { PolicyDocument: scoped };
      }
      throw new Error("unexpected");
    });
    const tp = await computeTrustPath(ROLE_ARN, {
      iamClient: client,
      attestFromIam: {
        claims: { declared: false, actions: [], resources: [] },
      },
    });
    expect(tp.clean).toBe(false);
    expect(tp.iam?.status).toBe("error");
    expect(
      tp.findings.some((f) => f.startsWith("iam-inspection-failed:")),
    ).toBe(true);
  });

  test("without attestFromIam the extra inspection calls are never issued (datastore callers unchanged)", async () => {
    const { client, send } = iam({ inline: { DataStoreAccess: scoped } });
    const tp = await computeTrustPath(ROLE_ARN, { iamClient: client });
    expect(tp.iam).toBeUndefined();
    const commands = send.mock.calls.map(
      ([c]) => (c as object).constructor.name,
    );
    expect(commands).not.toContain("ListAttachedRolePoliciesCommand");
    expect(commands).not.toContain("ListRolePoliciesCommand");
  });
});
