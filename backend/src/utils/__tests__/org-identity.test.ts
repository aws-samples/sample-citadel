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
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";

import {
  canonicalOrgName,
  createOrgMatcher,
  listLiveOrganisationNames,
  normaliseOrgName,
  sameOrganisation,
} from "../org-identity";

describe("normaliseOrgName", () => {
  test("lower-cases without trimming", () => {
    expect(normaliseOrgName("Default")).toBe("default");
    expect(normaliseOrgName(" Default ")).toBe(" default ");
  });
});

describe("canonicalOrgName", () => {
  test("an exact match wins even when another name differs only by case", () => {
    expect(canonicalOrgName("acme", ["Acme", "acme"])).toBe("acme");
    expect(canonicalOrgName("Acme", ["Acme", "acme"])).toBe("Acme");
  });

  test("resolves a case variant to the single live name", () => {
    expect(canonicalOrgName("default", ["Default", "Other"])).toBe("Default");
    expect(canonicalOrgName("DEFAULT", ["Default"])).toBe("Default");
  });

  test("is undefined when no live name matches", () => {
    expect(canonicalOrgName("default", ["Other"])).toBeUndefined();
    expect(canonicalOrgName("default", [])).toBeUndefined();
  });

  test("is undefined when several live names match and none is exact", () => {
    expect(canonicalOrgName("ACME", ["Acme", "acme"])).toBeUndefined();
  });
});

describe("sameOrganisation", () => {
  test("the four-app shape: 'default' and 'Default' are one org when only 'Default' exists", () => {
    expect(sameOrganisation("default", "Default", ["Default"])).toBe(true);
    expect(sameOrganisation("Default", "default", ["Default"])).toBe(true);
  });

  test("is false when the live list is empty (fails closed)", () => {
    expect(sameOrganisation("default", "Default", [])).toBe(false);
  });

  test("is false when 'default' and 'Default' are two live organisations", () => {
    expect(sameOrganisation("default", "Default", ["Default", "default"])).toBe(
      false,
    );
  });

  test("is false when a case variant matches several live organisations", () => {
    expect(sameOrganisation("DEFAULT", "Default", ["Default", "default"])).toBe(
      false,
    );
  });

  test("is false for names that differ by more than case", () => {
    expect(
      sameOrganisation("default", "Defaults", ["Default", "Defaults"]),
    ).toBe(false);
    expect(sameOrganisation("default ", "Default", ["Default"])).toBe(false);
  });

  test.each([
    [undefined, "Default"],
    ["default", undefined],
    ["", "Default"],
    ["default", ""],
  ])("is false when a side is missing or empty (%p, %p)", (a, b) => {
    expect(sameOrganisation(a, b, ["Default"])).toBe(false);
  });
});

describe("listLiveOrganisationNames", () => {
  const ddbMock = mockClient(DynamoDBDocumentClient);
  const doc = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: "us-east-1" }),
  );

  beforeEach(() => ddbMock.reset());

  test("scans live organisation rows only and follows pagination", async () => {
    ddbMock
      .on(ScanCommand)
      .resolvesOnce({
        Items: [{ name: "Default" }, { name: "Acme" }],
        LastEvaluatedKey: { orgId: "x" },
      })
      .resolvesOnce({ Items: [{ name: "Globex" }, { notName: 1 }] });

    await expect(listLiveOrganisationNames(doc, "orgs")).resolves.toEqual([
      "Default",
      "Acme",
      "Globex",
    ]);

    const calls = ddbMock.commandCalls(ScanCommand);
    expect(calls).toHaveLength(2);
    expect(calls[0].args[0].input).toMatchObject({
      TableName: "orgs",
      FilterExpression: expect.stringContaining(
        "attribute_not_exists(itemType)",
      ),
    });
    expect(calls[1].args[0].input.ExclusiveStartKey).toEqual({ orgId: "x" });
  });
});

describe("createOrgMatcher", () => {
  test("does not load the list when the names are not case variants", async () => {
    const load = jest.fn().mockResolvedValue(["Default"]);
    const match = createOrgMatcher(load);

    await expect(match("org-1", "org-2")).resolves.toBe(false);
    await expect(match("Default", "Default")).resolves.toBe(true);
    expect(load).not.toHaveBeenCalled();
  });

  test("loads the list once per matcher and reuses it", async () => {
    const load = jest.fn().mockResolvedValue(["Default"]);
    const match = createOrgMatcher(load);

    await expect(match("default", "Default")).resolves.toBe(true);
    await expect(match("DEFAULT", "Default")).resolves.toBe(true);
    expect(load).toHaveBeenCalledTimes(1);
  });

  test("fails closed and logs when the list cannot be loaded", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const match = createOrgMatcher(() => Promise.reject(new Error("denied")));

    await expect(match("default", "Default")).resolves.toBe(false);
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();
  });
});
