/**
 * Tests for chatter-subscription-authorizer (wave-2a tenancy fix, finding
 * 87a171ad section A).
 *
 * The `onChatter`/`onFabricationEvent` subscription fields gain an
 * `orgId: ID!` argument used by AppSync's implicit subscription filter,
 * but the filter alone is not isolation — a client could subscribe with
 * an arbitrary (victim) orgId and the filter would happily match once a
 * message with that orgId is published. This resolver is the connect-time
 * authorization gate: it must reject when the requested orgId does not
 * match the caller's own organization (unless the caller is an admin).
 */
import { AppSyncResolverEvent } from "aws-lambda";
import {
  handler,
  CrossOrgSubscriptionError,
} from "../chatter-subscription-authorizer";

jest.mock("../../utils/auth-event", () => ({
  extractOrgFromEvent: jest.fn(),
  isAdminFromEvent: jest.fn(),
}));

// The content-read decision has its own suites (utils/__tests__/
// content-read-confinement.test.ts and chatter-subscription-authorizer-
// admin-confinement.test.ts); here it is a stub.
const mockAdminContentReadRefused = jest.fn();
jest.mock("../../utils/platform-admin-confinement", () => ({
  adminContentReadRefused: (...args: unknown[]) =>
    mockAdminContentReadRefused(...args),
}));

const mockCheckLiveAuthority = jest.fn();
jest.mock("../../utils/live-authz-core", () => ({
  checkLiveAuthority: (...args: unknown[]) => mockCheckLiveAuthority(...args),
}));

import { extractOrgFromEvent, isAdminFromEvent } from "../../utils/auth-event";

const mockExtractOrg = extractOrgFromEvent as jest.Mock;
const mockIsAdmin = isAdminFromEvent as jest.Mock;

function makeEvent(
  requestedOrgId: string | undefined,
  fieldName: string = "onChatter",
): AppSyncResolverEvent<{ orgId: string }> {
  return {
    arguments: { orgId: requestedOrgId as string },
    info: {
      fieldName,
      parentTypeName: "Subscription",
      variables: {},
      selectionSetList: [],
      selectionSetGraphQL: "",
    },
    identity: {},
    source: null,
    request: { headers: {}, domainName: null },
    prev: null,
    stash: {},
  } as unknown as AppSyncResolverEvent<{ orgId: string }>;
}

beforeEach(() => {
  jest.resetAllMocks();
  // Live membership check allows by default; only the tests under "live
  // membership (CIT-463)" exercise a denial.
  mockCheckLiveAuthority.mockResolvedValue({ allowed: true });
  mockAdminContentReadRefused.mockResolvedValue(false);
});

describe("chatter-subscription-authorizer", () => {
  describe("cross-org reject", () => {
    it("rejects onChatter when requested orgId does not match caller's org", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");

      await expect(
        handler(makeEvent("org-victim", "onChatter")),
      ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
    });

    it("rejects onFabricationEvent when requested orgId does not match caller's org", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");

      await expect(
        handler(makeEvent("org-victim", "onFabricationEvent")),
      ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
    });

    it("rejects when the caller has no resolvable org at all (fail closed)", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue(null);

      await expect(handler(makeEvent("org-victim"))).rejects.toBeInstanceOf(
        CrossOrgSubscriptionError,
      );
    });

    it("rejects when no orgId argument is supplied at all", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");

      await expect(handler(makeEvent(undefined))).rejects.toBeInstanceOf(
        CrossOrgSubscriptionError,
      );
    });
  });

  describe("same-org allow", () => {
    it("allows onChatter when requested orgId matches caller's org", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");

      await expect(
        handler(makeEvent("org-mine", "onChatter")),
      ).resolves.toBeNull();
    });

    it("allows onFabricationEvent when requested orgId matches caller's org", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");

      await expect(
        handler(makeEvent("org-mine", "onFabricationEvent")),
      ).resolves.toBeNull();
    });
  });

  describe("platform admin (content-read confinement, CIT-657 PR 7)", () => {
    it("allows an admin when the confinement allows it, asking it about the requested org", async () => {
      mockIsAdmin.mockReturnValue(true);
      mockExtractOrg.mockResolvedValue(null);

      await expect(handler(makeEvent("org-any-tenant"))).resolves.toBeNull();

      expect(mockAdminContentReadRefused).toHaveBeenCalledWith(
        expect.anything(),
        "chatter-subscription-authorizer#handler",
        "org-any-tenant",
      );
      // The org comparison is the confinement's for an admin, and the live
      // check still runs (CIT-463): a demoted admin's stale token still
      // carries the admin group, so the watermark is the only thing that
      // refuses it.
      expect(mockExtractOrg).not.toHaveBeenCalled();
      expect(mockCheckLiveAuthority).toHaveBeenCalledTimes(1);
    });

    it("refuses an admin the confinement refuses, before the live check", async () => {
      mockIsAdmin.mockReturnValue(true);
      mockAdminContentReadRefused.mockResolvedValue(true);

      await expect(
        handler(makeEvent("org-any-tenant", "onChatter")),
      ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
      expect(mockCheckLiveAuthority).not.toHaveBeenCalled();
    });

    it("does not ask the confinement about a non-admin caller", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");

      await handler(makeEvent("org-mine"));
      expect(mockAdminContentReadRefused).not.toHaveBeenCalled();
    });

    it("refuses a demoted admin whose stale token still carries the admin group", async () => {
      mockIsAdmin.mockReturnValue(true);
      mockCheckLiveAuthority.mockResolvedValue({
        allowed: false,
        reason: "session_revoked",
      });

      await expect(
        handler(makeEvent("org-any-tenant", "onChatter")),
      ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
    });

    it("refuses an admin when the membership lookup fails (fail closed)", async () => {
      mockIsAdmin.mockReturnValue(true);
      mockCheckLiveAuthority.mockResolvedValue({
        allowed: false,
        reason: "liveauthz_lookup_failed",
      });

      await expect(
        handler(makeEvent("org-any-tenant", "onFabricationEvent")),
      ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
    });
  });

  describe("live membership (CIT-463)", () => {
    it("rejects a moved user on resubscribe, even though the stale claim still matches the request", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");
      mockCheckLiveAuthority.mockResolvedValue({
        allowed: false,
        reason: "membership_moved",
      });

      await expect(
        handler(makeEvent("org-mine", "onChatter")),
      ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
    });

    it("rejects a demoted/revoked caller", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");
      mockCheckLiveAuthority.mockResolvedValue({
        allowed: false,
        reason: "session_revoked",
      });

      await expect(
        handler(makeEvent("org-mine", "onFabricationEvent")),
      ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
    });

    it("fails closed when the membership lookup itself fails", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");
      mockCheckLiveAuthority.mockResolvedValue({
        allowed: false,
        reason: "liveauthz_lookup_failed",
      });

      await expect(
        handler(makeEvent("org-mine", "onChatter")),
      ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
    });

    it("runs the live check only after the org match already passed (short-circuit order)", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");

      await expect(
        handler(makeEvent("org-victim", "onChatter")),
      ).rejects.toBeInstanceOf(CrossOrgSubscriptionError);
      expect(mockCheckLiveAuthority).not.toHaveBeenCalled();
    });

    it("allows onChatter and onFabricationEvent identically when live and org checks both pass", async () => {
      mockIsAdmin.mockReturnValue(false);
      mockExtractOrg.mockResolvedValue("org-mine");
      mockCheckLiveAuthority.mockResolvedValue({ allowed: true });

      await expect(
        handler(makeEvent("org-mine", "onChatter")),
      ).resolves.toBeNull();
      await expect(
        handler(makeEvent("org-mine", "onFabricationEvent")),
      ).resolves.toBeNull();
      expect(mockCheckLiveAuthority).toHaveBeenCalledTimes(2);
    });
  });
});
