/**
 * CIT-657 (PR 7): a platform admin's subscribe to another organisation's
 * chatter or fabrication stream is a content read, confined to the admin's own
 * organisation and staged under the role-gate mode (decisions 1bdd694c P2 B
 * and 67cfcecc P7 B). The refusal comes before the live membership check.
 *
 *   strict      refused (an admin with no organisation claim: refused)
 *   shadow      allowed; one PlatformAdminContentReadWouldBlock metric
 *   permissive  allowed; the same would-block record
 *   unreadable  the mode resolves to strict, so refused
 */
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { mockClient } from "aws-sdk-client-mock";
import type { AppSyncResolverEvent } from "aws-lambda";

const mockCheckLiveAuthority = jest.fn();
jest.mock("../../utils/live-authz-core", () => ({
  checkLiveAuthority: (...args: unknown[]) => mockCheckLiveAuthority(...args),
}));

import {
  handler,
  CrossOrgSubscriptionError,
} from "../chatter-subscription-authorizer";
import { __resetRoleGateModeForTest } from "../../utils/role-gate-mode";

const ssmMock = mockClient(SSMClient);

function makeEvent(
  requestedOrgId: string,
  claims: Record<string, unknown>,
  fieldName = "onChatter",
): AppSyncResolverEvent<{ orgId: string }> {
  return {
    arguments: { orgId: requestedOrgId },
    info: { fieldName },
    identity: { sub: "u-1", claims: { sub: "u-1", ...claims } },
  } as unknown as AppSyncResolverEvent<{ orgId: string }>;
}

const ADMIN_A = { "cognito:groups": ["admin"], "custom:organization": "org-a" };
const ADMIN_NO_ORG = { "cognito:groups": ["admin"] };

function setMode(mode: string | Error): void {
  ssmMock.reset();
  if (mode instanceof Error) {
    ssmMock.on(GetParameterCommand).rejects(mode);
  } else {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: mode } });
  }
}

let logSpy: jest.SpyInstance;
const emitted = (metric: string): Record<string, unknown>[] =>
  logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.startsWith("{") && l.includes(`"${metric}"`))
    .map((l) => JSON.parse(l) as Record<string, unknown>);

beforeEach(() => {
  process.env.ROLE_GATE_PARAMETER = "/citadel/authz/role-gate/test";
  __resetRoleGateModeForTest();
  setMode("strict");
  mockCheckLiveAuthority.mockReset();
  mockCheckLiveAuthority.mockResolvedValue({ allowed: true });
  logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.ROLE_GATE_PARAMETER;
});

describe.each(["onChatter", "onFabricationEvent"])("%s", (field) => {
  test("strict: an admin of org-a subscribing to org-b is refused before the live check", async () => {
    await expect(
      handler(makeEvent("org-b", ADMIN_A, field)),
    ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
    expect(mockCheckLiveAuthority).not.toHaveBeenCalled();
    expect(emitted("PlatformAdminCrossOrgAccess")).toHaveLength(0);
  });

  test("strict: an admin with no organisation claim is refused", async () => {
    await expect(
      handler(makeEvent("org-b", ADMIN_NO_ORG, field)),
    ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
  });

  test("strict: an admin subscribing to its own organisation passes and reads no mode", async () => {
    await expect(
      handler(makeEvent("org-a", ADMIN_A, field)),
    ).resolves.toBeNull();
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  test("an unreadable mode reads strict and refuses", async () => {
    setMode(new Error("ssm down"));
    await expect(
      handler(makeEvent("org-b", ADMIN_A, field)),
    ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
  });

  test.each(["shadow", "permissive"])(
    "%s: the subscribe passes, one would-block metric, audited as content-read",
    async (mode) => {
      setMode(mode);
      await expect(
        handler(makeEvent("org-b", ADMIN_A, field)),
      ).resolves.toBeNull();
      const wouldBlock = emitted("PlatformAdminContentReadWouldBlock");
      expect(wouldBlock).toHaveLength(1);
      expect(wouldBlock[0].Site).toBe(
        "chatter-subscription-authorizer#handler",
      );
      expect(emitted("PlatformAdminCrossOrgAccess")[0].Access).toBe(
        "content-read",
      );
    },
  );

  test("a member of another organisation is still refused", async () => {
    await expect(
      handler(makeEvent("org-b", { "custom:organization": "org-a" }, field)),
    ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
  });
});
