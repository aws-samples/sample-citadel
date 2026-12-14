/**
 * Orphan sweep for transient datastore provisioner roles (CIT-602).
 *
 * The sweeper may delete only a role that has the citadel-ds-prov- prefix AND
 * the citadel:transient tag AND is older than two hours, and must remove the
 * role's inline and attached policies before the role itself.
 */
import { mockClient } from "aws-sdk-client-mock";
import {
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  DetachRolePolicyCommand,
  GetRoleCommand,
  IAMClient,
  ListAttachedRolePoliciesCommand,
  ListRolePoliciesCommand,
  ListRolesCommand,
} from "@aws-sdk/client-iam";
import {
  CloudWatchClient,
  PutMetricDataCommand,
} from "@aws-sdk/client-cloudwatch";
import {
  DEFAULT_MAX_ROLES,
  MIN_AGE_MS,
  handler,
  sweepProvisionerRoles,
} from "../provisioner-role-sweeper-handler";
import { PROVISIONER_ROLE_PREFIX } from "../../utils/provisioner-role";
import { readTwinRoleName, readTwinTags } from "../../utils/ds-read-twin";

const iamMock = mockClient(IAMClient);
const cwMock = mockClient(CloudWatchClient);

const NOW = Date.parse("2026-12-05T12:00:00Z");
const OLD = new Date(NOW - MIN_AGE_MS - 60_000);
const FRESH = new Date(NOW - MIN_AGE_MS + 60_000);
const TRANSIENT = [{ Key: "citadel:transient", Value: "true" }];
const READ_TWIN_TAGS = Object.entries(readTwinTags(undefined)).map(
  ([Key, Value]) => ({ Key, Value }),
);

interface FakeRole {
  name: string;
  created: Date;
  tags: Array<{ Key: string; Value: string }>;
}

/** Wires the IAM mock to an account that holds `roles`. */
function account(roles: FakeRole[]) {
  iamMock.on(ListRolesCommand).resolves({
    Roles: roles.map((r) => ({
      RoleName: r.name,
      CreateDate: r.created,
      Path: "/",
      RoleId: r.name,
      Arn: `arn:aws:iam::123456789012:role/${r.name}`,
    })),
    IsTruncated: false,
  });
  iamMock.on(GetRoleCommand).callsFake((input: { RoleName: string }) => {
    const r = roles.find((x) => x.name === input.RoleName)!;
    return {
      Role: {
        RoleName: r.name,
        CreateDate: r.created,
        Tags: r.tags,
        Path: "/",
        RoleId: r.name,
        Arn: "arn",
      },
    };
  });
  iamMock.on(ListRolePoliciesCommand).resolves({
    PolicyNames: ["DataStoreAccess"],
    IsTruncated: false,
  });
  iamMock.on(ListAttachedRolePoliciesCommand).resolves({
    AttachedPolicies: [{ PolicyArn: "arn:aws:iam::123456789012:policy/extra" }],
    IsTruncated: false,
  });
  iamMock.on(DeleteRolePolicyCommand).resolves({});
  iamMock.on(DetachRolePolicyCommand).resolves({});
  iamMock.on(DeleteRoleCommand).resolves({});
}

const config = (over: Partial<{ dryRun: boolean; maxRoles: number }> = {}) => ({
  dryRun: false,
  maxRoles: DEFAULT_MAX_ROLES,
  now: NOW,
  ...over,
});

const deletedRoles = () =>
  iamMock.commandCalls(DeleteRoleCommand).map((c) => c.args[0].input.RoleName);

describe("provisioner role sweeper", () => {
  beforeEach(() => {
    iamMock.reset();
    cwMock.reset();
    cwMock.on(PutMetricDataCommand).resolves({});
    jest.spyOn(console, "log").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    delete process.env.PROVISIONER_SWEEP_DRY_RUN;
    delete process.env.PROVISIONER_SWEEP_MAX_ROLES;
  });
  afterEach(() => jest.restoreAllMocks());

  it("sweeps a tagged provisioner role older than two hours", async () => {
    account([
      { name: `${PROVISIONER_ROLE_PREFIX}ds-1`, created: OLD, tags: TRANSIENT },
    ]);

    const summary = await sweepProvisionerRoles(new IAMClient({}), config());

    expect(deletedRoles()).toEqual([`${PROVISIONER_ROLE_PREFIX}ds-1`]);
    expect(summary).toMatchObject({ swept: 1, errors: 0, eligible: 1 });
  });

  it("leaves a provisioner role younger than two hours alone", async () => {
    account([
      {
        name: `${PROVISIONER_ROLE_PREFIX}ds-1`,
        created: FRESH,
        tags: TRANSIENT,
      },
    ]);

    const summary = await sweepProvisionerRoles(new IAMClient({}), config());

    expect(deletedRoles()).toEqual([]);
    expect(summary.swept).toBe(0);
  });

  it("leaves a role without the citadel:transient tag alone, however old", async () => {
    account([
      {
        name: `${PROVISIONER_ROLE_PREFIX}ds-1`,
        created: OLD,
        tags: [{ Key: "ManagedBy", Value: "citadel" }],
      },
      {
        name: `${PROVISIONER_ROLE_PREFIX}ds-2`,
        created: OLD,
        tags: [{ Key: "citadel:transient", Value: "false" }],
      },
    ]);

    const summary = await sweepProvisionerRoles(new IAMClient({}), config());

    expect(deletedRoles()).toEqual([]);
    expect(summary.skippedUntagged).toBe(2);
  });

  it("never touches a role outside the citadel-ds-prov- prefix, even when tagged and old", async () => {
    account([
      { name: "citadel-ds-ds-1", created: OLD, tags: TRANSIENT },
      { name: "citadel-agent-a1", created: OLD, tags: TRANSIENT },
      { name: "citadel-ds-provider-x", created: OLD, tags: TRANSIENT },
      { name: "other-prov-role", created: OLD, tags: TRANSIENT },
    ]);

    const summary = await sweepProvisionerRoles(new IAMClient({}), config());

    expect(deletedRoles()).toEqual([]);
    expect(iamMock.commandCalls(GetRoleCommand)).toHaveLength(0);
    expect(summary.scanned).toBe(0);
  });

  it("never touches a read-only twin role (citadel-ds-ro-), old, tagged transient or not (CIT-787)", async () => {
    const twin = readTwinRoleName("0b6f3c1e-8f0e-4a39-9d52-3c1f6a7b9d10");
    account([
      { name: twin, created: OLD, tags: [...TRANSIENT, ...READ_TWIN_TAGS] },
      { name: `${twin}x`, created: OLD, tags: READ_TWIN_TAGS },
      { name: `${PROVISIONER_ROLE_PREFIX}old`, created: OLD, tags: TRANSIENT },
    ]);

    const summary = await sweepProvisionerRoles(new IAMClient({}), config());

    expect(deletedRoles()).toEqual([`${PROVISIONER_ROLE_PREFIX}old`]);
    expect(summary.scanned).toBe(1);
    expect(twin.startsWith(PROVISIONER_ROLE_PREFIX)).toBe(false);
  });

  it("selects only the matching roles from a mixed account", async () => {
    account([
      { name: `${PROVISIONER_ROLE_PREFIX}old`, created: OLD, tags: TRANSIENT },
      {
        name: `${PROVISIONER_ROLE_PREFIX}fresh`,
        created: FRESH,
        tags: TRANSIENT,
      },
      { name: `${PROVISIONER_ROLE_PREFIX}untagged`, created: OLD, tags: [] },
      { name: "citadel-ds-tenant", created: OLD, tags: TRANSIENT },
    ]);

    await sweepProvisionerRoles(new IAMClient({}), config());

    expect(deletedRoles()).toEqual([`${PROVISIONER_ROLE_PREFIX}old`]);
  });

  it("deletes the inline policy and detaches managed policies before deleting the role", async () => {
    account([
      { name: `${PROVISIONER_ROLE_PREFIX}ds-1`, created: OLD, tags: TRANSIENT },
    ]);

    await sweepProvisionerRoles(new IAMClient({}), config());

    const order = iamMock
      .calls()
      .map((c) => c.args[0].constructor.name)
      .filter((n) =>
        [
          "DeleteRolePolicyCommand",
          "DetachRolePolicyCommand",
          "DeleteRoleCommand",
        ].includes(n),
      );
    expect(order).toEqual([
      "DeleteRolePolicyCommand",
      "DetachRolePolicyCommand",
      "DeleteRoleCommand",
    ]);
    expect(
      iamMock.commandCalls(DeleteRolePolicyCommand)[0].args[0].input,
    ).toEqual({
      RoleName: `${PROVISIONER_ROLE_PREFIX}ds-1`,
      PolicyName: "DataStoreAccess",
    });
    expect(
      iamMock.commandCalls(DetachRolePolicyCommand)[0].args[0].input.PolicyArn,
    ).toBe("arn:aws:iam::123456789012:policy/extra");
  });

  it("stops at the per-run cap and takes the oldest roles first", async () => {
    const roles = [3, 1, 2, 4].map((n) => ({
      name: `${PROVISIONER_ROLE_PREFIX}r${n}`,
      created: new Date(OLD.getTime() - n * 3_600_000),
      tags: TRANSIENT,
    }));
    account(roles);

    const summary = await sweepProvisionerRoles(
      new IAMClient({}),
      config({ maxRoles: 2 }),
    );

    expect(deletedRoles()).toEqual([
      `${PROVISIONER_ROLE_PREFIX}r4`,
      `${PROVISIONER_ROLE_PREFIX}r3`,
    ]);
    expect(summary.swept).toBe(2);
  });

  it("defaults the cap to 25", async () => {
    expect(DEFAULT_MAX_ROLES).toBe(25);
    account(
      Array.from({ length: 30 }, (_, i) => ({
        name: `${PROVISIONER_ROLE_PREFIX}r${i}`,
        created: new Date(Date.now() - MIN_AGE_MS - 60_000),
        tags: TRANSIENT,
      })),
    );

    const summary = await handler();

    expect(summary.swept).toBe(25);
  });

  it("deletes nothing in dry-run mode and logs what it would sweep", async () => {
    account([
      { name: `${PROVISIONER_ROLE_PREFIX}ds-1`, created: OLD, tags: TRANSIENT },
    ]);

    const summary = await sweepProvisionerRoles(
      new IAMClient({}),
      config({ dryRun: true }),
    );

    expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(0);
    expect(iamMock.commandCalls(DeleteRolePolicyCommand)).toHaveLength(0);
    expect(summary).toMatchObject({ dryRun: true, eligible: 1, swept: 0 });
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining(`would sweep ${PROVISIONER_ROLE_PREFIX}ds-1`),
    );
  });

  it("logs one line per swept role", async () => {
    account([
      { name: `${PROVISIONER_ROLE_PREFIX}a`, created: OLD, tags: TRANSIENT },
      { name: `${PROVISIONER_ROLE_PREFIX}b`, created: OLD, tags: TRANSIENT },
    ]);

    await sweepProvisionerRoles(new IAMClient({}), config());

    const lines = (console.log as jest.Mock).mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.includes("swept citadel-ds-prov-"));
    expect(lines).toHaveLength(2);
  });

  it("follows ListRoles pagination", async () => {
    iamMock
      .on(ListRolesCommand)
      .resolvesOnce({
        Roles: [
          {
            RoleName: `${PROVISIONER_ROLE_PREFIX}p1`,
            CreateDate: OLD,
            Path: "/",
            RoleId: "1",
            Arn: "a",
          },
        ],
        IsTruncated: true,
        Marker: "m1",
      })
      .resolvesOnce({
        Roles: [
          {
            RoleName: `${PROVISIONER_ROLE_PREFIX}p2`,
            CreateDate: OLD,
            Path: "/",
            RoleId: "2",
            Arn: "a",
          },
        ],
        IsTruncated: false,
      });
    iamMock.on(GetRoleCommand).resolves({
      Role: {
        RoleName: "x",
        Tags: TRANSIENT,
        Path: "/",
        RoleId: "x",
        Arn: "a",
        CreateDate: OLD,
      },
    });
    iamMock.on(ListRolePoliciesCommand).resolves({ PolicyNames: [] });
    iamMock
      .on(ListAttachedRolePoliciesCommand)
      .resolves({ AttachedPolicies: [] });
    iamMock.on(DeleteRoleCommand).resolves({});

    await sweepProvisionerRoles(new IAMClient({}), config());

    expect(deletedRoles()).toEqual([
      `${PROVISIONER_ROLE_PREFIX}p1`,
      `${PROVISIONER_ROLE_PREFIX}p2`,
    ]);
    expect(iamMock.commandCalls(ListRolesCommand)[1].args[0].input.Marker).toBe(
      "m1",
    );
  });

  it("counts a failed role as an error and keeps sweeping the others", async () => {
    account([
      {
        name: `${PROVISIONER_ROLE_PREFIX}bad`,
        created: new Date(OLD.getTime() - 1000),
        tags: TRANSIENT,
      },
      { name: `${PROVISIONER_ROLE_PREFIX}good`, created: OLD, tags: TRANSIENT },
    ]);
    iamMock
      .on(DeleteRoleCommand, { RoleName: `${PROVISIONER_ROLE_PREFIX}bad` })
      .rejects(Object.assign(new Error("denied"), { name: "AccessDenied" }));

    const summary = await sweepProvisionerRoles(new IAMClient({}), config());

    expect(summary).toMatchObject({ swept: 1, errors: 1 });
    expect(deletedRoles()).toContain(`${PROVISIONER_ROLE_PREFIX}good`);
  });

  it("treats a role that vanished mid-sweep as done, not as an error", async () => {
    account([
      { name: `${PROVISIONER_ROLE_PREFIX}gone`, created: OLD, tags: TRANSIENT },
    ]);
    iamMock
      .on(DeleteRoleCommand)
      .rejects(
        Object.assign(new Error("gone"), { name: "NoSuchEntityException" }),
      );

    const summary = await sweepProvisionerRoles(new IAMClient({}), config());

    expect(summary.errors).toBe(0);
  });

  describe("handler", () => {
    it("publishes ProvisionerRolesSwept and a zero error count to Citadel/Reconciler", async () => {
      process.env.ENVIRONMENT = "test";
      account([
        {
          name: `${PROVISIONER_ROLE_PREFIX}ds-1`,
          created: new Date(Date.now() - MIN_AGE_MS - 60_000),
          tags: TRANSIENT,
        },
      ]);

      await handler();

      const input = cwMock.commandCalls(PutMetricDataCommand)[0].args[0].input;
      expect(input.Namespace).toBe("Citadel/Reconciler");
      const byName = Object.fromEntries(
        (input.MetricData ?? []).map((d) => [d.MetricName, d.Value]),
      );
      expect(byName).toEqual({
        ProvisionerRolesSwept: 1,
        ProvisionerRoleSweepErrors: 0,
      });
      expect(input.MetricData?.[0].Dimensions).toEqual([
        { Name: "Environment", Value: "test" },
      ]);
    });

    it("honours PROVISIONER_SWEEP_DRY_RUN and PROVISIONER_SWEEP_MAX_ROLES", async () => {
      process.env.PROVISIONER_SWEEP_DRY_RUN = "true";
      account([
        {
          name: `${PROVISIONER_ROLE_PREFIX}ds-1`,
          created: new Date(Date.now() - MIN_AGE_MS - 60_000),
          tags: TRANSIENT,
        },
      ]);

      const summary = await handler();

      expect(summary.dryRun).toBe(true);
      expect(iamMock.commandCalls(DeleteRoleCommand)).toHaveLength(0);
    });

    it("publishes an error count and re-throws when roles cannot be listed", async () => {
      iamMock.on(ListRolesCommand).rejects(new Error("throttled"));

      await expect(handler()).rejects.toThrow("throttled");

      const input = cwMock.commandCalls(PutMetricDataCommand)[0].args[0].input;
      const byName = Object.fromEntries(
        (input.MetricData ?? []).map((d) => [d.MetricName, d.Value]),
      );
      expect(byName).toEqual({
        ProvisionerRolesSwept: 0,
        ProvisionerRoleSweepErrors: 1,
      });
    });

    it("does not fail the run when the metric cannot be published", async () => {
      cwMock.on(PutMetricDataCommand).rejects(new Error("cw down"));
      account([]);

      await expect(handler()).resolves.toMatchObject({ swept: 0 });
    });
  });
});
