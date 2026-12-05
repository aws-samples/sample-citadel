/**
 * org-identity.ts: the single place that decides whether two organisation
 * names denote the same organisation when they differ only by letter case
 * (an app manifest that stores "default" and an agent that carries
 * "Default").
 *
 * Organisation names are reserved by exact case (`NAME#<name>`), so "Acme"
 * and "acme" can be two different organisations. A bare lower-case compare
 * would let one read the other's agents. The comparison therefore only
 * succeeds when the live organisation list proves both strings resolve to
 * one organisation, and it fails closed otherwise.
 *
 * CIT-589: a name that belonged to a DELETED organisation (its `NAME#` row is a
 * tombstone) is stale, not a mis-cased live name. It never resolves, so it can
 * never be mapped onto a live organisation that differs from it only by case.
 * Organisations are compared by their canonical id (the organisation row's
 * `orgId`), never by the stale name.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import {
  canonicalOrgId,
  createOrgMatcher,
  listOrganisationDirectory,
  normaliseOrgName,
  sameOrganisation,
  type OrgDirectory,
} from "../org-identity";

/** A directory of live organisations (id u-<name>) and deleted names. */
function dir(live: string[], deleted: string[] = []): OrgDirectory {
  return {
    live: live.map((name) => ({ orgId: `u-${name}`, name })),
    deletedNames: deleted,
  };
}

describe("normaliseOrgName", () => {
  test("lower-cases without trimming", () => {
    expect(normaliseOrgName("Default")).toBe("default");
    expect(normaliseOrgName(" Default ")).toBe(" default ");
  });
});

describe("canonicalOrgId", () => {
  test("an exact match wins even when another name differs only by case", () => {
    const d = dir(["Acme", "acme"]);
    expect(canonicalOrgId("acme", d)).toBe("u-acme");
    expect(canonicalOrgId("Acme", d)).toBe("u-Acme");
  });

  test("resolves a case variant to the single live organisation", () => {
    expect(canonicalOrgId("default", dir(["Default", "Other"]))).toBe(
      "u-Default",
    );
    expect(canonicalOrgId("DEFAULT", dir(["Default"]))).toBe("u-Default");
  });

  test("is undefined when no live name matches", () => {
    expect(canonicalOrgId("default", dir(["Other"]))).toBeUndefined();
    expect(canonicalOrgId("default", dir([]))).toBeUndefined();
  });

  test("is undefined when several live names match and none is exact", () => {
    expect(canonicalOrgId("ACME", dir(["Acme", "acme"]))).toBeUndefined();
  });

  test("a live row without an orgId resolves to its name", () => {
    expect(
      canonicalOrgId("default", {
        live: [{ name: "Default" }],
        deletedNames: [],
      }),
    ).toBe("Default");
  });

  test("a deleted organisation's name never resolves (CIT-589)", () => {
    // "Acme" was deleted; "acme" was created afterwards and is live.
    const d = dir(["acme"], ["Acme"]);
    expect(canonicalOrgId("Acme", d)).toBeUndefined();
    expect(canonicalOrgId("acme", d)).toBe("u-acme");
  });

  test("a deleted name does not stop an unrelated case variant resolving", () => {
    // "Default" is live, "default" was never an organisation, "Other" is gone.
    expect(canonicalOrgId("default", dir(["Default"], ["Other"]))).toBe(
      "u-Default",
    );
  });
});

describe("sameOrganisation", () => {
  test("the four-app shape: 'default' and 'Default' are one org when only 'Default' exists", () => {
    expect(sameOrganisation("default", "Default", dir(["Default"]))).toBe(true);
    expect(sameOrganisation("Default", "default", dir(["Default"]))).toBe(true);
  });

  test("is false when the live list is empty (fails closed)", () => {
    expect(sameOrganisation("default", "Default", dir([]))).toBe(false);
  });

  test("is false when 'default' and 'Default' are two live organisations", () => {
    expect(
      sameOrganisation("default", "Default", dir(["Default", "default"])),
    ).toBe(false);
  });

  test("is false when a case variant matches several live organisations", () => {
    expect(
      sameOrganisation("DEFAULT", "Default", dir(["Default", "default"])),
    ).toBe(false);
  });

  test("is false for names that differ by more than case", () => {
    expect(
      sameOrganisation("default", "Defaults", dir(["Default", "Defaults"])),
    ).toBe(false);
    expect(sameOrganisation("default ", "Default", dir(["Default"]))).toBe(
      false,
    );
  });

  test.each([
    [undefined, "Default"],
    ["default", undefined],
    ["", "Default"],
    ["default", ""],
  ])("is false when a side is missing or empty (%p, %p)", (a, b) => {
    expect(sameOrganisation(a, b, dir(["Default"]))).toBe(false);
  });

  // CIT-589: the stale name of a deleted organisation must not read as the
  // live tenant that differs from it only by case, in either direction.
  test.each([
    ["Acme", "acme"],
    ["acme", "Acme"],
  ])(
    "is false for the deleted name and a live case variant (%p, %p)",
    (a, b) => {
      expect(sameOrganisation(a, b, dir(["acme"], ["Acme"]))).toBe(false);
    },
  );

  test("is false for the live name and a deleted case variant", () => {
    expect(sameOrganisation("acme", "Acme", dir(["Acme"], ["acme"]))).toBe(
      false,
    );
  });

  test("keeps the case-only tolerance for live names when other names are deleted", () => {
    expect(
      sameOrganisation("default", "Default", dir(["Default"], ["Acme"])),
    ).toBe(true);
  });
});

describe("listOrganisationDirectory", () => {
  const ddbMock = mockClient(DynamoDBDocumentClient);
  const doc = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: "us-east-1" }),
  );

  beforeEach(() => ddbMock.reset());

  test("scans live and tombstone rows, follows pagination, and ignores other rows", async () => {
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({
        Items: [
          { orgId: "u1", name: "Default" },
          { orgId: "u2", name: "Acme" },
          { orgId: "NAME#Gone", itemType: "name_tombstone", name: "Gone" },
        ],
        LastEvaluatedKey: { orgId: "x" },
      })
      .resolvesOnce({
        Items: [
          { orgId: "u3", name: "Globex" },
          { notName: 1 },
          // A live reservation is neither an organisation nor a deleted name.
          { orgId: "NAME#Acme", itemType: "name_reservation", name: "Acme" },
        ],
      });

    await expect(listOrganisationDirectory(doc, "orgs")).resolves.toEqual({
      live: [
        { orgId: "u1", name: "Default" },
        { orgId: "u2", name: "Acme" },
        { orgId: "u3", name: "Globex" },
      ],
      deletedNames: ["Gone"],
    });

    const calls = ddbMock.commandCalls(ScanCommand);
    expect(calls).toHaveLength(2);
    expect(calls[0].args[0].input).toMatchObject({
      TableName: "orgs",
      FilterExpression: expect.stringContaining(
        "attribute_not_exists(itemType)",
      ),
    });
    expect(calls[0].args[0].input.FilterExpression).toContain(
      "itemType = :tombstone",
    );
    expect(calls[0].args[0].input.ExpressionAttributeValues).toEqual({
      ":tombstone": "name_tombstone",
    });
    expect(calls[1].args[0].input.ExclusiveStartKey).toEqual({ orgId: "x" });
  });
});

describe("listOrganisationDirectory consistentRead option", () => {
  const ddbMock = mockClient(DynamoDBDocumentClient);
  const doc = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: "us-east-1" }),
  );

  beforeEach(() => {
    ddbMock.reset();
    ddbMock.on(ScanCommand).resolves({ Items: [] });
  });

  test("scans eventually consistent by default", async () => {
    await listOrganisationDirectory(doc, "orgs");
    expect(
      ddbMock.commandCalls(ScanCommand)[0].args[0].input.ConsistentRead,
    ).toBeUndefined();
  });

  test("scans strongly consistent when asked, on every page", async () => {
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({ Items: [], LastEvaluatedKey: { orgId: "x" } })
      .resolvesOnce({ Items: [] });
    await listOrganisationDirectory(doc, "orgs", { consistentRead: true });
    const calls = ddbMock.commandCalls(ScanCommand);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.args[0].input.ConsistentRead).toBe(true);
    }
  });
});

describe("createOrgMatcher", () => {
  test("does not load the list when the names are not case variants", async () => {
    const load = jest.fn().mockResolvedValue(dir(["Default"]));
    const match = createOrgMatcher(load);

    await expect(match("org-1", "org-2")).resolves.toBe(false);
    await expect(match("Default", "Default")).resolves.toBe(true);
    expect(load).not.toHaveBeenCalled();
  });

  test("loads the list once per matcher and reuses it", async () => {
    const load = jest.fn().mockResolvedValue(dir(["Default"]));
    const match = createOrgMatcher(load);

    await expect(match("default", "Default")).resolves.toBe(true);
    await expect(match("DEFAULT", "Default")).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("does not map a deleted organisation's name onto a live case variant", async () => {
    const match = createOrgMatcher(() =>
      Promise.resolve(dir(["acme"], ["Acme"])),
    );

    await expect(match("Acme", "acme")).resolves.toBe(false);
    await expect(match("acme", "Acme")).resolves.toBe(false);
  });

  test("fails closed and logs when the list cannot be loaded", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const match = createOrgMatcher(() => Promise.reject(new Error("denied")));

    await expect(match("default", "Default")).resolves.toBe(false);
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});
