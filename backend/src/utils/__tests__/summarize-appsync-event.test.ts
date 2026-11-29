import { summarizeAppSyncEvent } from "../redact-auth";

const JWT = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhYmMxMjMifQ.c2lnbmF0dXJlLXZhbHVl";

const EVENT = {
  info: { fieldName: "updateProject", parentTypeName: "Mutation" },
  arguments: {
    projectId: "p-1",
    input: { name: "x", apiToken: "tok-123456" },
  },
  request: {
    headers: { authorization: `Bearer ${JWT}`, host: "example.com" },
  },
  identity: {
    sub: "user-1",
    username: "alice",
    "custom:organization": "acme",
    "cognito:groups": ["architect"],
    claims: { "custom:organization": "acme", token_use: "id" },
  },
};

describe("summarizeAppSyncEvent", () => {
  test("keeps field name, caller sub and org", () => {
    expect(summarizeAppSyncEvent(EVENT)).toMatchObject({
      fieldName: "updateProject",
      typeName: "Mutation",
      userId: "user-1",
      org: "acme",
    });
  });

  test("lists argument names but never argument values", () => {
    const s = summarizeAppSyncEvent(EVENT);
    expect(s.argumentKeys).toEqual(["projectId", "input"]);
    expect(JSON.stringify(s)).not.toContain("tok-123456");
  });

  test("omits headers, tokens and JWTs entirely", () => {
    const text = JSON.stringify(summarizeAppSyncEvent(EVENT));
    expect(text).not.toContain(JWT);
    expect(text).not.toContain("eyJ");
    expect(text).not.toMatch(/authorization|headers|host/i);
  });

  test("tolerates a missing identity, info and arguments", () => {
    expect(summarizeAppSyncEvent({})).toEqual({
      fieldName: undefined,
      typeName: undefined,
      userId: undefined,
      org: undefined,
      argumentKeys: [],
    });
    expect(() => summarizeAppSyncEvent(null)).not.toThrow();
  });

  test("reads sub and org from identity.claims when not on identity", () => {
    const s = summarizeAppSyncEvent({
      info: { fieldName: "f" },
      identity: { claims: { sub: "u-2", "custom:organization": "org-b" } },
    });
    expect(s).toMatchObject({ userId: "u-2", org: "org-b" });
  });
});
