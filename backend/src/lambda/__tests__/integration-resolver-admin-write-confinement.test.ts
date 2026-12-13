/**
 * CIT-657 (PR 6 of 6): createIntegration confines a platform admin to its own
 * organisation (it accepted any `input.orgId`), staged under the role-gate
 * mode (decision 67cfcecc, P7 B). A refusal comes before the Secrets Manager
 * call, the SSM parameters and the DynamoDB row.
 *
 * A call that passes the organisation check stops at the next step, an unknown
 * connector type, so the allowed cases need no AWS fakes beyond the mode.
 */
process.env.INTEGRATIONS_TABLE = "test-integrations";

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";

const ssmMock = mockClient(SSMClient);

import { handler } from "../integration-resolver";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";

const NEXT_STEP = /Unknown connector type/;

function adminEvent(inputOrg: string, callerOrg?: string) {
  return {
    info: { fieldName: "createIntegration" },
    arguments: {
      input: {
        orgId: inputOrg,
        integrationType: "NOT_A_CONNECTOR",
        name: "n",
        credentials: {},
        config: {},
      },
    },
    identity: {
      sub: "u-admin",
      username: "u-admin",
      claims: {
        "cognito:groups": ["admin"],
        ...(callerOrg ? { "custom:organization": callerOrg } : {}),
      },
    },
  };
}

function setMode(mode: string): void {
  ssmMock.reset();
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: mode } });
}

let logSpy: jest.SpyInstance;
function emitted(metric: string): Record<string, unknown>[] {
  return logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith("{") && l.includes(`"${metric}"`))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

beforeEach(() => {
  process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
  __resetRoleGateModeForTest();
  setMode("strict");
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ROLE_GATE_PARAMETER;
});

describe("createIntegration: platform-admin write confinement", () => {
  test("strict: refuses an admin of org-a creating for org-b", async () => {
    await expect(
      handler(adminEvent("org-b", "org-a") as never),
    ).rejects.toThrow(
      "Access denied: orgId does not match caller's organization",
    );
  });

  test("strict: refuses an admin with no organisation claim", async () => {
    await expect(handler(adminEvent("org-b") as never)).rejects.toThrow(
      "Access denied: orgId does not match caller's organization",
    );
  });

  test("strict: an admin of org-b creating for org-b passes the organisation check", async () => {
    await expect(
      handler(adminEvent("org-b", "org-b") as never),
    ).rejects.toThrow(NEXT_STEP);
    expect(emitted("PlatformAdminCrossOrgAccess")).toHaveLength(0);
  });

  test("an unreadable mode reads strict and refuses", async () => {
    ssmMock.reset();
    ssmMock.on(GetParameterCommand).rejects(new Error("ssm down"));
    await expect(
      handler(adminEvent("org-b", "org-a") as never),
    ).rejects.toThrow("Access denied");
  });

  test("shadow: passes the organisation check and records one would-block metric", async () => {
    setMode("shadow");
    await expect(
      handler(adminEvent("org-b", "org-a") as never),
    ).rejects.toThrow(NEXT_STEP);
    const wouldBlock = emitted("PlatformAdminWriteWouldBlock");
    expect(wouldBlock).toHaveLength(1);
    expect(wouldBlock[0].Site).toBe("integration-resolver#createIntegration");
  });
});
