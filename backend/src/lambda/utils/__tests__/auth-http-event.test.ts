/**
 * Tests for auth-http-event.ts — HTTP API (payload format 2.0) JWT-claims
 * org/admin extraction. Mirrors backend/src/utils/auth-event.ts's claim
 * reading discipline but targets the HttpUserPoolAuthorizer claims shape
 * (`event.requestContext.authorizer.jwt.claims`), with NO Cognito
 * AdminGetUser fallback — the JWT authorizer guarantees a validated token.
 */
import {
  extractOrgFromHttpEvent,
  isAdminFromHttpEvent,
  viewerFromHttpEvent,
} from "../auth-http-event";
import type { APIGatewayProxyEventV2WithJWTAuthorizer } from "aws-lambda";

function makeEvent(
  claims: Record<string, unknown>,
): APIGatewayProxyEventV2WithJWTAuthorizer {
  return {
    requestContext: {
      authorizer: {
        jwt: {
          claims,
          scopes: null,
        },
      },
    },
  } as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
}

describe("extractOrgFromHttpEvent", () => {
  test("returns the custom:organization claim when present", () => {
    const event = makeEvent({ "custom:organization": "org-123" });
    expect(extractOrgFromHttpEvent(event)).toBe("org-123");
  });

  test("returns null when the claim is absent", () => {
    const event = makeEvent({});
    expect(extractOrgFromHttpEvent(event)).toBeNull();
  });

  test("returns null when the claim is an empty string", () => {
    const event = makeEvent({ "custom:organization": "" });
    expect(extractOrgFromHttpEvent(event)).toBeNull();
  });

  test("returns null when authorizer/jwt/claims is entirely missing", () => {
    const event = {} as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
    expect(extractOrgFromHttpEvent(event)).toBeNull();
  });
});

describe("isAdminFromHttpEvent", () => {
  // finding 7aa877f8: custom:role alone is not a trustworthy admin signal
  // (client-writable via UpdateUserAttributes absent an explicit Cognito
  // WriteAttributes allow-list). Admin must be group-derived.
  test("KEY ESCALATION TEST: false when custom:role === 'admin' but cognito:groups does not include admin", () => {
    const event = makeEvent({
      "custom:role": "admin",
      "cognito:groups": ["viewer"],
    });
    expect(isAdminFromHttpEvent(event)).toBe(false);
  });

  test("KEY ESCALATION TEST: false when custom:role === 'admin' and cognito:groups is absent", () => {
    const event = makeEvent({ "custom:role": "admin" });
    expect(isAdminFromHttpEvent(event)).toBe(false);
  });

  test("true for a genuine group admin regardless of custom:role", () => {
    const event = makeEvent({
      "custom:role": "developer",
      "cognito:groups": ["admin"],
    });
    expect(isAdminFromHttpEvent(event)).toBe(true);
  });

  test("false when custom:role is a non-admin role", () => {
    const event = makeEvent({ "custom:role": "developer" });
    expect(isAdminFromHttpEvent(event)).toBe(false);
  });

  // CIT-213: this module's only role predicate is admin; the claim shape it
  // reads is cognito:groups exclusively. A caller with a non-admin group and
  // a forged custom:role=admin is still not admin.
  test("KEY ESCALATION TEST (CIT-213): custom:role === 'admin' with a non-admin group (architect) is not admin", () => {
    const event = makeEvent({
      "custom:role": "admin",
      "cognito:groups": ["architect"],
    });
    expect(isAdminFromHttpEvent(event)).toBe(false);
  });

  test("true when cognito:groups is a JS array containing 'admin'", () => {
    const event = makeEvent({ "cognito:groups": ["viewer", "admin"] });
    expect(isAdminFromHttpEvent(event)).toBe(true);
  });

  test("true when cognito:groups is a comma-separated string containing 'admin'", () => {
    const event = makeEvent({ "cognito:groups": "viewer, admin, editor" });
    expect(isAdminFromHttpEvent(event)).toBe(true);
  });

  test("false when cognito:groups does not contain 'admin' (array)", () => {
    const event = makeEvent({ "cognito:groups": ["viewer", "editor"] });
    expect(isAdminFromHttpEvent(event)).toBe(false);
  });

  test("false when cognito:groups does not contain 'admin' (string)", () => {
    const event = makeEvent({ "cognito:groups": "viewer,editor" });
    expect(isAdminFromHttpEvent(event)).toBe(false);
  });

  test("false when neither claim is present", () => {
    const event = makeEvent({});
    expect(isAdminFromHttpEvent(event)).toBe(false);
  });

  test("false when authorizer/jwt/claims is entirely missing", () => {
    const event = {} as unknown as APIGatewayProxyEventV2WithJWTAuthorizer;
    expect(isAdminFromHttpEvent(event)).toBe(false);
  });
});

describe("viewerFromHttpEvent (CIT-819)", () => {
  test("reads user, organisation and groups from the verified claims", () => {
    const viewer = viewerFromHttpEvent(
      makeEvent({
        sub: "user-1",
        "custom:organization": "org-1",
        "cognito:groups": ["architect", "architect", "admin"],
      }),
    );
    expect(viewer).toEqual({
      isAdmin: true,
      roles: ["architect", "admin"],
      orgId: "org-1",
      userId: "user-1",
    });
  });

  test("accepts the comma-separated groups shape and falls back to username", () => {
    const viewer = viewerFromHttpEvent(
      makeEvent({ username: "u-name", "cognito:groups": "architect, qa" }),
    );
    expect(viewer.roles).toEqual(["architect", "qa"]);
    expect(viewer.isAdmin).toBe(false);
    expect(viewer.userId).toBe("u-name");
  });

  test("no identity claims gives a null user and org, and no roles", () => {
    expect(viewerFromHttpEvent(makeEvent({}))).toEqual({
      isAdmin: false,
      roles: [],
      orgId: null,
      userId: null,
    });
  });

  test("custom:role never grants a role", () => {
    const viewer = viewerFromHttpEvent(
      makeEvent({ sub: "u", "custom:role": "admin" }),
    );
    expect(viewer.isAdmin).toBe(false);
    expect(viewer.roles).toEqual([]);
  });
});
