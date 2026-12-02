/**
 * Parity test: per-organisation governance enforcement mode (TypeScript side).
 *
 * Reads backend/test/fixtures/governance-org-mode-parity.json, which is also
 * consumed by arbiter/governance/__tests__/test_hierarchy_org_mode.py. Both
 * runtimes must produce the same result for every row.
 */
import * as fs from "fs";
import * as path from "path";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  __resetGovernanceFlagCacheForTest,
  effectiveEnforcementMode,
  effectiveGrandfatheringCutoff,
  resolveEffectiveAtForOrg,
  resolveEnforcementModeForOrgName,
} from "../src/utils/governance-flag";
import { EFFECTIVE_AT_UNRESOLVED } from "../src/utils/is-grandfathered";

interface ModeRow {
  deployment: "permissive" | "shadow" | "strict";
  orgOverride: string | null;
  expected: string;
}
interface CutoffRow {
  deployment: string | null;
  org: string | null;
  expected: string | null;
}
interface OrgRowsCase {
  name: string;
  reservation: Record<string, unknown> | null;
  row: Record<string, unknown> | null;
  expectedMode: string | null;
  expectedCutoff: string | null;
}
interface EffectiveCase {
  name: string;
  deploymentMode: "permissive" | "shadow" | "strict";
  deploymentCutoff: string | null;
  orgRow: Record<string, unknown>;
  expectedMode: string;
  expectedCutoff: string | null;
}
interface Fixture {
  unresolvedCutoff: string;
  modes: ModeRow[];
  cutoffs: CutoffRow[];
  orgRows: OrgRowsCase[];
  effective: EffectiveCase[];
}

const fixture: Fixture = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "fixtures", "governance-org-mode-parity.json"),
    "utf8",
  ),
);

describe("per-organisation enforcement mode parity fixture", () => {
  test("fixture sentinel equals the TypeScript sentinel", () => {
    expect(fixture.unresolvedCutoff).toBe(EFFECTIVE_AT_UNRESOLVED);
  });

  test("fixture covers the full 3x3 deployment/override table", () => {
    const modes = ["permissive", "shadow", "strict"];
    for (const d of modes) {
      for (const o of modes) {
        expect(
          fixture.modes.some((r) => r.deployment === d && r.orgOverride === o),
        ).toBe(true);
      }
    }
  });

  test.each(
    fixture.modes.map((r) => [r.deployment, r.orgOverride, r.expected]),
  )(
    "effectiveEnforcementMode(%s, %s) -> %s",
    (deployment, orgOverride, expected) => {
      expect(
        effectiveEnforcementMode(
          deployment as ModeRow["deployment"],
          orgOverride as string | null,
        ),
      ).toBe(expected);
    },
  );

  test.each(fixture.cutoffs.map((r) => [r.deployment, r.org, r.expected]))(
    "effectiveGrandfatheringCutoff(%s, %s) -> %s",
    (deployment, org, expected) => {
      expect(
        effectiveGrandfatheringCutoff(
          deployment as string | null,
          org as string | null,
        ),
      ).toBe(expected);
    },
  );
});

// ---------------------------------------------------------------------------
// Row interpretation: the same NAME# reservation -> organisation row rows the
// Python reader (`_load_org_override`) is pinned to.
// ---------------------------------------------------------------------------

const ssmMock = mockClient(SSMClient);
const ddbMock = mockClient(DynamoDBDocumentClient);
const ENV = "dev";
const NAME = "acme";
const ORG_UUID = "org-uuid-1";

function stubDeployment(mode: string, cutoff: string | null): void {
  ssmMock
    .on(GetParameterCommand, { Name: `/citadel/governance/enforce/${ENV}` })
    .resolves({ Parameter: { Value: mode } });
  const effectiveAtName = `/citadel/governance/effective_at/${ENV}`;
  if (cutoff === fixture.unresolvedCutoff) {
    ssmMock
      .on(GetParameterCommand, { Name: effectiveAtName })
      .rejects(new Error("simulated SSM failure"));
  } else {
    ssmMock
      .on(GetParameterCommand, { Name: effectiveAtName })
      .resolves({ Parameter: { Value: cutoff ?? "" } });
  }
}

function stubOrgRows(
  reservation: Record<string, unknown> | null,
  row: Record<string, unknown> | null,
): void {
  ddbMock
    .on(GetCommand, { Key: { orgId: `NAME#${NAME}` } })
    .resolves(reservation ? { Item: reservation } : {});
  ddbMock
    .on(GetCommand, { Key: { orgId: ORG_UUID } })
    .resolves(row ? { Item: row } : {});
}

const reservationNamesAnOrg = (r: Record<string, unknown> | null): boolean =>
  r?.itemType === "name_reservation" &&
  typeof r.reservedOrgId === "string" &&
  r.reservedOrgId === ORG_UUID;

describe("organisation row interpretation parity fixture", () => {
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

  test("the fixture has organisation row cases", () => {
    expect(fixture.orgRows.length).toBeGreaterThan(5);
    expect(fixture.effective.length).toBeGreaterThan(3);
  });

  test.each(fixture.orgRows.map((c) => [c.name, c] as const))(
    "orgRows: %s",
    async (_name, c) => {
      // Permissive deployment: the effective mode equals the override when
      // the row yields one, else the deployment mode.
      stubDeployment("permissive", null);
      stubOrgRows(c.reservation, c.row);

      expect(await resolveEnforcementModeForOrgName(NAME, ENV)).toBe(
        c.expectedMode ?? "permissive",
      );

      if (reservationNamesAnOrg(c.reservation)) {
        expect(await resolveEffectiveAtForOrg(ORG_UUID, ENV)).toBe(
          c.expectedCutoff,
        );
      } else {
        // No live organisation behind the name: no override of any kind.
        expect(c.expectedCutoff).toBeNull();
      }
    },
  );

  test.each(fixture.effective.map((c) => [c.name, c] as const))(
    "effective: %s",
    async (_name, c) => {
      stubDeployment(c.deploymentMode, c.deploymentCutoff);
      stubOrgRows(
        {
          orgId: `NAME#${NAME}`,
          itemType: "name_reservation",
          reservedOrgId: ORG_UUID,
        },
        { orgId: ORG_UUID, ...c.orgRow },
      );

      expect(await resolveEnforcementModeForOrgName(NAME, ENV)).toBe(
        c.expectedMode,
      );
      expect(await resolveEffectiveAtForOrg(ORG_UUID, ENV)).toBe(
        c.expectedCutoff,
      );
    },
  );
});
