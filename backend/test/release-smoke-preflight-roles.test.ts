/**
 * release-smoke-preflight-roles.test.ts (CIT-749)
 *
 * The harness's arrange() needs project:create (project_manager or admin) and
 * the governance permissions spec:approve, eval:author, eval:approve (architect
 * or admin); the cut and promote steps need release:cut and release:promote
 * (architect or admin). A fixture user in the architect group alone passed
 * sign-in and the organisation check, then failed at createProject (2026-12-09
 * dev run). cognitoAuth must now refuse a token whose groups do not cover every
 * step, naming the missing role, before any AppSync call.
 *
 * Nothing here reaches AWS: the Cognito client is replaced by a stub.
 */
const mockSend = jest.fn();
jest.mock(
  "@aws-sdk/client-cognito-identity-provider",
  () => ({
    CognitoIdentityProviderClient: jest.fn(() => ({ send: mockSend })),
    InitiateAuthCommand: jest.fn((input: unknown) => ({ input })),
  }),
  { virtual: true },
);

import {
  FIXTURE_ROLE_REQUIREMENTS,
  assertTokenRolesCoverFixture,
} from "../../scripts/smoke/release-path/env";
import { hasPermission } from "../src/utils/auth";

function fakeJwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64(claims)}.sig`;
}

const ORG = { "custom:organization": "SMOKE-RELEASE-FIXTURE-ORG" };

const SET_ENV: Record<string, string> = {
  AWS_REGION: "us-west-2",
  GRAPHQL_API_URL: "https://example.invalid/graphql",
  USER_POOL_ID: "us-west-2_testpool",
  USER_POOL_CLIENT_ID: "testclient",
  SMOKE_FIXTURE_USERNAME: "fixture@example.invalid",
  SMOKE_FIXTURE_PASSWORD: "not-a-real-password",
  EVAL_RUNS_TABLE: "t1",
  SMOKE_GOVERNANCE_TRANSCRIPTS_BUCKET_NAME: "b1",
  ENVIRONMENT_RELEASE_POINTERS_TABLE: "t2",
};

describe("release-path smoke preflight: the token's roles must cover every step (CIT-749)", () => {
  beforeEach(() => {
    mockSend.mockReset();
    Object.assign(process.env, SET_ENV);
  });

  describe("the requirement table matches the backend's real permission map", () => {
    const KNOWN_ROLES = [
      "admin",
      "org-admin",
      "project_manager",
      "architect",
      "developer",
    ];

    it.each(FIXTURE_ROLE_REQUIREMENTS.map((r) => [r.permission, r] as const))(
      "%s: exactly the listed roles hold it",
      (_permission, req) => {
        for (const role of KNOWN_ROLES) {
          const holds = hasPermission(
            { userId: "u", groups: [role], roles: [role] } as never,
            req.permission,
          );
          expect([role, holds]).toEqual([role, req.roles.includes(role)]);
        }
      },
    );

    it("lists every permission the harness's operations are gated on", () => {
      expect(FIXTURE_ROLE_REQUIREMENTS.map((r) => r.permission).sort()).toEqual(
        [
          "eval:approve",
          "eval:author",
          "project:create",
          "release:cut",
          "release:promote",
          "spec:approve",
        ],
      );
    });
  });

  describe("assertTokenRolesCoverFixture", () => {
    it.each([
      ["admin alone", ["admin"]],
      ["architect and project_manager", ["architect", "project_manager"]],
      [
        "project_manager, architect and an unrelated group",
        ["project_manager", "architect", "other"],
      ],
    ])("accepts a token in %s", (_n, groups) => {
      expect(() =>
        assertTokenRolesCoverFixture(
          fakeJwt({ ...ORG, "cognito:groups": groups }),
        ),
      ).not.toThrow();
    });

    it("accepts the comma-separated shape of the groups claim", () => {
      expect(() =>
        assertTokenRolesCoverFixture(
          fakeJwt({ ...ORG, "cognito:groups": "architect, project_manager" }),
        ),
      ).not.toThrow();
    });

    it("refuses architect alone, names project_manager and project:create, and points at RUNBOOK.md", () => {
      let message = "";
      try {
        assertTokenRolesCoverFixture(
          fakeJwt({ ...ORG, "cognito:groups": ["architect"] }),
        );
      } catch (e) {
        message = String(e);
      }
      expect(message).toMatch(/missing role: project_manager/i);
      expect(message).toContain("project:create");
      expect(message).toContain("createProject");
      expect(message).toMatch(/RUNBOOK\.md/);
      expect(message).not.toMatch(/missing role:[^.]*architect/i);
    });

    it("refuses project_manager alone and names architect with the permissions it grants", () => {
      let message = "";
      try {
        assertTokenRolesCoverFixture(
          fakeJwt({ ...ORG, "cognito:groups": ["project_manager"] }),
        );
      } catch (e) {
        message = String(e);
      }
      expect(message).toMatch(/missing role: architect/i);
      expect(message).toContain("release:cut");
      expect(message).toContain("release:promote");
      expect(message).toContain("spec:approve");
      expect(message).not.toMatch(/missing role:[^.]*project_manager/i);
    });

    it.each([
      ["no groups claim", {}],
      ["an empty groups array", { "cognito:groups": [] }],
      ["developer only", { "cognito:groups": ["developer"] }],
      ["org-admin only", { "cognito:groups": ["org-admin"] }],
    ])("refuses a token with %s and names both missing roles", (_n, extra) => {
      let message = "";
      try {
        assertTokenRolesCoverFixture(fakeJwt({ ...ORG, ...extra }));
      } catch (e) {
        message = String(e);
      }
      expect(message).toMatch(/missing role: project_manager, architect/i);
    });

    it("ignores the custom:role claim: it is not read for authorisation", () => {
      expect(() =>
        assertTokenRolesCoverFixture(
          fakeJwt({
            ...ORG,
            "custom:role": "admin",
            "cognito:groups": ["architect"],
          }),
        ),
      ).toThrow(/missing role: project_manager/i);
    });

    it("refuses a value that is not a JWT, without echoing it", () => {
      let message = "";
      try {
        assertTokenRolesCoverFixture("secret-looking-value");
      } catch (e) {
        message = String(e);
      }
      expect(message).toMatch(/not a decodable ID token/);
      expect(message).not.toContain("secret-looking-value");
    });
  });

  describe("cognitoAuth", () => {
    // cognitoAuth caches a good token at module level; load a fresh copy per
    // test so no test depends on the order of the others.
    let cognitoAuth: () => Promise<string>;
    beforeEach(() => {
      jest.isolateModules(() => {
        const env: typeof import("../../scripts/smoke/release-path/env") =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require("../../scripts/smoke/release-path/env");
        cognitoAuth = env.cognitoAuth;
      });
    });

    it("fails before returning a token whose groups do not cover the steps", async () => {
      mockSend.mockResolvedValue({
        AuthenticationResult: {
          IdToken: fakeJwt({ ...ORG, "cognito:groups": ["architect"] }),
          ExpiresIn: 3600,
        },
      });
      await expect(cognitoAuth()).rejects.toThrow(
        /missing role: project_manager/i,
      );
    });

    it("does not cache the refused token: the next sign-in is tried again", async () => {
      mockSend
        .mockResolvedValueOnce({
          AuthenticationResult: {
            IdToken: fakeJwt({ ...ORG, "cognito:groups": ["architect"] }),
            ExpiresIn: 3600,
          },
        })
        .mockResolvedValueOnce({
          AuthenticationResult: {
            IdToken: fakeJwt({
              ...ORG,
              "cognito:groups": ["architect", "project_manager"],
            }),
            ExpiresIn: 3600,
          },
        });
      await expect(cognitoAuth()).rejects.toThrow(/missing role/i);
      await expect(cognitoAuth()).resolves.toEqual(expect.any(String));
    });

    it("checks the organisation claim before the roles", async () => {
      mockSend.mockResolvedValue({
        AuthenticationResult: {
          IdToken: fakeJwt({ "cognito:groups": ["architect"] }),
          ExpiresIn: 3600,
        },
      });
      await expect(cognitoAuth()).rejects.toThrow(/no organisation claim/);
    });
  });
});
