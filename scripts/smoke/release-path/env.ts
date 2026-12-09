/**
 * env.ts — operator-identity + configuration surface for the release-path
 * smoke fixture harness.
 *
 * NON-NEGOTIABLE constraint: this harness must NEVER create Cognito
 * users, IAM roles, or other principals. The one-time operator step
 * (provisioning the dedicated dev fixture Cognito user described in the
 * approved design) is documented in RUNBOOK.md; this module's job is
 * ONLY to read the already-provisioned identity/credentials from the
 * environment and fail with a clear, actionable message when they are
 * absent — never to provision them itself.
 */

export const REQUIRED_ENV = [
  "AWS_REGION",
  "GRAPHQL_API_URL",
  "USER_POOL_ID",
  "USER_POOL_CLIENT_ID",
  "SMOKE_FIXTURE_USERNAME",
  "SMOKE_FIXTURE_PASSWORD",
  "EVAL_RUNS_TABLE",
  "SMOKE_GOVERNANCE_TRANSCRIPTS_BUCKET_NAME",
  "ENVIRONMENT_RELEASE_POINTERS_TABLE",
] as const;

export type RequiredEnvVar = (typeof REQUIRED_ENV)[number];

/**
 * Reads a required env var or throws a clear, actionable error naming
 * BOTH the missing variable and the RUNBOOK section that explains how to
 * provision it — never falls back to a guessed default for anything
 * identity- or infra-shaped.
 */
export function readRequiredEnv(name: RequiredEnvVar | string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Missing required environment variable: ${name}. This harness never ` +
        `provisions identities or infrastructure itself — see ` +
        `scripts/smoke/release-path/RUNBOOK.md ("One-time operator setup") ` +
        `for how to create the dedicated fixture Cognito user and how to ` +
        `discover the remaining values (GraphQL endpoint, table names, ` +
        `user pool ids) from your dev deployment's CloudFormation outputs.`,
    );
  }
  return value;
}

/** Fails fast (before any network call) if ANY required env var is
 * absent, listing every missing one in a single actionable error rather
 * than failing piecemeal one variable at a time. */
export function assertEnvComplete(): void {
  const missing = REQUIRED_ENV.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(", ")}. ` +
        `This harness never provisions identities or infrastructure itself ` +
        `— see scripts/smoke/release-path/RUNBOOK.md ("One-time operator ` +
        `setup") before running against a dev deployment.`,
    );
  }
}

function decodeIdTokenClaims(idToken: string): Record<string, unknown> {
  try {
    return JSON.parse(
      Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8"),
    );
  } catch {
    throw new Error(
      "Cognito returned a value that is not a decodable ID token; cannot check its claims.",
    );
  }
}

/**
 * Preflight: fails before any AppSync call when the ID token has no
 * `custom:organization` claim. The pre-token-generation trigger mints that
 * claim only from a UserOrgMembership row (the Cognito attribute of the same
 * name is never read), so a fixture user without a row signs in fine and then
 * fails at its first resolver with "Organisation could not be determined".
 * Reads the payload without verifying the signature: Cognito just issued it,
 * and the backend verifies it again. The message never echoes the token.
 */
export function assertTokenHasOrganisation(idToken: string): void {
  const claims = decodeIdTokenClaims(idToken);
  const org = claims?.["custom:organization"];
  if (typeof org !== "string" || org.length === 0) {
    throw new Error(
      "The fixture user's ID token has no organisation claim, so every AppSync " +
        'call would fail with "Organisation could not be determined". The claim ' +
        "comes from a membership row (UserOrgMembership), not from the custom:organization " +
        "attribute: have an admin run assignUserRole for the fixture user (this " +
        "also adds the architect group; step 1b also adds project_manager), then " +
        "run again. See RUNBOOK.md " +
        '("One-time operator setup", step 1).',
    );
  }
}

/**
 * What the harness's AppSync calls demand of the token's groups. The backend
 * checks `hasPermission` against `cognito:groups` only, and the admin group
 * holds every permission. `roles` lists the groups that hold `permission`, the
 * first non-admin one being the one to name when it is missing. The test in
 * backend/test/release-smoke-preflight-roles.test.ts compares this table with
 * the real `hasPermission`, so it cannot drift from backend/src/utils/auth.ts.
 */
export const FIXTURE_ROLE_REQUIREMENTS: ReadonlyArray<{
  readonly permission: string;
  readonly roles: readonly string[];
  readonly operations: readonly string[];
}> = [
  {
    permission: "project:create",
    roles: ["project_manager", "admin"],
    operations: ["createProject"],
  },
  {
    permission: "spec:approve",
    roles: ["architect", "admin"],
    operations: [
      "createExecutionSpecification",
      "approveExecutionSpecification",
    ],
  },
  {
    permission: "eval:author",
    roles: ["architect", "admin"],
    operations: ["createEvalSuite", "addEvalCase"],
  },
  {
    permission: "eval:approve",
    roles: ["architect", "admin"],
    operations: ["freezeEvalSuite"],
  },
  {
    permission: "release:cut",
    roles: ["architect", "admin"],
    operations: ["cutAgentRelease"],
  },
  {
    permission: "release:promote",
    roles: ["architect", "admin"],
    operations: ["promoteEnvironmentReleasePointer"],
  },
];

/** Reads `cognito:groups` the way backend/src/utils/auth-event.ts readGroups
 * does: a JS array, or a comma-separated string; anything else is no groups.
 * `custom:role` is not read, because the backend does not read it either. */
function readGroupsClaim(claims: Record<string, unknown>): string[] {
  const groups = claims?.["cognito:groups"];
  if (Array.isArray(groups)) {
    return groups.filter((g): g is string => typeof g === "string");
  }
  if (typeof groups === "string") {
    return groups
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return [];
}

/**
 * Preflight: fails before any AppSync call when the token's groups do not
 * cover every permission the harness needs (FIXTURE_ROLE_REQUIREMENTS). No
 * single non-admin group does: project:create is held by project_manager, the
 * rest by architect. A user in architect alone signed in, passed the
 * organisation check, and then failed at createProject (2026-12-09 dev run).
 * The message names each missing role and what needs it, and never echoes the
 * token.
 */
export function assertTokenRolesCoverFixture(idToken: string): void {
  const groups = readGroupsClaim(decodeIdTokenClaims(idToken));
  if (groups.includes("admin")) return;

  const uncovered = FIXTURE_ROLE_REQUIREMENTS.filter(
    (req) => !req.roles.some((role) => groups.includes(role)),
  );
  if (uncovered.length === 0) return;

  const missingRoles = Array.from(
    new Set(uncovered.map((req) => req.roles[0])),
  );
  const needs = uncovered
    .map(
      (req) =>
        `${req.permission} (${req.operations.join(", ")}; held by ` +
        `${req.roles.join(" or ")})`,
    )
    .join("; ");
  throw new Error(
    `The fixture user's ID token is in group(s) [${groups.join(", ") || "none"}], ` +
      `which do not cover what the harness calls. Missing role: ` +
      `${missingRoles.join(", ")}. Not covered: ${needs}. No single group covers ` +
      `every step, so the user needs architect and project_manager together ` +
      `(the admin group alone also covers all of them). assignUserRole keeps ` +
      `one group per user, so an admin adds the second group by hand after ` +
      `it, with admin-add-user-to-group. See RUNBOOK.md ("One-time operator ` +
      `setup", step 1b) for the permission table and the commands.`,
  );
}

let cachedToken: { token: string; expiresAt: number } | null = null;

/**
 * Authenticates as the pre-provisioned dedicated fixture Cognito user via
 * USER_PASSWORD_AUTH and returns a fresh (or cached-if-still-valid) ID
 * token. NEVER creates the user, a client, or any IAM principal — if
 * InitiateAuth fails because the user/credentials/pool don't exist, the
 * underlying Cognito error is rethrown with a pointer to RUNBOOK.md
 * rather than this script attempting to self-heal by creating one.
 */
export async function cognitoAuth(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) {
    return cachedToken.token;
  }

  assertEnvComplete();

  const { CognitoIdentityProviderClient, InitiateAuthCommand } =
    require("@aws-sdk/client-cognito-identity-provider") as typeof import("@aws-sdk/client-cognito-identity-provider");

  const client = new CognitoIdentityProviderClient({
    region: readRequiredEnv("AWS_REGION"),
  });

  let response;
  try {
    response = await client.send(
      new InitiateAuthCommand({
        AuthFlow: "USER_PASSWORD_AUTH",
        ClientId: readRequiredEnv("USER_POOL_CLIENT_ID"),
        AuthParameters: {
          USERNAME: readRequiredEnv("SMOKE_FIXTURE_USERNAME"),
          PASSWORD: readRequiredEnv("SMOKE_FIXTURE_PASSWORD"),
        },
      }),
    );
  } catch (err) {
    throw new Error(
      `Cognito authentication failed for the dedicated fixture user ` +
        `(SMOKE_FIXTURE_USERNAME). This harness never creates that user — ` +
        `see RUNBOOK.md ("One-time operator setup") to create ` +
        `the user, then have an admin give it a membership row in ` +
        `SMOKE-RELEASE-FIXTURE-ORG and the architect and project_manager ` +
        `groups (RUNBOOK.md step 1b). ` +
        `Underlying error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const idToken = response.AuthenticationResult?.IdToken;
  if (!idToken) {
    throw new Error(
      "Cognito USER_PASSWORD_AUTH did not return an IdToken (possibly an " +
        "MFA or NEW_PASSWORD_REQUIRED challenge). See RUNBOOK.md — the " +
        "fixture user must be created with a permanent password and no MFA.",
    );
  }

  assertTokenHasOrganisation(idToken);
  assertTokenRolesCoverFixture(idToken);

  const expiresInSec = response.AuthenticationResult?.ExpiresIn ?? 3600;
  cachedToken = {
    token: idToken,
    // Refresh a little early rather than racing the exact expiry.
    expiresAt: Date.now() + (expiresInSec - 60) * 1000,
  };
  return idToken;
}
