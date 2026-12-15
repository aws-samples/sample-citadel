/**
 * assertMayWriteRecordById (CIT-774): a by-id write to a DRAFT follows the
 * by-id read rule; a record that is not DRAFT is left to the caller's own role
 * gate.
 */
import { assertMayWriteRecordById } from "../record-visibility";

const ORG = "org-a";

const eventFor = (groups: string[], sub: string) => ({
  identity: {
    sub,
    claims: { "custom:organization": ORG, "cognito:groups": groups },
  },
});

const NOT_FOUND = "Agent config not found: x";

describe("assertMayWriteRecordById", () => {
  test("refuses a DRAFT to a caller who is neither its creator nor an admin, with the given message", async () => {
    await expect(
      assertMayWriteRecordById(
        eventFor(["architect"], "u2"),
        { status: "DRAFT", orgId: ORG, createdBy: "u1" },
        NOT_FOUND,
      ),
    ).rejects.toThrow(NOT_FOUND);
  });

  test("allows the creator of a DRAFT", async () => {
    await expect(
      assertMayWriteRecordById(
        eventFor(["developer"], "u1"),
        { status: "DRAFT", orgId: ORG, createdBy: "u1" },
        NOT_FOUND,
      ),
    ).resolves.toBeUndefined();
  });

  test("allows an admin on a DRAFT of another user", async () => {
    await expect(
      assertMayWriteRecordById(
        eventFor(["admin"], "u9"),
        { status: "DRAFT", orgId: ORG, createdBy: "u1" },
        NOT_FOUND,
      ),
    ).resolves.toBeUndefined();
  });

  test("refuses a DRAFT when there is no event (fails closed)", async () => {
    await expect(
      assertMayWriteRecordById(
        undefined,
        { status: "DRAFT", orgId: ORG, createdBy: "u1" },
        NOT_FOUND,
      ),
    ).rejects.toThrow(NOT_FOUND);
  });

  test.each(["PENDING_APPROVAL", "APPROVED", "REJECTED", "DEPRECATED"])(
    "does not judge a %s record (the caller's role gate does)",
    async (status) => {
      await expect(
        assertMayWriteRecordById(
          eventFor(["developer"], "u2"),
          { status, orgId: ORG, createdBy: "u1" },
          NOT_FOUND,
        ),
      ).resolves.toBeUndefined();
    },
  );

  test("does not judge a legacy record with no status", async () => {
    await expect(
      assertMayWriteRecordById(
        eventFor(["developer"], "u2"),
        { orgId: ORG, createdBy: "u1" },
        NOT_FOUND,
      ),
    ).resolves.toBeUndefined();
  });
});
