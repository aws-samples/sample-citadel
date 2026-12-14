/**
 * CIT-218: the citadel-imp-<id> invoke role of an approved platform-account
 * import.
 *
 * Only a record that carries a valid, server-stamped platform-target approval
 * for exactly its target gets a role. The role holds one statement: the invoke
 * action on that one target, rebuilt from the parsed ARN. Every other record
 * (a cross-account role, a target of another account, a wildcard, an approval
 * that names a different target) gets no role and causes no IAM call.
 */
import {
  AssumeRoleCommand,
  GetCallerIdentityCommand,
  STSClient,
} from "@aws-sdk/client-sts";
import {
  CreateRoleCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  IAMClient,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { mockClient } from "aws-sdk-client-mock";
import type { AgentInvocationBlock } from "../../services/registry-service";
import {
  boundaryPermits,
  buildBoundaryDocument,
} from "../permissions-boundary";
import { PolicyManager } from "../policy-manager";
import {
  computeImportInvokePolicies,
  importRoleContextFromEnv,
  mintImportInvokeRole,
  removeImportInvokeRole,
  syncImportInvokeRole,
  usesPlatformInvokeRole,
  vendImportInvokeCredentials,
  withEphemeralImportInvokeCredentials,
  type ImportRoleContext,
} from "../import-invoke-role";

const ACCOUNT = "123456789012";
const REGION = "us-east-1";
const HANDLER_ROLE = `arn:aws:iam::${ACCOUNT}:role/message-handler-role`;
const ctx: ImportRoleContext = {
  accountId: ACCOUNT,
  region: REGION,
  trustedPrincipals: [HANDLER_ROLE],
};
const RUNTIME = `arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT}:runtime/orders_agent-AbC123`;
const FUNCTION = `arn:aws:lambda:${REGION}:${ACCOUNT}:function:orders-agent`;
const ROLE_ID = "rec-0b1f2c3d";

const iamMock = mockClient(IAMClient);
const stsMock = mockClient(STSClient);

function manager(): PolicyManager {
  return new PolicyManager(new IAMClient({}), new STSClient({}));
}

/** An invocation block carrying the approval stamp for its own target. */
function approved(
  protocol: AgentInvocationBlock["protocol"],
  target: string,
  extra: Partial<AgentInvocationBlock> = {},
): AgentInvocationBlock {
  return {
    protocol,
    target,
    auth: { mode: "NONE" },
    mode: "sync",
    platformTargetApproval: {
      target,
      approvedBy: "admin-1",
      approvedAt: "2026-12-14T00:00:00.000Z",
    },
    ...extra,
  } as AgentInvocationBlock;
}

beforeEach(() => {
  iamMock.reset();
  stsMock.reset();
  iamMock.on(CreateRoleCommand).resolves({});
  iamMock.on(PutRolePolicyCommand).resolves({});
  iamMock.on(DeleteRolePolicyCommand).resolves({});
  iamMock.on(DeleteRoleCommand).resolves({});
  stsMock.on(GetCallerIdentityCommand).resolves({
    Account: ACCOUNT,
    Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/ImportResolverRole/fn`,
  });
  stsMock.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAROLE",
      SecretAccessKey: "secret",
      SessionToken: "token",
      Expiration: new Date("2026-12-14T01:00:00.000Z"),
    },
  });
});

describe("computeImportInvokePolicies", () => {
  test("AGENTCORE_RUNTIME: InvokeAgentRuntime on the one runtime and its endpoints", () => {
    expect(
      computeImportInvokePolicies(approved("AGENTCORE_RUNTIME", RUNTIME), ctx),
    ).toEqual([
      {
        actions: ["bedrock-agentcore:InvokeAgentRuntime"],
        resources: [RUNTIME, `${RUNTIME}/runtime-endpoint/*`],
      },
    ]);
  });

  test("LAMBDA_INVOKE: InvokeFunction on the one function and its versions and aliases", () => {
    expect(
      computeImportInvokePolicies(approved("LAMBDA_INVOKE", FUNCTION), ctx),
    ).toEqual([
      {
        actions: ["lambda:InvokeFunction"],
        resources: [FUNCTION, `${FUNCTION}:*`],
      },
    ]);
  });

  test("LAMBDA_INVOKE: a qualified target is the same function, rebuilt without the qualifier", () => {
    const [stmt] = computeImportInvokePolicies(
      approved("LAMBDA_INVOKE", `${FUNCTION}:live`),
      ctx,
    )!;
    expect(stmt.resources).toEqual([FUNCTION, `${FUNCTION}:*`]);
  });

  test("BEDROCK_AGENT: InvokeAgent on the one alias in the record's region", () => {
    expect(
      computeImportInvokePolicies(
        approved("BEDROCK_AGENT", "AGENT12345/ALIAS67890", {
          region: "eu-west-1",
        }),
        ctx,
      ),
    ).toEqual([
      {
        actions: ["bedrock:InvokeAgent"],
        resources: [
          `arn:aws:bedrock:eu-west-1:${ACCOUNT}:agent-alias/AGENT12345/ALIAS67890`,
        ],
      },
    ]);
  });

  test("BEDROCK_AGENT: the deployment region and the test alias are the defaults", () => {
    const [stmt] = computeImportInvokePolicies(
      approved("BEDROCK_AGENT", "AGENT12345"),
      ctx,
    )!;
    expect(stmt.resources).toEqual([
      `arn:aws:bedrock:${REGION}:${ACCOUNT}:agent-alias/AGENT12345/TSTALIASID`,
    ]);
  });

  test.each([
    [
      "a wildcard in the runtime id",
      approved("AGENTCORE_RUNTIME", `${RUNTIME}*`),
    ],
    [
      "a runtime of another account",
      approved(
        "AGENTCORE_RUNTIME",
        `arn:aws:bedrock-agentcore:${REGION}:999999999999:runtime/x`,
      ),
    ],
    [
      "another partition",
      approved(
        "LAMBDA_INVOKE",
        `arn:aws-cn:lambda:${REGION}:${ACCOUNT}:function:orders-agent`,
      ),
    ],
    [
      "a wildcard function name",
      approved(
        "LAMBDA_INVOKE",
        `arn:aws:lambda:${REGION}:${ACCOUNT}:function:*`,
      ),
    ],
    [
      "a function name with a path segment",
      approved(
        "LAMBDA_INVOKE",
        `arn:aws:lambda:${REGION}:${ACCOUNT}:function:a/b`,
      ),
    ],
    [
      "a Bedrock handle with a wildcard",
      approved("BEDROCK_AGENT", "AGENT*/ALIAS"),
    ],
    [
      "a Bedrock record that claims a region that is not a region",
      approved("BEDROCK_AGENT", "AGENT12345/ALIAS67890", { region: "*" }),
    ],
  ])("refuses %s: no policy, so no role", (_label, invocation) => {
    expect(computeImportInvokePolicies(invocation, ctx)).toBeUndefined();
  });

  test("a record without the approval gets no policy", () => {
    const { platformTargetApproval: _drop, ...bare } = approved(
      "AGENTCORE_RUNTIME",
      RUNTIME,
    );
    expect(computeImportInvokePolicies(bare as AgentInvocationBlock, ctx)).toBe(
      undefined,
    );
  });

  test("an approval that names another target is not an approval for this one", () => {
    const record = approved("AGENTCORE_RUNTIME", RUNTIME);
    record.platformTargetApproval = {
      ...record.platformTargetApproval!,
      target: `arn:aws:bedrock-agentcore:${REGION}:${ACCOUNT}:runtime/other`,
    };
    expect(computeImportInvokePolicies(record, ctx)).toBeUndefined();
  });

  test("a blank approver is not an approval", () => {
    const record = approved("AGENTCORE_RUNTIME", RUNTIME);
    record.platformTargetApproval = {
      ...record.platformTargetApproval!,
      approvedBy: " ",
    };
    expect(computeImportInvokePolicies(record, ctx)).toBeUndefined();
  });

  test.each(["HTTP_ENDPOINT", "MCP", "A2A"] as const)(
    "%s has no AWS invoke role",
    (protocol) => {
      expect(
        computeImportInvokePolicies(
          approved(protocol, "https://x.example"),
          ctx,
        ),
      ).toBeUndefined();
    },
  );

  test("every statement is inside the import boundary", () => {
    const doc = buildBoundaryDocument("import", {
      accountId: ACCOUNT,
      region: REGION,
    });
    const records = [
      approved("AGENTCORE_RUNTIME", RUNTIME),
      approved("LAMBDA_INVOKE", FUNCTION),
      approved("BEDROCK_AGENT", "AGENT12345/ALIAS67890"),
    ];
    for (const record of records) {
      for (const stmt of computeImportInvokePolicies(record, ctx)!) {
        for (const action of stmt.actions) {
          for (const resource of stmt.resources) {
            expect(boundaryPermits(doc, action, resource)).toBe(true);
          }
        }
      }
    }
  });
});

describe("usesPlatformInvokeRole", () => {
  test("is true for an approved platform target and false for no invocation", () => {
    expect(
      usesPlatformInvokeRole(approved("AGENTCORE_RUNTIME", RUNTIME), ctx),
    ).toBe(true);
    expect(usesPlatformInvokeRole(undefined, ctx)).toBe(false);
  });

  test("is false for a record whose target is in another account than the platform", () => {
    expect(
      usesPlatformInvokeRole(approved("AGENTCORE_RUNTIME", RUNTIME), {
        accountId: "999999999999",
      }),
    ).toBe(false);
  });
});

describe("importRoleContextFromEnv", () => {
  test("reads the account, the region and the trusted roles", () => {
    expect(
      importRoleContextFromEnv({
        ACCOUNT_ID: ACCOUNT,
        AWS_REGION: "eu-west-1",
        IMPORT_INVOKE_TRUSTED_ROLE_ARNS: ` ${HANDLER_ROLE} , `,
      }),
    ).toEqual({
      accountId: ACCOUNT,
      region: "eu-west-1",
      trustedPrincipals: [HANDLER_ROLE],
    });
  });

  test.each([undefined, "", "abc", "12345"])(
    "refuses the account %p, so no role path runs",
    (account) => {
      expect(importRoleContextFromEnv({ ACCOUNT_ID: account })).toBeUndefined();
    },
  );
});

describe("mintImportInvokeRole", () => {
  test("creates citadel-imp-<id> under the import boundary, tagged with the organisation", async () => {
    const minted = await mintImportInvokeRole(
      manager(),
      {
        roleId: ROLE_ID,
        orgId: "org-a",
        invocation: approved("AGENTCORE_RUNTIME", RUNTIME),
      },
      ctx,
    );
    expect(minted).toBe(true);
    const create = iamMock.commandCalls(CreateRoleCommand);
    expect(create).toHaveLength(1);
    expect(create[0].args[0].input.RoleName).toBe(`citadel-imp-${ROLE_ID}`);
    expect(create[0].args[0].input.PermissionsBoundary).toBe(
      process.env.PERMISSIONS_BOUNDARY_ARN_IMPORT,
    );
    const tags = Object.fromEntries(
      (create[0].args[0].input.Tags ?? []).map((t) => [t.Key, t.Value]),
    );
    expect(tags).toMatchObject({
      Scope: "import",
      ResourceId: ROLE_ID,
      "citadel:org": "org-a",
      "citadel:import": ROLE_ID,
    });
  });

  test("the role trusts the minting Lambda and the message handler, and no agent role", async () => {
    await mintImportInvokeRole(
      manager(),
      {
        roleId: ROLE_ID,
        orgId: "org-a",
        invocation: approved("LAMBDA_INVOKE", FUNCTION),
      },
      ctx,
    );
    const trust = JSON.parse(
      iamMock.commandCalls(CreateRoleCommand)[0].args[0].input
        .AssumeRolePolicyDocument!,
    );
    expect(trust.Statement).toHaveLength(1);
    expect(trust.Statement[0].Principal.AWS.sort()).toEqual(
      [`arn:aws:iam::${ACCOUNT}:role/ImportResolverRole`, HANDLER_ROLE].sort(),
    );
    expect(JSON.stringify(trust)).not.toMatch(/citadel-agent-/);
    expect(trust.Statement[0].Condition).toBeUndefined();
  });

  test("the inline policy is the one statement on the one target", async () => {
    await mintImportInvokeRole(
      manager(),
      {
        roleId: ROLE_ID,
        orgId: "org-a",
        invocation: approved("AGENTCORE_RUNTIME", RUNTIME),
      },
      ctx,
    );
    const put = iamMock.commandCalls(PutRolePolicyCommand);
    expect(put).toHaveLength(1);
    expect(JSON.parse(put[0].args[0].input.PolicyDocument!)).toEqual({
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Action: ["bedrock-agentcore:InvokeAgentRuntime"],
          Resource: [RUNTIME, `${RUNTIME}/runtime-endpoint/*`],
        },
      ],
    });
  });

  test("a trusted principal that is not a role of this account is refused before any role is created", async () => {
    await expect(
      mintImportInvokeRole(
        manager(),
        {
          roleId: ROLE_ID,
          orgId: "org-a",
          invocation: approved("AGENTCORE_RUNTIME", RUNTIME),
        },
        { ...ctx, trustedPrincipals: ["arn:aws:iam::999999999999:role/evil"] },
      ),
    ).rejects.toThrow();
    expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(0);
  });

  test("a record that gets no role makes no IAM call", async () => {
    const minted = await mintImportInvokeRole(
      manager(),
      {
        roleId: ROLE_ID,
        orgId: "org-a",
        invocation: {
          protocol: "AGENTCORE_RUNTIME",
          target: RUNTIME,
          auth: { mode: "NONE" },
          mode: "sync",
        } as AgentInvocationBlock,
      },
      ctx,
    );
    expect(minted).toBe(false);
    expect(iamMock.calls()).toHaveLength(0);
    expect(stsMock.calls()).toHaveLength(0);
  });

  test.each(["", "../x", "a*", "a b", "x".repeat(49), "citadel-imp-x/y"])(
    "refuses the role id %p before any IAM call",
    async (roleId) => {
      await expect(
        mintImportInvokeRole(
          manager(),
          {
            roleId,
            orgId: "org-a",
            invocation: approved("AGENTCORE_RUNTIME", RUNTIME),
          },
          ctx,
        ),
      ).rejects.toThrow(/plain identifier/);
      expect(iamMock.calls()).toHaveLength(0);
    },
  );

  test("refuses to mint without an organisation", async () => {
    await expect(
      mintImportInvokeRole(
        manager(),
        {
          roleId: ROLE_ID,
          orgId: "",
          invocation: approved("AGENTCORE_RUNTIME", RUNTIME),
        },
        ctx,
      ),
    ).rejects.toThrow(/organisation/);
    expect(iamMock.calls()).toHaveLength(0);
  });

  test("an IAM refusal is thrown, so an import that cannot get its role does not succeed", async () => {
    iamMock
      .on(PutRolePolicyCommand)
      .rejects(Object.assign(new Error("denied"), { name: "AccessDenied" }));
    await expect(
      mintImportInvokeRole(
        manager(),
        {
          roleId: ROLE_ID,
          orgId: "org-a",
          invocation: approved("AGENTCORE_RUNTIME", RUNTIME),
        },
        ctx,
      ),
    ).rejects.toThrow(/Failed to attach policy/);
  });

  test("refuses to mint when the import boundary ARN is not configured", async () => {
    const saved = process.env.PERMISSIONS_BOUNDARY_ARN_IMPORT;
    delete process.env.PERMISSIONS_BOUNDARY_ARN_IMPORT;
    try {
      await expect(
        mintImportInvokeRole(
          manager(),
          {
            roleId: ROLE_ID,
            orgId: "org-a",
            invocation: approved("AGENTCORE_RUNTIME", RUNTIME),
          },
          ctx,
        ),
      ).rejects.toThrow(/PERMISSIONS_BOUNDARY_ARN_IMPORT/);
      expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(0);
    } finally {
      process.env.PERMISSIONS_BOUNDARY_ARN_IMPORT = saved;
    }
  });
});

describe("removeImportInvokeRole", () => {
  test("deletes the policy and then the role", async () => {
    await removeImportInvokeRole(manager(), ROLE_ID);
    const calls = iamMock.calls().map((c) => c.args[0].constructor.name);
    expect(calls).toEqual(["DeleteRolePolicyCommand", "DeleteRoleCommand"]);
    expect(
      iamMock.commandCalls(DeleteRoleCommand)[0].args[0].input.RoleName,
    ).toBe(`citadel-imp-${ROLE_ID}`);
  });

  test("a role that is already gone is success", async () => {
    const gone = Object.assign(new Error("gone"), {
      name: "NoSuchEntityException",
    });
    iamMock.on(DeleteRolePolicyCommand).rejects(gone);
    iamMock.on(DeleteRoleCommand).rejects(gone);
    await expect(removeImportInvokeRole(manager(), ROLE_ID)).resolves.toBe(
      undefined,
    );
  });

  test("any other IAM failure is thrown", async () => {
    iamMock
      .on(DeleteRoleCommand)
      .rejects(Object.assign(new Error("denied"), { name: "AccessDenied" }));
    await expect(removeImportInvokeRole(manager(), ROLE_ID)).rejects.toThrow(
      /Failed to delete IAM role/,
    );
  });

  test("refuses an id that is not a plain identifier, with no IAM call", async () => {
    await expect(removeImportInvokeRole(manager(), "../x")).rejects.toThrow();
    expect(iamMock.calls()).toHaveLength(0);
  });
});

describe("syncImportInvokeRole", () => {
  test("mints the role for an approved target and does not delete", async () => {
    const exists = await syncImportInvokeRole(
      manager(),
      {
        roleId: ROLE_ID,
        orgId: "org-a",
        invocation: approved("AGENTCORE_RUNTIME", RUNTIME),
      },
      ctx,
    );
    expect(exists).toBe(true);
    expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(0);
  });

  test("removes the role when the record is no longer an approved platform target", async () => {
    const exists = await syncImportInvokeRole(
      manager(),
      {
        roleId: ROLE_ID,
        orgId: "org-a",
        invocation: {
          protocol: "AGENTCORE_RUNTIME",
          target: RUNTIME,
          roleArn: "arn:aws:iam::999999999999:role/customer",
          auth: { mode: "NONE" },
          mode: "sync",
        } as AgentInvocationBlock,
      },
      ctx,
    );
    expect(exists).toBe(false);
    expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(0);
    expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(1);
  });

  test("is safe to repeat", async () => {
    const input = {
      roleId: ROLE_ID,
      orgId: "org-a",
      invocation: approved("LAMBDA_INVOKE", FUNCTION),
    };
    await syncImportInvokeRole(manager(), input, ctx);
    await syncImportInvokeRole(manager(), input, ctx);
    expect(iamMock.commandCalls(PutRolePolicyCommand)).toHaveLength(2);
  });
});

describe("vendImportInvokeCredentials", () => {
  test("assumes the record's role in this account, with no external id", async () => {
    const creds = await vendImportInvokeCredentials(manager(), ROLE_ID, ctx);
    expect(creds).toEqual({
      accessKeyId: "AKIAROLE",
      secretAccessKey: "secret",
      sessionToken: "token",
      expiration: new Date("2026-12-14T01:00:00.000Z"),
    });
    const assume = stsMock.commandCalls(AssumeRoleCommand);
    expect(assume).toHaveLength(1);
    expect(assume[0].args[0].input.RoleArn).toBe(
      `arn:aws:iam::${ACCOUNT}:role/citadel-imp-${ROLE_ID}`,
    );
    expect(assume[0].args[0].input.ExternalId).toBeUndefined();
  });

  test("throws when STS returns no usable credentials, never an empty result", async () => {
    stsMock.on(AssumeRoleCommand).resolves({
      Credentials: { AccessKeyId: "AKIAROLE" } as never,
    });
    await expect(
      vendImportInvokeCredentials(manager(), ROLE_ID, ctx),
    ).rejects.toThrow(/no usable credentials/);
  });

  test("refuses an id that is not a plain identifier, with no STS call", async () => {
    await expect(
      vendImportInvokeCredentials(manager(), "../x", ctx),
    ).rejects.toThrow(/plain identifier/);
    expect(stsMock.calls()).toHaveLength(0);
  });
});

describe("withEphemeralImportInvokeCredentials", () => {
  const input = {
    orgId: "org-a",
    invocation: approved("AGENTCORE_RUNTIME", RUNTIME),
  };

  test("mints a t-<uuid> role, runs the call under its credentials, then deletes the role", async () => {
    const seen: string[] = [];
    const result = await withEphemeralImportInvokeCredentials(
      manager(),
      input,
      ctx,
      async (credentials) => {
        seen.push(credentials.accessKeyId);
        // the role exists while the call runs
        expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(0);
        return "invoked";
      },
    );
    expect(result).toBe("invoked");
    expect(seen).toEqual(["AKIAROLE"]);
    const created =
      iamMock.commandCalls(CreateRoleCommand)[0].args[0].input.RoleName!;
    expect(created).toMatch(/^citadel-imp-t-[0-9a-f-]{36}$/);
    expect(
      iamMock.commandCalls(DeleteRoleCommand)[0].args[0].input.RoleName,
    ).toBe(created);
  });

  test("deletes the role when the call throws, and rethrows the call's error", async () => {
    await expect(
      withEphemeralImportInvokeCredentials(manager(), input, ctx, async () => {
        throw new Error("target failed");
      }),
    ).rejects.toThrow("target failed");
    expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(1);
  });

  test("deletes the role when the assume fails", async () => {
    stsMock.on(AssumeRoleCommand).rejects(new Error("not yet propagated"));
    const pm = manager();
    jest
      .spyOn(pm, "retryWithBackoff")
      .mockImplementation(async (fn: () => Promise<unknown>) => fn() as never);
    await expect(
      withEphemeralImportInvokeCredentials(pm, input, ctx, async () => "x"),
    ).rejects.toThrow("not yet propagated");
    expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(1);
  });

  test("a failed role delete does not lose the call's result", async () => {
    iamMock
      .on(DeleteRoleCommand)
      .rejects(Object.assign(new Error("denied"), { name: "AccessDenied" }));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    await expect(
      withEphemeralImportInvokeCredentials(
        manager(),
        input,
        ctx,
        async () => 7,
      ),
    ).resolves.toBe(7);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  test("two tests of one target use two different roles", async () => {
    await withEphemeralImportInvokeCredentials(
      manager(),
      input,
      ctx,
      async () => 1,
    );
    await withEphemeralImportInvokeCredentials(
      manager(),
      input,
      ctx,
      async () => 2,
    );
    const names = iamMock
      .commandCalls(CreateRoleCommand)
      .map((c) => c.args[0].input.RoleName);
    expect(new Set(names).size).toBe(2);
  });

  test("a candidate that is not an approved platform target is refused with no IAM or STS call and the callback never runs", async () => {
    const fn = jest.fn();
    await expect(
      withEphemeralImportInvokeCredentials(
        manager(),
        {
          orgId: "org-a",
          invocation: {
            protocol: "AGENTCORE_RUNTIME",
            target: RUNTIME,
            auth: { mode: "NONE" },
            mode: "sync",
          } as AgentInvocationBlock,
        },
        ctx,
        fn,
      ),
    ).rejects.toThrow(/not an approved platform-account target/);
    expect(fn).not.toHaveBeenCalled();
    expect(iamMock.calls()).toHaveLength(0);
    expect(stsMock.calls()).toHaveLength(0);
  });
});
