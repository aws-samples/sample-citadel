/**
 * org-name.ts — write-boundary org-name validation (Wave-3B design item 1).
 *
 * assertOrgNameExists does a POINT GetItem on the NAME# reservation row and
 * rejects an absent row and a tombstoned row with DISTINCT messages. No
 * trim/normalize — exact match only (createOrganization stores names
 * verbatim; trimming here would let a stray-whitespace value validate
 * against a canonical name it doesn't byte-match).
 */

const mockSend = jest.fn();
jest.mock("@aws-sdk/lib-dynamodb", () => {
  const actual = jest.requireActual("@aws-sdk/lib-dynamodb");
  return {
    ...actual,
    GetCommand: jest
      .fn()
      .mockImplementation((input) => ({ _type: "Get", input })),
  };
});

import { GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  orgNameReservationKey,
  assertOrgNameExists,
  assertOrgNameNotReserved,
  type NameReservationItem,
} from "../org-name";
import { RESERVED_ORG_NAMES } from "../org-constants";

const fakeDoc = {
  send: mockSend,
} as unknown as import("@aws-sdk/lib-dynamodb").DynamoDBDocumentClient;

beforeEach(() => {
  jest.clearAllMocks();
});

describe("orgNameReservationKey", () => {
  test("builds the NAME# prefixed key verbatim, no trim", () => {
    expect(orgNameReservationKey("Acme")).toBe("NAME#Acme");
    expect(orgNameReservationKey(" Acme ")).toBe("NAME# Acme ");
  });
});

describe("assertOrgNameExists", () => {
  test("resolves for a live name_reservation row (point GetItem, not a Scan)", async () => {
    mockSend.mockResolvedValue({
      Item: {
        orgId: "NAME#Acme",
        itemType: "name_reservation",
        name: "Acme",
        createdAt: "2024-01-01T00:00:00Z",
      } satisfies NameReservationItem,
    });

    await expect(
      assertOrgNameExists(fakeDoc, "test-orgs", "Acme"),
    ).resolves.toBeUndefined();

    expect(mockSend).toHaveBeenCalledTimes(1);
    const call = mockSend.mock.calls[0][0];
    expect(GetCommand).toHaveBeenCalledWith({
      TableName: "test-orgs",
      Key: { orgId: "NAME#Acme" },
    });
    expect(call._type).toBe("Get");
  });

  test("rejects when no NAME# row exists, with a not-found message", async () => {
    mockSend.mockResolvedValue({ Item: undefined });

    await expect(
      assertOrgNameExists(fakeDoc, "test-orgs", "Ghost"),
    ).rejects.toThrow(/does not exist/i);
  });

  test("rejects a name_tombstone row with a distinct reuse-specific message", async () => {
    mockSend.mockResolvedValue({
      Item: {
        orgId: "NAME#Deleted",
        itemType: "name_tombstone",
        name: "Deleted",
        createdAt: "2024-01-01T00:00:00Z",
        tombstonedAt: "2024-02-01T00:00:00Z",
      } satisfies NameReservationItem,
    });

    await expect(
      assertOrgNameExists(fakeDoc, "test-orgs", "Deleted"),
    ).rejects.toThrow(/deleted and cannot be reused/i);
  });

  test("absent-row and tombstone messages are textually distinct", async () => {
    mockSend.mockResolvedValueOnce({ Item: undefined });
    let absentMessage = "";
    try {
      await assertOrgNameExists(fakeDoc, "test-orgs", "Ghost");
    } catch (err) {
      absentMessage = err instanceof Error ? err.message : "";
    }

    mockSend.mockResolvedValueOnce({
      Item: {
        orgId: "NAME#Deleted",
        itemType: "name_tombstone",
        name: "Deleted",
        createdAt: "2024-01-01T00:00:00Z",
      } satisfies NameReservationItem,
    });
    let tombstoneMessage = "";
    try {
      await assertOrgNameExists(fakeDoc, "test-orgs", "Deleted");
    } catch (err) {
      tombstoneMessage = err instanceof Error ? err.message : "";
    }

    expect(absentMessage).not.toBe("");
    expect(tombstoneMessage).not.toBe("");
    expect(absentMessage).not.toBe(tombstoneMessage);
  });

  test("is exact-match — a leading/trailing-whitespace variant is rejected when only the canonical name has a row (NO TRIM)", async () => {
    // The lookup key is built directly from the untrimmed input, so a
    // padded name resolves to a DIFFERENT NAME# key than the canonical
    // reservation row and misses — GetItem returns no Item.
    mockSend.mockResolvedValue({ Item: undefined });

    await expect(
      assertOrgNameExists(fakeDoc, "test-orgs", " Acme "),
    ).rejects.toThrow(/does not exist/i);

    expect(GetCommand).toHaveBeenCalledWith({
      TableName: "test-orgs",
      Key: { orgId: "NAME# Acme " },
    });
  });
});

describe("the all-organisations sentinel is not an organisation name (CIT-744)", () => {
  test.each(["All Organizations", "all organizations", "  ALL ORGANIZATIONS "])(
    "assertOrgNameExists refuses %j before any lookup, even when a row exists",
    async (name) => {
      mockSend.mockResolvedValue({
        Item: {
          orgId: `NAME#${name}`,
          itemType: "name_reservation",
          name,
          createdAt: "2024-01-01T00:00:00Z",
        } satisfies NameReservationItem,
      });

      await expect(
        assertOrgNameExists(fakeDoc, "test-orgs", name),
      ).rejects.toThrow(/reserved/i);
      expect(mockSend).not.toHaveBeenCalled();
    },
  );

  test("assertOrgNameNotReserved passes an ordinary name", () => {
    expect(() =>
      assertOrgNameNotReserved("All Organizations Inc"),
    ).not.toThrow();
    expect(() => assertOrgNameNotReserved("Acme")).not.toThrow();
  });

  test.each(["All Organizations", "all organizations", " All  Organizations "])(
    "assertOrgNameNotReserved refuses %j",
    (name) => {
      expect(() => assertOrgNameNotReserved(name)).toThrow(/reserved/i);
    },
  );
});

describe("the system organisation name is reserved (CIT-880)", () => {
  test.each(["system", " System ", "SYSTEM", "sYsTeM\t", "\n system"])(
    "assertOrgNameNotReserved refuses %j",
    (name) => {
      expect(() => assertOrgNameNotReserved(name)).toThrow(/reserved/i);
    },
  );

  test.each(["systems", "System Admin", "my system", "sys tem"])(
    "assertOrgNameNotReserved passes the ordinary name %j",
    (name) => {
      expect(() => assertOrgNameNotReserved(name)).not.toThrow();
    },
  );

  test("assertOrgNameExists refuses system before any lookup, even if a legacy row exists", async () => {
    mockSend.mockResolvedValue({
      Item: {
        orgId: "NAME#system",
        itemType: "name_reservation",
        name: "system",
        createdAt: "2024-01-01T00:00:00Z",
      } satisfies NameReservationItem,
    });

    await expect(
      assertOrgNameExists(fakeDoc, "test-orgs", "system"),
    ).rejects.toThrow(/reserved/i);
    expect(mockSend).not.toHaveBeenCalled();
  });

  test("every name on the one list is refused", () => {
    expect(RESERVED_ORG_NAMES.length).toBeGreaterThan(0);
    for (const name of RESERVED_ORG_NAMES) {
      expect(() => assertOrgNameNotReserved(name)).toThrow(/reserved/i);
    }
  });
});
