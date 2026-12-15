/**
 * release-smoke-preflight-org-claim.test.ts (CIT-743)
 *
 * The pre-token-generation trigger mints `custom:organization` only from a
 * UserOrgMembership row, so a fixture user that has the Cognito attribute and
 * no membership row signs in with a token that has no organisation claim. The
 * harness used to find that out at its first AppSync call ("Organisation could
 * not be determined for this account"). cognitoAuth must now refuse such a
 * token before any AppSync call, with a message that points at RUNBOOK.md.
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
  assertTokenHasOrganisation,
  cognitoAuth,
} from "../../scripts/smoke/release-path/env";

function fakeJwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) =>
    Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64(claims)}.sig`;
}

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
  PROMOTION_POLICY_CONFIG_TABLE: "t3",
  ORGANIZATIONS_TABLE: "t4",
};

describe("release-path smoke preflight: the token must carry an organisation (CIT-743)", () => {
  beforeEach(() => {
    mockSend.mockReset();
    Object.assign(process.env, SET_ENV);
  });

  it("accepts a token whose custom:organization claim is set", () => {
    const token = fakeJwt({
      "custom:organization": "SMOKE-RELEASE-FIXTURE-ORG",
    });
    expect(() => assertTokenHasOrganisation(token)).not.toThrow();
  });

  it.each([
    ["is absent", { sub: "abc", "custom:role": "architect" }],
    ["is an empty string", { "custom:organization": "" }],
  ])(
    "refuses a token whose organisation claim %s, and points at RUNBOOK.md",
    (_n, claims) => {
      expect(() => assertTokenHasOrganisation(fakeJwt(claims))).toThrow(
        /no organisation claim.*membership.*RUNBOOK\.md/s,
      );
    },
  );

  it("refuses a value that is not a JWT, without echoing it", () => {
    expect(() => assertTokenHasOrganisation("secret-looking-value")).toThrow(
      /not a decodable ID token/,
    );
    try {
      assertTokenHasOrganisation("secret-looking-value");
    } catch (e) {
      expect(String(e)).not.toContain("secret-looking-value");
    }
  });

  it("makes cognitoAuth fail before returning a token that has no organisation claim", async () => {
    mockSend.mockResolvedValue({
      AuthenticationResult: {
        IdToken: fakeJwt({ "custom:role": "architect" }),
        ExpiresIn: 3600,
      },
    });
    await expect(cognitoAuth()).rejects.toThrow(/no organisation claim/);
  });

  it("does not cache the refused token: the next sign-in is tried again", async () => {
    mockSend
      .mockResolvedValueOnce({
        AuthenticationResult: { IdToken: fakeJwt({}), ExpiresIn: 3600 },
      })
      .mockResolvedValueOnce({
        AuthenticationResult: {
          IdToken: fakeJwt({
            "custom:organization": "SMOKE-RELEASE-FIXTURE-ORG",
            "cognito:groups": ["architect", "project_manager"],
          }),
          ExpiresIn: 3600,
        },
      });
    await expect(cognitoAuth()).rejects.toThrow(/no organisation claim/);
    await expect(cognitoAuth()).resolves.toEqual(expect.any(String));
  });
});
