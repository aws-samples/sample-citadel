/**
 * Tests for design-progress-subscription-authorizer (finding 195b2a58
 * item b).
 *
 * The `onDesignProgress(projectId: ID!)` subscription field gains a
 * connect-time authorization gate, mirroring chatter-subscription-authorizer.ts
 * but scoped by PROJECT (via the shared assertProjectAccess gate) rather
 * than by org, since onDesignProgress's implicit filter argument is
 * projectId, not orgId.
 */
import { AppSyncResolverEvent } from "aws-lambda";
import {
  handler,
  CrossOrgDesignProgressSubscriptionError,
} from "../design-progress-subscription-authorizer";

const assertProjectAccessMock = jest.fn();
jest.mock("../../utils/project-access", () => ({
  assertProjectAccess: (...args: unknown[]) => assertProjectAccessMock(...args),
}));

jest.mock("../../utils/appsync", () => ({
  getUserId: jest.fn().mockReturnValue("user-123"),
}));

const mockCheckLiveAuthority = jest.fn();
jest.mock("../../utils/live-authz-read", () => ({
  checkLiveAuthority: (...args: unknown[]) => mockCheckLiveAuthority(...args),
}));

function makeEvent(
  requestedProjectId: string | undefined,
): AppSyncResolverEvent<{ projectId: string }> {
  return {
    arguments: { projectId: requestedProjectId as string },
    info: {
      fieldName: "onDesignProgress",
      parentTypeName: "Subscription",
      variables: {},
      selectionSetList: [],
      selectionSetGraphQL: "",
    },
    identity: { sub: "user-123" },
    source: null,
    request: { headers: {}, domainName: null },
    prev: null,
    stash: {},
  } as unknown as AppSyncResolverEvent<{ projectId: string }>;
}

beforeEach(() => {
  assertProjectAccessMock.mockReset();
  mockCheckLiveAuthority.mockReset();
  // Live membership check allows by default; only the tests under "live
  // membership (CIT-463)" exercise a denial.
  mockCheckLiveAuthority.mockResolvedValue({ allowed: true });
});

describe("design-progress-subscription-authorizer", () => {
  it("rejects when assertProjectAccess denies (cross-project/cross-org caller)", async () => {
    assertProjectAccessMock.mockRejectedValue(new Error("Access denied"));

    await expect(handler(makeEvent("victim-proj"))).rejects.toBeInstanceOf(
      CrossOrgDesignProgressSubscriptionError,
    );
  });

  it("rejects when no projectId argument is supplied at all", async () => {
    assertProjectAccessMock.mockRejectedValue(new Error("Access denied"));

    await expect(handler(makeEvent(undefined))).rejects.toBeInstanceOf(
      CrossOrgDesignProgressSubscriptionError,
    );
  });

  it("allows when assertProjectAccess resolves (owner, org member, or admin)", async () => {
    assertProjectAccessMock.mockResolvedValue(undefined);

    await expect(handler(makeEvent("my-proj"))).resolves.toBeNull();
    expect(assertProjectAccessMock).toHaveBeenCalledWith(
      "my-proj",
      "user-123",
      expect.anything(),
      "content-read",
    );
  });

  describe("live membership (CIT-463)", () => {
    it("rejects a revoked/moved caller even though project access passed", async () => {
      assertProjectAccessMock.mockResolvedValue(undefined);
      mockCheckLiveAuthority.mockResolvedValue({
        allowed: false,
        reason: "session_revoked",
      });

      await expect(handler(makeEvent("my-proj"))).rejects.toBeInstanceOf(
        CrossOrgDesignProgressSubscriptionError,
      );
    });

    it("fails closed when the membership lookup itself fails", async () => {
      assertProjectAccessMock.mockResolvedValue(undefined);
      mockCheckLiveAuthority.mockResolvedValue({
        allowed: false,
        reason: "liveauthz_lookup_failed",
      });

      await expect(handler(makeEvent("my-proj"))).rejects.toBeInstanceOf(
        CrossOrgDesignProgressSubscriptionError,
      );
    });

    it("skips the live check when project access already denied", async () => {
      assertProjectAccessMock.mockRejectedValue(new Error("Access denied"));

      await expect(handler(makeEvent("victim-proj"))).rejects.toBeInstanceOf(
        CrossOrgDesignProgressSubscriptionError,
      );
      expect(mockCheckLiveAuthority).not.toHaveBeenCalled();
    });

    it("allows when both project access and the live check pass", async () => {
      assertProjectAccessMock.mockResolvedValue(undefined);

      await expect(handler(makeEvent("my-proj"))).resolves.toBeNull();
      expect(mockCheckLiveAuthority).toHaveBeenCalledTimes(1);
    });
  });
});
