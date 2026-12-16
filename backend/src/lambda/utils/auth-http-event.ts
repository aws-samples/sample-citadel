/**
 * Auth HTTP Event — HTTP API (payload format 2.0) JWT-claims org/admin
 * extraction for the cost query surface.
 *
 * Mirrors backend/src/utils/auth-event.ts's claim-reading discipline
 * (`custom:organization` for tenancy; `cognito:groups` — tolerant of both
 * JS-array and comma-separated-string shapes — as the SOLE role signal;
 * `custom:role` never read) but targets the claims shape the API Gateway
 * HttpUserPoolAuthorizer injects for HTTP APIs:
 * `event.requestContext.authorizer.jwt.claims`.
 *
 * Deliberately has NO Cognito AdminGetUser fallback (unlike
 * extractOrgFromEvent's AppSync counterpart): the HttpUserPoolAuthorizer
 * validates iss/aud/signature before the Lambda ever runs, so a request
 * reaching this handler always carries a fully-formed token — the
 * fallback exists there only for the AppSync token-refresh transition
 * window, which cannot occur on this path.
 *
 * A validated token is not a current one (CIT-841). The organisation and
 * group claims live as long as the ID token (1 h), and a membership change
 * revokes sessions only through the `revokedBefore` watermark on the user's
 * membership row. Every handler that reads these claims therefore calls
 * {@link assertLiveHttpAuthority} first, before any data read.
 */

import type { APIGatewayProxyEventV2WithJWTAuthorizer } from "aws-lambda";
import type { Viewer } from "../../utils/record-visibility-policy";
import { assertLiveAuthority } from "../../utils/live-authz";

export { LiveAuthorityError } from "../../utils/live-authz";

type JwtClaims = Record<string, unknown>;

function readClaims(
  event: APIGatewayProxyEventV2WithJWTAuthorizer | null | undefined,
): JwtClaims {
  return event?.requestContext?.authorizer?.jwt?.claims ?? {};
}

/**
 * Checks the caller's token against the live membership row (CIT-841), with
 * the staged mode of the `/citadel/authz/live-membership/<env>` parameter,
 * exactly as the AppSync resolvers do (utils/live-authz.ts): `permissive`
 * reads nothing, `shadow` logs `live_authz_denied` and counts `LiveAuthzDenied`
 * and lets the request proceed, `strict` throws `LiveAuthorityError`, which the
 * handler answers with 403. A denial is an organisation claim that is no
 * longer the row's `orgName`, a missing row, a token issued before
 * `revokedBefore`, a failed read and a missing `sub` or `iat`.
 *
 * `checkLiveAuthority` reads the AppSync identity shape, so the HTTP API's
 * verified claims (`sub`, `iat`, `custom:organization`; `iat` is a numeric
 * string there) are handed over as `identity.claims`, and the route key
 * stands in for the field name in the log and metric.
 *
 * Call it before any data read. One strongly consistent GetItem by `sub`.
 */
export async function assertLiveHttpAuthority(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Promise<void> {
  await assertLiveAuthority({
    identity: { claims: readClaims(event) },
    info: { fieldName: event?.routeKey },
  });
}

/**
 * Extracts the caller's organization from the verified JWT claim
 * `custom:organization`. Returns null when absent or empty — callers treat
 * null as "deny" (403), never as "fall through to admin-all-orgs".
 */
export function extractOrgFromHttpEvent(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): string | null {
  const claims = readClaims(event);
  const org = claims["custom:organization"];
  return typeof org === "string" && org.length > 0 ? org : null;
}

/**
 * True when the caller is an admin, determined SOLELY by
 * `cognito:groups` membership — tolerant of both the JS-array shape
 * (standard JWT decoding) and a comma-separated-string shape (some
 * proxy/authorizer configurations flatten it).
 *
 * `custom:role === 'admin'` is deliberately NOT honoured here (finding
 * 7aa877f8): absent an explicit Cognito client WriteAttributes allow-list,
 * custom:role is a client-writable attribute that any authenticated user
 * can set via UpdateUserAttributes, so it cannot be trusted as an
 * authorization signal. Group membership can only be changed via the
 * Admin* Cognito API. Mirrors backend/src/utils/auth-event.ts's
 * isAdminFromEvent, which received the same fix.
 *
 * CIT-213 (escalation 2026-09-30): the same rule applies to EVERY role on
 * this surface. This module exposes no role check other than admin; if one
 * is ever added it must read `cognito:groups` only, never `custom:role`
 * (pinned by backend/test/cognito-claim-trust-tripwire.test.ts).
 */
export function isAdminFromHttpEvent(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): boolean {
  return readGroupsFromHttpEvent(event).includes("admin");
}

/** The caller's `cognito:groups`, in either claim shape (see above). */
function readGroupsFromHttpEvent(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): string[] {
  const groups = readClaims(event)["cognito:groups"];
  if (Array.isArray(groups)) {
    return groups.filter((g): g is string => typeof g === "string");
  }
  if (typeof groups === "string") {
    return groups.split(",").map((s) => s.trim());
  }
  return [];
}

/**
 * The caller as a record-visibility {@link Viewer} (CIT-819): admin and roles
 * from `cognito:groups` only (never `custom:role`), the user id from `sub`
 * (else `username`), the organisation from `custom:organization`. A missing
 * identity is `null`, which never matches a record's creator.
 */
export function viewerFromHttpEvent(
  event: APIGatewayProxyEventV2WithJWTAuthorizer,
): Viewer {
  const claims = readClaims(event);
  const roles = Array.from(new Set(readGroupsFromHttpEvent(event)));
  const id = [claims["sub"], claims["username"]].find(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
  return {
    isAdmin: roles.includes("admin"),
    roles,
    orgId: extractOrgFromHttpEvent(event),
    userId: id ?? null,
  };
}
