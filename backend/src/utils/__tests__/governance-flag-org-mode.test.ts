/**
 * Per-organisation enforcement mode resolution in governance-flag.ts.
 *
 * The org override lives on the organisation row (`enforcementMode`,
 * `enforcementEffectiveAt`) and can only TIGHTEN the deployment mode. Any
 * failure reading the org row yields the deployment mode (the floor).
 */
import { mockClient } from "aws-sdk-client-mock";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  __resetGovernanceFlagCacheForTest,
  resolveEnforcementModeForOrg,
  resolveEnforcementModeForOrgName,
  resolveEffectiveAtForOrg,
  resolveEffectiveAtForOrgName,
  ORG_FAILURE_RETRY_TTL_SECONDS,
} from "../governance-flag";

const ssmMock = mockClient(SSMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);

const ENV = "dev";
const ORG = "11111111-1111-4111-8111-111111111111";

function setDeployment(mode: string, effectiveAt = ""): void {
  ssmMock
    .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
    .resolves({ Parameter: { Value: mode } });
  ssmMock
    .on(GetParameterCommand, {
      Name: `/citadel/governance/effective_at/${ENV}`,
    })
    .resolves({ Parameter: { Value: effectiveAt } });
}

function orgRow(attrs: Record<string, unknown>): void {
  ddbMock.on(GetCommand, { Key: { orgId: ORG } }).resolves({
    Item: { orgId: ORG, name: "acme", ...attrs },
  });
}

let now = 1_700_000_000_000;

describe("resolveEnforcementModeForOrg", () => {
  beforeEach(() => {
    ssmMock.reset();
    ddbMock.reset();
    __resetGovernanceFlagCacheForTest();
    process.env.ORGANIZATIONS_TABLE = "test-orgs";
    delete process.env.GOVERNANCE_FLAG_CACHE_TTL_SECONDS;
    now = 1_700_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("an org override stricter than the deployment mode wins", async () => {
    setDeployment("permissive");
    orgRow({ enforcementMode: "strict" });
    expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("strict");
  });

  test("an org override weaker than the deployment mode is ignored", async () => {
    setDeployment("strict");
    orgRow({ enforcementMode: "permissive" });
    expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("strict");
  });

  test("an org without an override gets the deployment mode", async () => {
    setDeployment("shadow");
    orgRow({});
    expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("shadow");
  });

  test("an unknown stored override value is ignored", async () => {
    setDeployment("shadow");
    orgRow({ enforcementMode: "STRICT" });
    expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("shadow");
  });

  test("a non-organisation row (itemType set) is never read as an override", async () => {
    setDeployment("permissive");
    orgRow({ itemType: "name_reservation", enforcementMode: "strict" });
    expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("permissive");
  });

  test("a missing org row yields the deployment mode", async () => {
    setDeployment("shadow");
    ddbMock.on(GetCommand).resolves({ Item: undefined });
    expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("shadow");
  });

  describe("read failure floors at the deployment mode", () => {
    test("a DynamoDB error yields the deployment mode and does not throw", async () => {
      setDeployment("shadow");
      ddbMock.on(GetCommand).rejects(new Error("ThrottlingException"));
      expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("shadow");
    });

    test("a failure after a good strict read does not serve the stale override", async () => {
      setDeployment("permissive");
      orgRow({ enforcementMode: "strict" });
      expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("strict");

      now += 61_000;
      ddbMock.reset();
      ddbMock.on(GetCommand).rejects(new Error("boom"));
      expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("permissive");
    });

    test("an unset ORGANIZATIONS_TABLE yields the deployment mode without a read", async () => {
      setDeployment("shadow");
      delete process.env.ORGANIZATIONS_TABLE;
      expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("shadow");
      expect(ddbMock.commandCalls(GetCommand)).toHaveLength(0);
    });

    test("a failed read is retried only after the failure retry TTL", async () => {
      setDeployment("shadow");
      ddbMock.on(GetCommand).rejects(new Error("boom"));
      await resolveEnforcementModeForOrg(ORG, ENV);
      await resolveEnforcementModeForOrg(ORG, ENV);
      expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1);

      now += (ORG_FAILURE_RETRY_TTL_SECONDS + 1) * 1000;
      orgRow({ enforcementMode: "strict" });
      expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("strict");
      expect(ddbMock.commandCalls(GetCommand)).toHaveLength(2);
    });
  });

  describe("per-org cache", () => {
    test("reads the org row once within 60 seconds", async () => {
      setDeployment("permissive");
      orgRow({ enforcementMode: "shadow" });
      await resolveEnforcementModeForOrg(ORG, ENV);
      now += 59_000;
      expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("shadow");
      expect(ddbMock.commandCalls(GetCommand)).toHaveLength(1);
    });

    test("re-reads after 60 seconds and picks up a changed override", async () => {
      setDeployment("permissive");
      orgRow({ enforcementMode: "shadow" });
      await resolveEnforcementModeForOrg(ORG, ENV);
      now += 61_000;
      ddbMock.reset();
      orgRow({ enforcementMode: "strict" });
      expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("strict");
    });

    test("different orgs are cached independently", async () => {
      setDeployment("permissive");
      const other = "22222222-2222-4222-8222-222222222222";
      orgRow({ enforcementMode: "strict" });
      ddbMock
        .on(GetCommand, { Key: { orgId: other } })
        .resolves({ Item: { orgId: other, name: "globex" } });
      expect(await resolveEnforcementModeForOrg(ORG, ENV)).toBe("strict");
      expect(await resolveEnforcementModeForOrg(other, ENV)).toBe("permissive");
    });
  });

  describe("by organisation name", () => {
    test("maps the NAME# reservation to the org row and applies its override", async () => {
      setDeployment("permissive");
      ddbMock.on(GetCommand, { Key: { orgId: "NAME#acme" } }).resolves({
        Item: {
          orgId: "NAME#acme",
          itemType: "name_reservation",
          reservedOrgId: ORG,
        },
      });
      orgRow({ enforcementMode: "strict" });
      expect(await resolveEnforcementModeForOrgName("acme", ENV)).toBe(
        "strict",
      );
    });

    test("a tombstoned or unknown name yields the deployment mode", async () => {
      setDeployment("shadow");
      ddbMock.on(GetCommand, { Key: { orgId: "NAME#gone" } }).resolves({
        Item: {
          orgId: "NAME#gone",
          itemType: "name_tombstone",
          reservedOrgId: ORG,
        },
      });
      expect(await resolveEnforcementModeForOrgName("gone", ENV)).toBe(
        "shadow",
      );
      expect(await resolveEnforcementModeForOrgName("nobody", ENV)).toBe(
        "shadow",
      );
    });

    test("a DynamoDB failure yields the deployment mode", async () => {
      setDeployment("shadow");
      ddbMock.on(GetCommand).rejects(new Error("boom"));
      expect(await resolveEnforcementModeForOrgName("acme", ENV)).toBe(
        "shadow",
      );
    });
  });
});

describe("resolveEffectiveAtForOrg", () => {
  beforeEach(() => {
    ssmMock.reset();
    ddbMock.reset();
    __resetGovernanceFlagCacheForTest();
    process.env.ORGANIZATIONS_TABLE = "test-orgs";
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("returns the earlier of the deployment and org cutoffs", async () => {
    setDeployment("shadow", "2026-06-01T00:00:00Z");
    orgRow({ enforcementEffectiveAt: "2026-05-15T00:00:00Z" });
    expect(await resolveEffectiveAtForOrg(ORG, ENV)).toBe(
      "2026-05-15T00:00:00Z",
    );
  });

  test("a later org cutoff does not loosen the deployment cutoff", async () => {
    setDeployment("shadow", "2026-05-15T00:00:00Z");
    orgRow({ enforcementEffectiveAt: "2026-06-01T00:00:00Z" });
    expect(await resolveEffectiveAtForOrg(ORG, ENV)).toBe(
      "2026-05-15T00:00:00Z",
    );
  });

  test("falls back to the deployment cutoff when the org read fails", async () => {
    setDeployment("shadow", "2026-05-15T00:00:00Z");
    ddbMock.on(GetCommand).rejects(new Error("boom"));
    expect(await resolveEffectiveAtForOrg(ORG, ENV)).toBe(
      "2026-05-15T00:00:00Z",
    );
  });
});

describe("resolveEffectiveAtForOrgName", () => {
  beforeEach(() => {
    ssmMock.reset();
    ddbMock.reset();
    __resetGovernanceFlagCacheForTest();
    process.env.ORGANIZATIONS_TABLE = "test-orgs";
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test("the earlier of the deployment and org cutoffs wins", async () => {
    setDeployment("shadow", "2026-05-15T00:00:00Z");
    ddbMock.on(GetCommand, { Key: { orgId: "NAME#acme" } }).resolves({
      Item: {
        orgId: "NAME#acme",
        itemType: "name_reservation",
        reservedOrgId: ORG,
      },
    });
    orgRow({ enforcementEffectiveAt: "2026-05-01T00:00:00Z" });
    expect(await resolveEffectiveAtForOrgName("acme", ENV)).toBe(
      "2026-05-01T00:00:00Z",
    );
  });

  test("an unknown name yields the deployment cutoff", async () => {
    setDeployment("shadow", "2026-05-15T00:00:00Z");
    expect(await resolveEffectiveAtForOrgName("nobody", ENV)).toBe(
      "2026-05-15T00:00:00Z",
    );
  });
});
