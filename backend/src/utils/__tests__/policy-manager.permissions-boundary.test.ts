/**
 * CIT-557: PolicyManager mints every role with its family's permissions
 * boundary, and refuses to mint one without.
 *
 * The boundary ARN comes from the function's environment (set by CDK), one
 * variable per family. The tests give each family a distinct ARN so a role
 * that carried the wrong family's boundary would not pass.
 */
import {
  IAMClient,
  CreateRoleCommand,
  GetRoleCommand,
  PutRolePolicyCommand,
  PutRolePermissionsBoundaryCommand,
} from "@aws-sdk/client-iam";
import {
  STSClient,
  GetCallerIdentityCommand,
  AssumeRoleCommand,
} from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { PolicyManager, type PolicyScope } from "../policy-manager";
import { PermissionError } from "../../adapters/errors";
import { BOUNDARY_ARN_ENV_VAR } from "../permissions-boundary";

const iamMock = mockClient(IAMClient);
const stsMock = mockClient(STSClient);

const ACCOUNT = "123456789012";
const BOUNDARY: Record<"agent" | "datastore" | "integration", string> = {
  agent: `arn:aws:iam::${ACCOUNT}:policy/citadel-boundary-agent-unit`,
  datastore: `arn:aws:iam::${ACCOUNT}:policy/citadel-boundary-ds-unit`,
  integration: `arn:aws:iam::${ACCOUNT}:policy/citadel-boundary-int-unit`,
};
const POLICIES = [
  { actions: ["s3:GetObject"], resources: ["arn:aws:s3:::b/*"] },
];

const saved: Record<string, string | undefined> = {};

function setBoundaryEnv(): void {
  process.env[BOUNDARY_ARN_ENV_VAR.agent] = BOUNDARY.agent;
  process.env[BOUNDARY_ARN_ENV_VAR.datastore] = BOUNDARY.datastore;
  process.env[BOUNDARY_ARN_ENV_VAR.integration] = BOUNDARY.integration;
}

beforeEach(() => {
  for (const name of Object.values(BOUNDARY_ARN_ENV_VAR)) {
    saved[name] = process.env[name];
  }
  setBoundaryEnv();
  iamMock.reset();
  stsMock.reset();
  stsMock.on(GetCallerIdentityCommand).resolves({
    Account: ACCOUNT,
    Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/LambdaRole/session`,
  });
  stsMock.on(AssumeRoleCommand).resolves({ Credentials: undefined });
  iamMock.on(CreateRoleCommand).resolves({});
  iamMock.on(PutRolePolicyCommand).resolves({});
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("ensureRole sets the family boundary on CreateRole", () => {
  test.each([
    ["agent", "citadel-agent-r1", BOUNDARY.agent],
    ["datastore", "citadel-ds-r1", BOUNDARY.datastore],
    ["integration", "citadel-int-r1", BOUNDARY.integration],
  ] as const)(
    "%s scope: role %s carries %s",
    async (scope, roleName, boundary) => {
      await new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, scope);

      const creates = iamMock.commandCalls(CreateRoleCommand);
      expect(creates).toHaveLength(1);
      expect(creates[0].args[0].input.RoleName).toBe(roleName);
      expect(creates[0].args[0].input.PermissionsBoundary).toBe(boundary);
    },
  );

  test("the default scope (datastore, legacy call shape) carries the datastore boundary", async () => {
    await new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT);
    const input = iamMock.commandCalls(CreateRoleCommand)[0].args[0].input;
    expect(input.PermissionsBoundary).toBe(BOUNDARY.datastore);
  });

  test("a cross-account datastore role still carries the boundary", async () => {
    await new PolicyManager().ensureRole(
      "r1",
      POLICIES,
      ACCOUNT,
      "datastore",
      "arn:aws:iam::222233334444:role/CustomerRole",
      undefined,
      "ext-id-1",
    );
    const input = iamMock.commandCalls(CreateRoleCommand)[0].args[0].input;
    expect(input.PermissionsBoundary).toBe(BOUNDARY.datastore);
  });

  test("an existing role is not re-bounded by ensureRole (the attach script owns that)", async () => {
    const exists = new Error("exists");
    exists.name = "EntityAlreadyExistsException";
    iamMock.on(CreateRoleCommand).rejects(exists);

    await new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, "agent");

    expect(
      iamMock.commandCalls(PutRolePermissionsBoundaryCommand),
    ).toHaveLength(0);
    expect(iamMock.commandCalls(PutRolePolicyCommand)).toHaveLength(1);
  });
});

describe("ensureRole refuses to mint a role without its boundary", () => {
  function expectNothingMinted(): void {
    expect(iamMock.commandCalls(CreateRoleCommand)).toHaveLength(0);
    expect(iamMock.commandCalls(PutRolePolicyCommand)).toHaveLength(0);
  }

  test("the family variable is unset", async () => {
    delete process.env[BOUNDARY_ARN_ENV_VAR.agent];
    await expect(
      new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, "agent"),
    ).rejects.toThrow(PermissionError);
    expectNothingMinted();
  });

  test("the family variable is blank", async () => {
    process.env[BOUNDARY_ARN_ENV_VAR.datastore] = "   ";
    await expect(
      new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, "datastore"),
    ).rejects.toThrow(/PERMISSIONS_BOUNDARY_ARN_DATASTORE/);
    expectNothingMinted();
  });

  test("the variable holds another family's boundary", async () => {
    process.env[BOUNDARY_ARN_ENV_VAR.integration] = BOUNDARY.agent;
    await expect(
      new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, "integration"),
    ).rejects.toThrow(PermissionError);
    expectNothingMinted();
  });

  test("the variable is not an IAM policy ARN", async () => {
    process.env[BOUNDARY_ARN_ENV_VAR.agent] = "citadel-boundary-agent-unit";
    await expect(
      new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, "agent"),
    ).rejects.toThrow(PermissionError);
    expectNothingMinted();
  });

  test("the eval scope has no boundary family, so it mints nothing", async () => {
    await expect(
      new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, "eval"),
    ).rejects.toThrow(PermissionError);
    expectNothingMinted();
  });

  test.each(["agent", "datastore", "integration"] as PolicyScope[])(
    "%s: another family's variable being unset does not matter",
    async (scope) => {
      for (const other of ["agent", "datastore", "integration"] as const) {
        if (other !== scope) delete process.env[BOUNDARY_ARN_ENV_VAR[other]];
      }
      await expect(
        new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, scope),
      ).resolves.toBeUndefined();
    },
  );
});

describe("ensureRole explains a policy write refused for a missing boundary", () => {
  function accessDenied(): Error {
    const err = new Error("not authorized to perform: iam:PutRolePolicy");
    err.name = "AccessDenied";
    return err;
  }

  test("names the boundary and the attach script when the role has none", async () => {
    iamMock.on(PutRolePolicyCommand).rejects(accessDenied());
    iamMock.on(GetRoleCommand).resolves({
      Role: { RoleName: "citadel-agent-r1" } as never,
    });

    await expect(
      new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, "agent"),
    ).rejects.toThrow(/attach-permissions-boundaries/);
  });

  test("keeps the plain message when the role already has the boundary", async () => {
    iamMock.on(PutRolePolicyCommand).rejects(accessDenied());
    iamMock.on(GetRoleCommand).resolves({
      Role: {
        RoleName: "citadel-agent-r1",
        PermissionsBoundary: { PermissionsBoundaryArn: BOUNDARY.agent },
      } as never,
    });

    const failure = await new PolicyManager()
      .ensureRole("r1", POLICIES, ACCOUNT, "agent")
      .catch((e: Error) => e);
    expect(failure).toBeInstanceOf(PermissionError);
    expect((failure as Error).message).not.toMatch(/attach-permissions/);
  });

  test("a failed diagnosis still surfaces the original refusal", async () => {
    iamMock.on(PutRolePolicyCommand).rejects(accessDenied());
    iamMock.on(GetRoleCommand).rejects(new Error("throttled"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, "agent"),
    ).rejects.toThrow(/Failed to attach policy to role citadel-agent-r1/);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  test("a refusal that is not AccessDenied does not trigger a GetRole", async () => {
    const other = new Error("limit exceeded");
    other.name = "LimitExceededException";
    iamMock.on(PutRolePolicyCommand).rejects(other);

    await expect(
      new PolicyManager().ensureRole("r1", POLICIES, ACCOUNT, "agent"),
    ).rejects.toThrow(PermissionError);
    expect(iamMock.commandCalls(GetRoleCommand)).toHaveLength(0);
  });
});
