import { summarizeAppSyncEvent } from "../utils/redact-auth";
import { invalidateUserSubscriptions } from "../utils/appsync-publish";
import {
  deriveRoles,
  isAdminFromEvent,
  extractOrgFromEvent,
} from "../utils/auth-event";
import { auditCrossOrg } from "../utils/platform-admin-audit";
import {
  orgNameReservationKey as nameReservationKey,
  assertOrgNameNotReserved,
  type NameReservationItem,
} from "../utils/org-name";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  GetCommand,
  ScanCommand,
  QueryCommand,
  BatchWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { GetParametersByPathCommand, SSMClient } from "@aws-sdk/client-ssm";
import { v4 as uuidv4 } from "uuid";
import type { AuthContext } from "../types";
import {
  normaliseTagPolicy,
  validateTagPolicyShape,
  type TagPolicy,
  type TagPolicyRule,
} from "../utils/tag-policy";
import {
  assertCallerMayAdministerOrg,
  extractUserIdFromEvent,
} from "../utils/auth";
import {
  commitWithAuditRow,
  type AuditRowInput,
  type MutationItem,
} from "../utils/governance-ledger-writer";
import { assertLiveAuthority } from "../utils/live-authz";
import {
  issueOrgExternalId,
  resolveOrgExternalId,
  revokeOrgExternalId,
} from "../utils/external-id";
import { isCrossAccountHop } from "../utils/cross-account-hops";
import {
  MAX_TRUSTED_ROLE_ARNS,
  TRUSTED_ACCOUNTS_ATTRIBUTE,
  TRUSTED_ROLE_ARNS_ATTRIBUTE,
  isRegistrableRoleArn,
  normalizeAccountIds,
  normalizeRoleArns,
} from "../utils/trusted-accounts";
import {
  buildOrganizationTrustPolicy,
  TrustPolicyError,
  type OrganizationTrustPolicy,
} from "../utils/trust-policy";

const client = new DynamoDBClient({});
// removeUndefinedValues: defensive guard so no undefined attribute can break
// PutCommand marshalling (Issue #14). The `input.description || ''` default in
// createOrganization handles the known case; this covers any future field.
const docClient = DynamoDBDocumentClient.from(client, {
  marshallOptions: { removeUndefinedValues: true },
});
const cognitoClient = new CognitoIdentityProviderClient({});
const ssmClient = new SSMClient({});

const ORGANIZATIONS_TABLE = process.env.ORGANIZATIONS_TABLE || "";
const USER_POOL_ID = process.env.USER_POOL_ID || "";
// Authoritative user↔org store (decision 00d40a31). deleteOrganization
// sweeps its rows for the deleted org NAME via the `orgName-index` GSI.
const USER_ORG_MEMBERSHIP_TABLE = process.env.USER_ORG_MEMBERSHIP_TABLE || "";
/** DynamoDB BatchWriteItem hard limit on request items per call. */
const BATCH_WRITE_MAX = 25;

interface CreateOrganizationInput {
  name: string;
  description?: string;
}

interface Organization {
  orgId: string;
  name: string;
  description?: string;
  createdAt: string;
  /** Per-organisation enforcement override (can only tighten). */
  enforcementMode?: string | null;
  /** Set once, the first time the mode becomes shadow or strict. */
  enforcementEffectiveAt?: string | null;
  /**
   * Account ids stored by the earlier account-level allowlist (CIT-573).
   * They exempt nothing (CIT-651); kept readable so an administrator can
   * re-enter the roles.
   */
  trustedCrossAccountIds?: string[] | null;
  /** Exact role ARNs exempt from the cross-account trust inspection. */
  trustedCrossAccountRoleArns?: string[] | null;
}

interface UserManagementResponse {
  success: boolean;
  message?: string;
}

/**
 * The key of the name-reservation/tombstone row for a given organisation
 * NAME, stored in the SAME `OrganisationTable` (partition key `orgId` only
 * — no separate table or GSI needed). This is the atomic uniqueness +
 * anti-reuse mechanism for decision 228b3cc8 (pieces 2 and 3):
 *
 *  - `itemType: "name_reservation"` — written by `createOrganization` with
 *    `ConditionExpression: attribute_not_exists(orgId)`, the SAME
 *    write-once idiom used throughout this codebase (eval-comparison-
 *    resolver.ts, eval-run-resolver.ts, execspec-resolver.ts, etc.) for
 *    atomic create-if-absent. Because DynamoDB conditional puts are
 *    evaluated atomically server-side, two concurrent `createOrganization`
 *    calls for the same name can no longer both succeed — the loser gets a
 *    `ConditionalCheckFailedException`, translated below into the existing
 *    "already exists" error. This replaces the prior Scan-then-Put race.
 *  - `itemType: "name_tombstone"` — the SAME row, flipped by
 *    `deleteOrganization` instead of being deleted. A tombstoned name can
 *    never be reserved again, closing the reuse gap the prior code's own
 *    comment warned about (a zero-user deleted name could be recreated and
 *    would inherit any surviving name-stamped rows in Projects/Workflows/
 *    RegistryAgentRecord/etc. — those dependents are still a known,
 *    separately-tracked gap; see the NOTE in deleteOrganization). Retaining
 *    a tombstone (rather than refusing deletion while ANY name-stamped ROW
 *    survives across every dependent table) is the safer AND simpler
 *    choice here: enumerating "any row anywhere stamped with this name" would
 *    require scanning tables this resolver has no handle on and no
 *    consistency guarantee over, whereas the reservation row this resolver
 *    already owns gives a single, race-free source of truth for whether a
 *    name may be issued again — at the cost of names never becoming
 *    available again once used, which matches the ratified "names are
 *    immutable and canonical" model.
 *
 * `nameReservationKey` and `NameReservationItem` now live in
 * `../utils/org-name.ts` (moved for Wave-3B design item 1) so
 * user-management-resolver.ts can share the same `NAME#` key/shape for its
 * write-boundary validation without duplicating the prefix.
 */

/** AppSync event slice this resolver reads. */
interface OrganizationResolverEvent {
  info: { fieldName: string };
  /** Parent object for a field resolver (`Organization.externalId`). */
  source?: { orgId?: string; name?: string };
  arguments: {
    input: CreateOrganizationInput;
    orgId: string;
    [key: string]: unknown;
  };
  identity?: {
    sub?: string;
    username?: string;
    ["cognito:groups"]?: string[];
    claims?: Record<string, string>;
    ["custom:role"]?: string;
  };
}

// Admin gate — mirrors eval-sampling-config-resolver.ts / promotion-policy-resolver.ts
// exactly: same shape, same error string, same fail-closed doctrine. Any
// failure to resolve a role (missing identity, missing claim, resolver
// exception) results in `roles` being empty, so requireAdmin always refuses
// rather than defaulting open.
function requireAdmin(authContext: AuthContext, action: string): void {
  if (!authContext.roles?.includes("admin")) {
    throw new Error(`UnauthorizedError: admin role required to ${action}`);
  }
}

// Platform admin OR organisation administrator (CIT-567 slice 2), for the
// own-organisation settings an org-admin may change (today: updateTagPolicy).
// This is only the role gate. The organisation confinement is
// `assertCallerMayAdministerOrg(event, <the target org's NAME>)`, which the
// delegate runs BEFORE its first write; a platform admin passes it, an
// org-admin passes only for the organisation named by their own claim.
function requireAdminOrOrgAdmin(
  authContext: AuthContext,
  action: string,
): void {
  if (
    !authContext.roles?.includes("admin") &&
    !authContext.roles?.includes("org-admin")
  ) {
    throw new Error(`UnauthorizedError: admin role required to ${action}`);
  }
}

// Every admin-gated case in the dispatch switch below runs
// `await assertLiveAuthority(event)` straight after requireAdmin (CIT-463).
// requireAdmin reads the role from the token's claims, which outlive a
// demotion or a sign-out by up to an hour; assertLiveAuthority compares them
// with the caller's UserOrgMembership row. The mode comes from the
// LIVE_MEMBERSHIP_PARAMETER SSM parameter: shadow logs a stale caller, strict
// refuses it. It runs after requireAdmin so a non-admin is refused without a
// DynamoDB read, and before the delegate so a refused call changes nothing.
// getTagPolicy is a member-gated read and stays claim-based.
function authContextFromEvent(event: OrganizationResolverEvent): AuthContext {
  const identity = event?.identity || {};
  return {
    userId: identity.sub || identity.username || "anonymous",
    username: identity.username,
    groups: identity["cognito:groups"] || [],
    roles: deriveRoles(event),
  };
}

export const handler = async (
  event: OrganizationResolverEvent,
): Promise<unknown> => {
  console.log(
    "Organization resolver event:",
    JSON.stringify(summarizeAppSyncEvent(event)),
  );

  // AppSync delivers the operation name under event.info.fieldName (not
  // event.fieldName). Reading the wrong path left fieldName undefined, so every
  // dispatch fell through to the default case → 'Unknown field: undefined'
  // (Issue #14). Match project-resolver.ts + docs/RESOLVER_GUIDE.md.
  const { info, arguments: args } = event;
  const fieldName = info.fieldName;

  try {
    switch (fieldName) {
      case "createOrganization": {
        // Resolve authContext INSIDE the try/case so that any exception
        // thrown while deriving it (malformed identity, etc.) is caught by
        // the existing catch-and-rethrow below and surfaces as a refusal —
        // never as an unhandled crash that could be mistaken for "allow".
        // Placed BEFORE any Cognito or DynamoDB call, mirroring
        // deleteOrganization's gate (finding c79cd4f6).
        const authContext = authContextFromEvent(event);
        requireAdmin(authContext, "create an organization");
        await assertLiveAuthority(event);
        return await createOrganization(args.input);
      }
      case "deleteOrganization": {
        // Resolve authContext INSIDE the try/case so that any exception thrown
        // while deriving it (malformed identity, etc.) is caught by the
        // existing catch-and-rethrow below and surfaces as a refusal — never
        // as an unhandled crash that could be mistaken for "allow".
        const authContext = authContextFromEvent(event);
        requireAdmin(authContext, "delete an organization");
        await assertLiveAuthority(event);
        return await deleteOrganization(args.orgId);
      }
      case "organizationExternalId": {
        // Admin-only: tenants must not read each other's id, and the id is
        // shown to admins so they can write it into the customer's trust
        // policy. Gate BEFORE any DynamoDB call.
        const authContext = authContextFromEvent(event);
        requireAdmin(authContext, "read the organization external id");
        await assertLiveAuthority(event);
        return await organizationExternalId(args.orgId);
      }
      case "organizationTrustPolicy": {
        // Admin-only, same gate as organizationExternalId (it returns the
        // id). Gate BEFORE any SSM or DynamoDB call.
        const authContext = authContextFromEvent(event);
        requireAdmin(authContext, "read the organization trust policy");
        await assertLiveAuthority(event);
        return await organizationTrustPolicy(args.orgId);
      }
      case "externalId": {
        // `Organization.externalId` field resolver: same gate, parent org
        // taken from the AppSync source object.
        const authContext = authContextFromEvent(event);
        requireAdmin(authContext, "read the organization external id");
        await assertLiveAuthority(event);
        return await organizationExternalId(event.source?.orgId);
      }
      case "getTagPolicy": {
        return await getTagPolicy(args.orgId, event);
      }
      case "updateTagPolicy": {
        const authContext = authContextFromEvent(event);
        requireAdminOrOrgAdmin(authContext, "update tag policy");
        await assertLiveAuthority(event);
        return await updateTagPolicy(
          args.input as unknown as UpdateTagPolicyInput,
          event,
        );
      }
      case "setOrganizationEnforcementMode": {
        // Same admin-only gate as updateTagPolicy; resolved inside the case
        // so a derivation failure surfaces as a refusal, never as "allow".
        const authContext = authContextFromEvent(event);
        requireAdmin(authContext, "set the organization enforcement mode");
        await assertLiveAuthority(event);
        return await setOrganizationEnforcementMode(
          args.orgId,
          args.mode,
          authContext.userId,
        );
      }
      case "setOrganizationTrustedAccounts": {
        // Retired by CIT-651: same admin-only gate, then a refusal that names
        // the replacement. It creates no exemption and writes nothing.
        const authContext = authContextFromEvent(event);
        requireAdmin(authContext, "set the organization trusted accounts");
        await assertLiveAuthority(event);
        return await setOrganizationTrustedAccounts();
      }
      case "setOrganizationTrustedRoleArns": {
        // Same admin-only gate as setOrganizationEnforcementMode.
        const authContext = authContextFromEvent(event);
        requireAdmin(authContext, "set the organization trusted role ARNs");
        await assertLiveAuthority(event);
        return await setOrganizationTrustedRoleArns(
          args.orgId,
          args.roleArns,
          authContext.userId,
        );
      }
      default:
        throw new Error(`Unknown field: ${fieldName}`);
    }
  } catch (error: unknown) {
    console.error(`Error in ${fieldName}:`, error);
    throw error;
  }
};

/**
 * The organisation's STS external id, minted on first read (write-once, so
 * concurrent first reads converge). Fails closed for an unknown organisation.
 * The value is never logged.
 */
async function organizationExternalId(org: unknown): Promise<string> {
  return resolveOrgExternalId(typeof org === "string" ? org : "", {
    mint: true,
  });
}

/**
 * Execution role ARN of every cross-account hop, read from the SSM parameters
 * the stacks publish under CROSS_ACCOUNT_HOPS_PARAMETER_PATH (one child per
 * hop, named by the hop). Names that are not a known hop are ignored. Whether
 * every hop is present is decided by the trust policy builder.
 */
async function readHopRoleArns(): Promise<Record<string, string>> {
  const path = (process.env.CROSS_ACCOUNT_HOPS_PARAMETER_PATH ?? "").replace(
    /\/+$/,
    "",
  );
  if (path === "") {
    throw new TrustPolicyError(
      "organization trust policy unavailable: CROSS_ACCOUNT_HOPS_PARAMETER_PATH is not configured",
    );
  }
  const roleArns: Record<string, string> = {};
  let nextToken: string | undefined;
  do {
    const page = await ssmClient.send(
      new GetParametersByPathCommand({ Path: path, NextToken: nextToken }),
    );
    for (const parameter of page.Parameters ?? []) {
      const name = parameter.Name ?? "";
      if (!name.startsWith(`${path}/`)) continue;
      const hop = name.slice(path.length + 1);
      if (isCrossAccountHop(hop) && parameter.Value) {
        roleArns[hop] = parameter.Value;
      }
    }
    nextToken = page.NextToken;
  } while (nextToken);
  return roleArns;
}

/**
 * The trust policy a customer attaches to a role Citadel assumes: the hop
 * execution roles as principals and the organisation's external id as the
 * `sts:ExternalId` condition. The id is minted lazily by the same write-once
 * path as `organizationExternalId`. A hop whose role ARN is not published is
 * an error, never a shorter principal list. The id is never logged.
 */
async function organizationTrustPolicy(
  org: unknown,
): Promise<OrganizationTrustPolicy> {
  // Hop roles first: a deployment problem must not cost a mint, and it needs
  // no organisation.
  const hopRoleArns = await readHopRoleArns();
  const externalId = await organizationExternalId(org);
  return buildOrganizationTrustPolicy({
    orgId: typeof org === "string" ? org : "",
    externalId,
    hopRoleArns,
  });
}

async function createOrganization(
  input: CreateOrganizationInput,
): Promise<Organization> {
  console.log("Creating organization:", input);

  // The all-organisations sentinel is the seeder's release scope, not a
  // name an organisation may take (CIT-744).
  assertOrgNameNotReserved(input.name);

  const reservationKey = nameReservationKey(input.name);
  const now = new Date().toISOString();

  // Reject a tombstoned name up front with a clear message, before
  // attempting the reservation write. This is a plain read (not itself
  // race-free against a concurrent tombstone), but the atomic reservation
  // Put below is the actual uniqueness guarantee — this check only exists
  // to give a clear, specific error instead of a generic "already exists"
  // when the cause is reuse-of-a-deleted-name rather than a live duplicate.
  const existingReservation = await docClient.send(
    new GetCommand({
      TableName: ORGANIZATIONS_TABLE,
      Key: { orgId: reservationKey },
    }),
  );
  const existingItem = existingReservation.Item as
    NameReservationItem | undefined;
  if (existingItem?.itemType === "name_tombstone") {
    throw new Error(
      `Organization name "${input.name}" was previously used and deleted; it cannot be reused. Choose a different name.`,
    );
  }

  // DEFENCE IN DEPTH (finding 003a9234, mechanism 3) — BACKSTOP, not the
  // primary guarantee. The conditional put below (ConditionExpression:
  // attribute_not_exists(orgId) on the NAME# reservation row) remains the
  // ATOMIC AUTHORITY for uniqueness — it is race-free under concurrent
  // creates and is what actually prevents two callers from both winning.
  // This row-level Scan exists ONLY because the reservation side table can
  // drift from the organisation rows it is meant to describe: a seeder bug,
  // a manually-inserted org row, a pre-existing org from before the
  // reservation mechanism shipped, or a future migration could all leave an
  // organisation with NO matching NAME# row. In that drifted state the
  // conditional put alone would see attribute_not_exists(orgId) succeed and
  // silently let a duplicate through even though a live org already holds
  // the name. This Scan is NOT atomic (another create can race between this
  // read and the Put below) — that race is still closed by the conditional
  // Put's ConditionExpression, so this check is a correctness backstop
  // against drift, not a concurrency control.
  const existingOrgWithName = await docClient.send(
    new ScanCommand({
      TableName: ORGANIZATIONS_TABLE,
      FilterExpression: "#name = :name AND attribute_not_exists(itemType)",
      ExpressionAttributeNames: { "#name": "name" },
      ExpressionAttributeValues: { ":name": input.name },
    }),
  );
  if (existingOrgWithName.Items && existingOrgWithName.Items.length > 0) {
    throw new Error(`Organization with name "${input.name}" already exists`);
  }

  // Atomic name reservation: a conditional put keyed on `NAME#<name>` with
  // ConditionExpression: attribute_not_exists(orgId). This is the SAME
  // write-once idiom this codebase already uses (eval-comparison-resolver.ts,
  // eval-run-resolver.ts, execspec-resolver.ts, etc.) — DynamoDB evaluates the
  // condition atomically server-side, so two concurrent creates for the same
  // name can no longer both succeed. This replaces the prior
  // Scan-then-Put (finding: non-atomic, race-prone).
  try {
    await docClient.send(
      new PutCommand({
        TableName: ORGANIZATIONS_TABLE,
        Item: {
          orgId: reservationKey,
          itemType: "name_reservation",
          name: input.name,
          createdAt: now,
        } satisfies NameReservationItem,
        ConditionExpression: "attribute_not_exists(orgId)",
      }),
    );
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      throw new Error(`Organization with name "${input.name}" already exists`);
    }
    throw error;
  }

  const orgId = uuidv4();

  const organization: Organization = {
    orgId,
    name: input.name,
    // Default to '' (matches project-resolver.ts). Writing `undefined` breaks
    // DynamoDB marshalling in the real client → Lambda:Unhandled (Issue #14).
    description: input.description || "",
    createdAt: now,
  };

  // Stamp the reservation row with the orgId it reserved for, so
  // deleteOrganization can find/tombstone it without a Scan.
  await docClient.send(
    new UpdateCommand({
      TableName: ORGANIZATIONS_TABLE,
      Key: { orgId: reservationKey },
      UpdateExpression: "SET reservedOrgId = :reservedOrgId",
      ExpressionAttributeValues: { ":reservedOrgId": orgId },
    }),
  );

  await docClient.send(
    new PutCommand({
      TableName: ORGANIZATIONS_TABLE,
      Item: organization,
    }),
  );

  // Issue the organisation's STS external id now so admins can read it right
  // away. A failure here must not fail creation: organizationExternalId mints
  // lazily on first read, so this is only the eager path.
  try {
    await issueOrgExternalId(input.name);
  } catch (error: unknown) {
    console.error(
      `Could not issue external id for organization "${input.name}" (it will be minted on first read):`,
      error,
    );
  }

  console.log("Organization created:", organization);
  return organization;
}

/**
 * Best-effort deletion of every UserOrgMembership row whose `orgName`
 * equals the deleted org's name, via the `orgName-index` GSI, in
 * BatchWriteItem chunks of at most 25. Never throws — failures are logged
 * with enough context to sweep manually.
 */
async function sweepMembershipRows(
  orgName: string,
  orgId: string,
): Promise<void> {
  if (!USER_ORG_MEMBERSHIP_TABLE) {
    console.error(
      `USER_ORG_MEMBERSHIP_TABLE is not configured; membership rows for "${orgName}" (orgId ${orgId}) were NOT swept.`,
    );
    return;
  }

  const subs: string[] = [];
  try {
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const page = await docClient.send(
        new QueryCommand({
          TableName: USER_ORG_MEMBERSHIP_TABLE,
          IndexName: "orgName-index",
          KeyConditionExpression: "orgName = :orgName",
          ExpressionAttributeValues: { ":orgName": orgName },
          ProjectionExpression: "#sub",
          ExpressionAttributeNames: { "#sub": "sub" },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      for (const item of page?.Items ?? []) {
        const sub = (item as { sub?: unknown }).sub;
        if (typeof sub === "string" && sub.length > 0) subs.push(sub);
      }
      exclusiveStartKey = page?.LastEvaluatedKey as
        Record<string, unknown> | undefined;
    } while (exclusiveStartKey);
  } catch (error: unknown) {
    console.error(
      `Could not query membership rows for "${orgName}" (orgId ${orgId}); ` +
        "the org row is deleted but stale membership rows may remain.",
      error,
    );
    return;
  }

  if (subs.length === 0) return;
  console.log(
    `Sweeping ${subs.length} membership row(s) for deleted org "${orgName}" (orgId ${orgId})`,
  );

  for (let i = 0; i < subs.length; i += BATCH_WRITE_MAX) {
    const chunk = subs.slice(i, i + BATCH_WRITE_MAX);
    try {
      const result = await docClient.send(
        new BatchWriteCommand({
          RequestItems: {
            [USER_ORG_MEMBERSHIP_TABLE]: chunk.map((sub) => ({
              DeleteRequest: { Key: { sub } },
            })),
          },
        }),
      );
      const leftOver =
        result?.UnprocessedItems?.[USER_ORG_MEMBERSHIP_TABLE] ?? [];
      const unprocessed = leftOver.length;
      if (unprocessed > 0) {
        console.error(
          `${unprocessed} membership row(s) for "${orgName}" (orgId ${orgId}) were left unprocessed by BatchWriteItem; sweep manually.`,
        );
      }
      // CIT-463: a user whose row is gone is no longer a member, so close
      // any onChatter/onFabricationEvent stream they still hold. Only subsubs
      // whose row was actually deleted; a row left behind is still a
      // membership. Best-effort: the subscribe-time live check refuses a
      // resubscribe either way.
      const notDeleted = new Set(
        leftOver
          .map((r) => r.DeleteRequest?.Key?.sub)
          .filter((v): v is string => typeof v === "string"),
      );
      await invalidateSweptSubs(
        chunk.filter((sub) => !notDeleted.has(sub)),
        orgName,
        orgId,
      );
    } catch (error: unknown) {
      console.error(
        `Could not delete membership rows ${JSON.stringify(chunk)} for "${orgName}" (orgId ${orgId}); sweep manually.`,
        error,
      );
    }
  }
}

/**
 * Best-effort invalidation of the open streams of users whose membership row
 * was just swept (CIT-463). Never throws.
 */
async function invalidateSweptSubs(
  subs: string[],
  orgName: string,
  orgId: string,
): Promise<void> {
  const outcomes = await Promise.allSettled(
    subs.map((sub) => invalidateUserSubscriptions(sub)),
  );
  outcomes.forEach((outcome, i) => {
    if (outcome.status === "rejected") {
      console.error(
        `Could not invalidate subscriptions for swept sub ${subs[i]} (org "${orgName}", orgId ${orgId}).`,
        outcome.reason,
      );
    }
  });
}

async function deleteOrganization(
  orgId: string,
): Promise<UserManagementResponse> {
  console.log("Deleting organization:", orgId);

  // 1. Existence check (runs FIRST so a missing-org request short-circuits
  //    before any Cognito call). A key lookup on the table's partition key:
  //    a filtered Scan reads one 1 MB page per call, so on a large table the
  //    org row could sit on a later page and be reported as missing. The table
  //    also holds `NAME#<name>` reservation and tombstone rows (itemType set);
  //    those are not organisations and must not be deleted through this path.
  const orgRow = await docClient.send(
    new GetCommand({
      TableName: ORGANIZATIONS_TABLE,
      Key: { orgId },
    }),
  );
  const existingOrg = orgRow.Item as
    { name?: string; itemType?: string } | undefined;

  if (!existingOrg || existingOrg.itemType !== undefined) {
    throw new Error(`Organization with ID "${orgId}" not found`);
  }

  //    The Cognito `custom:organization` attribute stores the org NAME, not
  //    the orgId — it is written verbatim from the (name-valued) org picker in
  //    assignUserRole, read back verbatim by listUsers, and used name-first for
  //    org scoping everywhere else (see extractOrgFromEvent + project/workflow
  //    resolvers). The orphan-user check below must therefore compare against
  //    the org NAME; comparing against the orgId (a generated UUID) would never
  //    match and would silently bypass the guard (Issue #19).
  const orgName = existingOrg.name;
  if (!orgName) {
    // Fail closed: without the name we cannot correlate users to this org.
    throw new Error(
      "Cannot delete organization: organization record has no name; orphan-user verification cannot run.",
    );
  }

  // 2. Orphan-user verification.
  //
  //    The user↔org link lives in the Cognito `custom:organization`
  //    user-pool attribute (there is no DynamoDB users table). Deleting
  //    an org while users still point to it leaves dangling JWT claims
  //    and risks cross-tenant access if the org name is ever reused.
  //
  //    Mirror the `createOrganization` "pre-check + throw" idiom used
  //    above — enumerate users and fail closed if any still point at this
  //    org (client-side match; see the ListUsers note below for why).
  //
  //    Defensive guard: if USER_POOL_ID is unset (e.g. transitional
  //    deploy ordering or local fixture), refuse the delete rather than
  //    silently bypass the check. Failing closed is the only safe choice
  //    for a tenant-deletion path.
  if (!USER_POOL_ID) {
    throw new Error(
      "Cannot delete organization: USER_POOL_ID is not configured; orphan-user verification cannot run.",
    );
  }

  //    Cognito ListUsers server-side `Filter` supports STANDARD attributes
  //    ONLY (username, email, phone_number, name, given_name, family_name,
  //    preferred_username, sub, cognito:user_status, status). Filtering on a
  //    CUSTOM attribute (custom:organization) raises InvalidParameterException
  //    — surfaced to the client as "Input fails to satisfy the constraints"
  //    and logged as Lambda:Unhandled (Issue #14, 2nd bug). We therefore PAGE
  //    through the pool (max 60 users per page) and match custom:organization
  //    (the org NAME, per the note above) CLIENT-SIDE, failing closed on the
  //    FIRST match. Bounded by design: we check-and-early-exit per page and
  //    never buffer an unbounded user array.
  let paginationToken: string | undefined;
  do {
    const usersResponse = await cognitoClient.send(
      new ListUsersCommand({
        UserPoolId: USER_POOL_ID,
        Limit: 60,
        PaginationToken: paginationToken,
      }),
    );

    for (const user of usersResponse.Users ?? []) {
      const assignedToOrg = (user.Attributes ?? []).some(
        (attr) => attr.Name === "custom:organization" && attr.Value === orgName,
      );
      if (assignedToOrg) {
        throw new Error(
          "Cannot delete organization: 1+ user(s) still assigned. Reassign or remove these users before deleting the organization.",
        );
      }
    }

    paginationToken = usersResponse.PaginationToken;
  } while (paginationToken);

  // 3. Safe to delete.
  //
  //    NOTE: other dependents (Projects.organization, Workflows.orgId,
  //    RegistryAgentRecord manifests, datastores, integrations) are
  //    flagged for follow-up — out of scope for this finding per the
  //    security-architect's design.
  await docClient.send(
    new DeleteCommand({
      TableName: ORGANIZATIONS_TABLE,
      Key: { orgId },
    }),
  );

  // 3b. Drop the organisation's STS external id row. Best-effort: the org row
  //     is already gone, and a leftover id is inert because the name stays
  //     tombstoned and hops fail closed for an organisation that no longer
  //     exists.
  try {
    await revokeOrgExternalId(orgName);
  } catch (error: unknown) {
    console.error(
      `Could not remove external id row for deleted organization "${orgName}":`,
      error,
    );
  }

  // 4. Tombstone the freed name so it can never be reserved again (decision
  //    228b3cc8, piece 3). The name-reservation row created by
  //    createOrganization is NOT deleted — it is flipped to
  //    `itemType: "name_tombstone"` and retained permanently. This closes
  //    the reuse gap the delete's own former comment warned about: a
  //    zero-user deleted name could otherwise be recreated and would
  //    inherit any surviving name-stamped rows in other tables (Projects,
  //    Workflows, RegistryAgentRecord, ...) that this resolver does not own
  //    and cannot clean up. Best-effort: if the org row was deleted but the
  //    reservation cannot be found/tombstoned (e.g. it predates this
  //    change), log and continue rather than leaving the org half-deleted.
  try {
    await docClient.send(
      new UpdateCommand({
        TableName: ORGANIZATIONS_TABLE,
        Key: { orgId: nameReservationKey(orgName) },
        UpdateExpression:
          "SET itemType = :tombstone, tombstonedAt = :tombstonedAt",
        ExpressionAttributeValues: {
          ":tombstone": "name_tombstone",
          ":tombstonedAt": new Date().toISOString(),
        },
        // The reservation row must already exist (created atomically by
        // createOrganization) — if it doesn't, this is a pre-existing org
        // created before this mechanism shipped. Don't silently create a
        // reservation row here (that would race with a concurrent create
        // using the same name that has no reservation to check against);
        // just log and move on. The org itself is already deleted above.
        ConditionExpression: "attribute_exists(orgId)",
      }),
    );
  } catch (error: unknown) {
    console.error(
      `Could not tombstone name reservation for "${orgName}" (orgId ${orgId}); ` +
        "the org row is deleted but the name may remain reusable if no " +
        "reservation row pre-existed:",
      error,
    );
  }

  // 5. Sweep membership rows (decision 00d40a31, option A). The
  //    UserOrgMembership table is the AUTHORITATIVE user↔org store the
  //    pre-token trigger mints the claim from. Step 2 already refused the
  //    delete if any user attribute still pointed here, so this normally
  //    finds nothing — it exists so a stale/orphaned row can never keep
  //    minting a claim for an org that no longer exists. Best-effort: the
  //    org row is already gone, so log and continue on any failure.
  await sweepMembershipRows(orgName, orgId);

  console.log("Organization deleted:", orgId);
  return {
    success: true,
    message: `Organization deleted successfully`,
  };
}

// ── CIT-042: Organisation tag policies ──────────────────────────────────

interface UpdateTagPolicyInput {
  orgId: string;
  requiredKeys: TagPolicyRule[];
  expectedVersion?: number | null;
}

/**
 * Tag policies are stored under `TAG_POLICY#<org name>`: the org NAME is the
 * tenancy key and is what the enforcement path (tag-policy-check.ts) reads
 * with, because the caller's claim carries the name. This resolver receives
 * the org UUID, so it maps UUID -> name first. Rows written under
 * `TAG_POLICY#<org UUID>` before this was fixed are still read (with a
 * deprecation warning) until scripts/migrate-tag-policy-keys.ts has re-keyed
 * them.
 */
function tagPolicyKey(orgName: string): string {
  return `TAG_POLICY#${orgName}`;
}

async function resolveOrgName(orgId: string): Promise<string | undefined> {
  const orgRow = await docClient.send(
    new GetCommand({
      TableName: ORGANIZATIONS_TABLE,
      Key: { orgId },
    }),
  );
  const name = (orgRow.Item as { name?: unknown } | undefined)?.name;
  return typeof name === "string" && name !== "" ? name : undefined;
}

/**
 * Reads the policy row for an org: canonical name key first, then the legacy
 * UUID key. Returns the row's policy and which key it came from.
 */
async function readTagPolicyRow(
  orgId: string,
  orgName: string,
): Promise<{ policy: TagPolicy | undefined; legacy: boolean }> {
  const canonical = await docClient.send(
    new GetCommand({
      TableName: ORGANIZATIONS_TABLE,
      Key: { orgId: tagPolicyKey(orgName) },
    }),
  );
  if (canonical.Item?.policy) {
    return { policy: canonical.Item.policy as TagPolicy, legacy: false };
  }

  const legacy = await docClient.send(
    new GetCommand({
      TableName: ORGANIZATIONS_TABLE,
      Key: { orgId: `TAG_POLICY#${orgId}` },
    }),
  );
  if (legacy.Item?.policy) {
    console.warn(
      JSON.stringify({
        level: "warn",
        message: "organization-resolver: legacy_key_read",
        deprecated: true,
        legacyKey: `TAG_POLICY#${orgId}`,
        canonicalKey: tagPolicyKey(orgName),
        hint: "run backend/scripts/migrate-tag-policy-keys.ts to re-key this policy by org name",
      }),
    );
    return { policy: legacy.Item.policy as TagPolicy, legacy: true };
  }
  return { policy: undefined, legacy: false };
}

/**
 * Read the org's tag policy. Accessible to any authenticated member of the
 * org (server-derived org matches) or any admin. Non-members receive the
 * same "UnauthorizedError" shape as sibling operations (fail closed).
 * Returns null when no policy has been configured (meaning "allow all").
 */
async function getTagPolicy(
  orgId: string,
  event: OrganizationResolverEvent,
): Promise<TagPolicy | null> {
  // The caller's claim carries the org NAME, and the orgs table stores org
  // rows with orgId = UUID. Resolve the org name to compare and to key the
  // policy lookup.
  const orgName = await resolveOrgName(orgId);

  // Admin can read any org's policy; non-admin must belong to the org.
  if (!isAdminFromEvent(event)) {
    const callerOrg = await extractOrgFromEvent(event);
    if (!callerOrg || !orgName || callerOrg !== orgName) {
      throw new Error(
        "UnauthorizedError: you do not have access to this organization",
      );
    }
  }

  // Unknown organisation (admin only reaches here): nothing to read.
  if (!orgName) return null;
  auditCrossOrg(event, "organization-resolver#getTagPolicy", "read", orgName);

  const { policy } = await readTagPolicyRow(orgId, orgName);
  return policy ?? null;
}

/**
 * Create or update the org's tag policy. Admin-only. Validates the input
 * shape via the pure module, then writes with optimistic concurrency via
 * ConditionExpression on the version field.
 */
async function updateTagPolicy(
  input: UpdateTagPolicyInput,
  event: OrganizationResolverEvent,
): Promise<TagPolicy> {
  // Validate shape (unconditional, per security review C1)
  const shapeError = validateTagPolicyShape(input.requiredKeys);
  if (shapeError) {
    throw new Error(`ValidationError: ${shapeError.message}`);
  }

  const normalisedKeys = normaliseTagPolicy(input.requiredKeys);
  const userId = extractUserIdFromEvent(event);
  const now = new Date().toISOString();

  // The policy is keyed by org NAME (the tenancy key tag-policy-check.ts
  // reads with), so map the UUID the caller supplied to the name first.
  const orgName = await resolveOrgName(input.orgId);
  // CIT-567 slice 2: an org-admin may write only their own organisation's
  // policy. Checked before the existence error so a foreign or unknown id is
  // indistinguishable to them, and before the first write.
  await assertCallerMayAdministerOrg(event, orgName);
  if (!orgName) {
    throw new Error(
      `ValidationError: organization ${input.orgId} does not exist`,
    );
  }

  // Determine the next version: read existing (canonical key, then the
  // legacy UUID key so a pre-fix policy keeps its version history), then
  // increment.
  const { policy: existingPolicy, legacy: existingIsLegacy } =
    await readTagPolicyRow(input.orgId, orgName);
  const currentVersion = existingPolicy?.version ?? 0;

  // Optimistic concurrency: if caller supplies expectedVersion, enforce it.
  if (
    input.expectedVersion != null &&
    input.expectedVersion !== currentVersion
  ) {
    throw new Error(
      `ConflictError: expected version ${input.expectedVersion} but current version is ${currentVersion}`,
    );
  }

  const newVersion = currentVersion + 1;
  const policy: TagPolicy = {
    requiredKeys: normalisedKeys,
    version: newVersion,
    updatedBy: userId,
    updatedAt: now,
  };

  // Conditional write for create-or-update safety. When the only existing
  // row is the legacy UUID-keyed one, the canonical row does not exist yet,
  // so the write is a create-if-absent rather than a version match.
  const createIfAbsent = currentVersion === 0 || existingIsLegacy;
  const conditionExpression = createIfAbsent
    ? "attribute_not_exists(orgId)"
    : "policy.version = :expectedVersion";
  const conditionValues: Record<string, unknown> = createIfAbsent
    ? {}
    : { ":expectedVersion": currentVersion };

  try {
    await docClient.send(
      new PutCommand({
        TableName: ORGANIZATIONS_TABLE,
        Item: {
          orgId: tagPolicyKey(orgName),
          itemType: "tag_policy",
          policy,
        },
        ConditionExpression: conditionExpression,
        ...(Object.keys(conditionValues).length > 0
          ? { ExpressionAttributeValues: conditionValues }
          : {}),
      }),
    );
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      throw new Error(
        "ConflictError: tag policy was modified concurrently; re-read and retry",
      );
    }
    throw error;
  }

  return policy;
}

// ── Per-organisation governance enforcement mode ─────────────────────────

const ENFORCEMENT_MODES = ["permissive", "shadow", "strict"] as const;

/**
 * Reads an ORGANISATION row with a consistent read. A missing row, or a
 * reservation, tombstone or policy row that shares the table
 * (`itemType` set), is "organization does not exist". Used by the two
 * mutations below, which commit the change and its ledger row in one
 * transaction and so cannot take the old row from an UpdateItem response.
 */
async function readOrganizationRow(
  orgId: string,
): Promise<Record<string, unknown>> {
  const result = await docClient.send(
    new GetCommand({
      TableName: ORGANIZATIONS_TABLE,
      Key: { orgId },
      ConsistentRead: true,
    }),
  );
  const item = result.Item as Record<string, unknown> | undefined;
  if (!item || item.itemType !== undefined) {
    throw new Error(`ValidationError: organization ${orgId} does not exist`);
  }
  return item;
}

/**
 * Commits an organisation-row update and its ledger row in one transaction
 * (CIT-698). The update's condition names the value that was read, so a row
 * that changed since is a Conflict, never a ledger row that reports a stale
 * "before". A LedgerWriteError means nothing was committed.
 */
async function commitOrganizationChange(
  audit: AuditRowInput,
  mutation: MutationItem,
): Promise<void> {
  try {
    await commitWithAuditRow(audit, mutation);
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.name === "ConditionalCheckFailedException"
    ) {
      throw new Error(
        "Conflict: organization was modified concurrently. Please retry.",
      );
    }
    throw error;
  }
}

/**
 * Set or clear the organisation's enforcement-mode override. Admin-only (the
 * gate runs in the dispatch case). The override is read through
 * governance-flag.ts, which only ever TIGHTENS the deployment mode, so a
 * weaker value stored here can never loosen enforcement.
 *
 * `enforcementEffectiveAt` (the org's grandfathering cutoff) is written with
 * `if_not_exists`, so it is set the first time the mode becomes shadow or
 * strict and never moves afterwards. Setting permissive and clearing the
 * override (mode null/omitted) leave the cutoff untouched.
 *
 * The update is conditioned on an existing ORGANISATION row
 * (`attribute_not_exists(itemType)` excludes reservation, tombstone and
 * policy rows that share the table).
 *
 * The row is read first (consistent read) to give the exact `before` mode and
 * the organisation name; the update is conditioned on that mode, so a change
 * made in between is a Conflict. The response is rebuilt from the row read
 * plus the values just written.
 *
 * Audit: one governance-ledger row (scope 'org-enforcement-mode'), keyed by
 * the organisation NAME (the tenancy key the ledger visibility check
 * compares), is committed in the SAME TransactWriteItems call as the update
 * (CIT-698). FAIL-CLOSED: a LedgerWriteError fails the mutation and the row is
 * left as it was. The `enforcement_mode_set` log line (before, after, cutoff,
 * actor) is written after the commit.
 */
async function setOrganizationEnforcementMode(
  orgId: unknown,
  mode: unknown,
  actor: string,
): Promise<Organization> {
  if (typeof orgId !== "string" || orgId === "") {
    throw new Error("ValidationError: orgId is required");
  }
  const clearing = mode === undefined || mode === null;
  if (!clearing && !(ENFORCEMENT_MODES as readonly unknown[]).includes(mode)) {
    throw new Error(
      `ValidationError: mode must be one of ${ENFORCEMENT_MODES.join(", ")} or null`,
    );
  }

  const now = new Date().toISOString();
  let updateExpression: string;
  const values: Record<string, unknown> = {};
  if (clearing) {
    updateExpression = "REMOVE enforcementMode";
  } else if (mode === "permissive") {
    updateExpression = "SET enforcementMode = :mode";
    values[":mode"] = mode;
  } else {
    updateExpression =
      "SET enforcementMode = :mode, enforcementEffectiveAt = if_not_exists(enforcementEffectiveAt, :now)";
    values[":mode"] = mode;
    values[":now"] = now;
  }

  // The organisation row as it stands: the ledger row needs the organisation
  // NAME and the mode it is leaving. A TransactWriteItems call returns no old
  // item, so the row is read with a consistent read and the update below is
  // conditioned on the mode that was read.
  const oldAttrs = await readOrganizationRow(orgId);
  const prevMode = oldAttrs.enforcementMode as string | undefined;
  if (prevMode !== undefined) values[":prevMode"] = prevMode;

  const before = prevMode ?? null;
  const after = clearing ? null : (mode as string);
  // The cutoff is only ever stamped on first entry to shadow/strict
  // (if_not_exists), so an existing value always wins over `now`.
  const oldCutoff =
    (oldAttrs?.enforcementEffectiveAt as string | undefined) ?? null;
  const effectiveAt =
    oldCutoff ?? (after === "shadow" || after === "strict" ? now : null);
  const orgName = oldAttrs?.name as string;

  // The change and its ledger row (scope 'org-enforcement-mode', keyed by the
  // organisation NAME, the tenancy key the ledger visibility check compares)
  // commit in ONE transaction (CIT-698): a LedgerWriteError fails the mutation
  // and the row is left as it was. A retry of the same call is idempotent.
  await commitOrganizationChange(
    {
      scope: "org-enforcement-mode",
      decision: "permit",
      requestingAgent: "org-enforcement-mode",
      targetAgent: orgName,
      reason:
        `org ${orgName} enforcement mode ${before ?? "none"} -> ` +
        `${after ?? "none"}; cutoff ${effectiveAt ?? "none"}; set by ${actor}`,
      orgId: orgName,
      decidedBy: actor,
      workflowId: `AUDIT#org-enforcement-mode#${orgId}`,
    },
    {
      Update: {
        TableName: ORGANIZATIONS_TABLE,
        Key: { orgId },
        UpdateExpression: updateExpression,
        ConditionExpression:
          "attribute_exists(orgId) AND attribute_not_exists(itemType) AND " +
          (prevMode === undefined
            ? "attribute_not_exists(enforcementMode)"
            : "enforcementMode = :prevMode"),
        ...(Object.keys(values).length > 0
          ? { ExpressionAttributeValues: values }
          : {}),
      },
    },
  );

  console.info(
    JSON.stringify({
      message: "organization-resolver: enforcement_mode_set",
      orgId,
      mode: after,
      before,
      after,
      effectiveAt,
      actor,
    }),
  );

  return {
    orgId,
    name: orgName,
    description: oldAttrs?.description as string | undefined,
    createdAt: oldAttrs?.createdAt as string,
    enforcementMode: after,
    enforcementEffectiveAt: effectiveAt,
  };
}

// ── Per-organisation allowlist of cross-account target role ARNs ─────────

/**
 * Retired (CIT-651). The account-level allowlist exempted every role of a
 * listed account, including roles added later, so it no longer exempts
 * anything: the trust guard ignores stored account entries. The mutation stays
 * in the schema so an existing client gets a clear refusal, and it rejects
 * every call, with no read and no write. Replacement:
 * {@link setOrganizationTrustedRoleArns}. Clearing stored account entries is
 * not offered: they are inert, and the scan script
 * (scripts/scan-trusted-account-entries.ts) lists them for re-entry.
 */
async function setOrganizationTrustedAccounts(): Promise<never> {
  throw new Error(
    "ValidationError: setOrganizationTrustedAccounts no longer registers " +
      "exemptions; the cross-account allowlist holds exact role ARNs, not " +
      "accounts. Use setOrganizationTrustedRoleArns(orgId, roleArns).",
  );
}

/**
 * Replace the organisation's allowlist of cross-account role ARNs that skip the
 * trust-policy inspection (CIT-651, utils/cross-account-trust-guard.ts). Admin
 * only (the gate runs in the dispatch case).
 *
 * A registered role is an explicit exception: Citadel assumes that one role
 * without reading its trust policy. Other roles in the same account are still
 * inspected. An empty list clears the allowlist. The write is a full replace,
 * so a retry is idempotent. Stored account entries are left as they are.
 *
 * Validation runs before any write: a list of at most
 * {@link MAX_TRUSTED_ROLE_ARNS} full IAM role ARNs, no wildcard (duplicates are
 * dropped, the stored list is sorted). The update is conditioned on an existing
 * ORGANISATION row, as setOrganizationEnforcementMode is.
 *
 * Audit: one governance-ledger row (scope 'org-trusted-accounts', the scope of
 * the mutation this replaces), keyed by the organisation NAME, committed in the
 * SAME TransactWriteItems call as the update (CIT-698). FAIL-CLOSED: a
 * LedgerWriteError fails the mutation and the allowlist is left as it was. The
 * row is read first and the update is conditioned on the list that was read.
 */
async function setOrganizationTrustedRoleArns(
  orgId: unknown,
  roleArns: unknown,
  actor: string,
): Promise<Organization> {
  if (typeof orgId !== "string" || orgId === "") {
    throw new Error("ValidationError: orgId is required");
  }
  if (!Array.isArray(roleArns)) {
    throw new Error("ValidationError: roleArns must be a list");
  }
  if (!roleArns.every(isRegistrableRoleArn)) {
    // The rejected value is not echoed back.
    throw new Error(
      "ValidationError: every entry must be a full IAM role ARN " +
        "(arn:<partition>:iam::<12-digit account>:role/<name>) with no wildcard",
    );
  }
  const arns = normalizeRoleArns(roleArns);
  if (arns.length > MAX_TRUSTED_ROLE_ARNS) {
    throw new Error(
      `ValidationError: at most ${MAX_TRUSTED_ROLE_ARNS} role ARNs may be registered per organization`,
    );
  }

  // Read the row for the organisation NAME and the list it replaces (a
  // transaction returns no old item); the update below is conditioned on the
  // list that was read, so the ledger row's "before" is what was replaced.
  const oldAttrs = await readOrganizationRow(orgId);
  const prevList = oldAttrs[TRUSTED_ROLE_ARNS_ATTRIBUTE];
  const before = normalizeRoleArns(prevList);
  const orgName = oldAttrs?.name as string;

  const trustedValues: Record<string, unknown> | undefined =
    arns.length > 0 || prevList !== undefined
      ? {
          ...(arns.length > 0 ? { ":ids": arns } : {}),
          ...(prevList === undefined ? {} : { ":prevValue": prevList }),
        }
      : undefined;

  // The change and its ledger row (scope 'org-trusted-accounts', keyed by the
  // organisation NAME) commit in ONE transaction (CIT-698): a LedgerWriteError
  // fails the mutation and the allowlist is left as it was.
  await commitOrganizationChange(
    {
      scope: "org-trusted-accounts",
      decision: "permit",
      requestingAgent: "org-trusted-accounts",
      targetAgent: orgName,
      reason:
        `org ${orgName} trusted cross-account role ARNs ` +
        `${before.length > 0 ? before.join(",") : "none"} -> ` +
        `${arns.length > 0 ? arns.join(",") : "none"}; set by ${actor}`,
      orgId: orgName,
      decidedBy: actor,
      workflowId: `AUDIT#org-trusted-accounts#${orgId}`,
    },
    {
      Update: {
        TableName: ORGANIZATIONS_TABLE,
        Key: { orgId },
        UpdateExpression:
          arns.length === 0
            ? `REMOVE ${TRUSTED_ROLE_ARNS_ATTRIBUTE}`
            : `SET ${TRUSTED_ROLE_ARNS_ATTRIBUTE} = :ids`,
        ConditionExpression:
          "attribute_exists(orgId) AND attribute_not_exists(itemType) AND " +
          (prevList === undefined
            ? `attribute_not_exists(${TRUSTED_ROLE_ARNS_ATTRIBUTE})`
            : `${TRUSTED_ROLE_ARNS_ATTRIBUTE} = :prevValue`),
        // DynamoDB refuses an empty ExpressionAttributeValues map.
        ...(trustedValues === undefined
          ? {}
          : { ExpressionAttributeValues: trustedValues }),
      },
    },
  );

  console.info(
    JSON.stringify({
      message: "organization-resolver: trusted_role_arns_set",
      orgId,
      before,
      after: arns,
      actor,
    }),
  );

  return {
    orgId,
    name: orgName,
    description: oldAttrs?.description as string | undefined,
    createdAt: oldAttrs?.createdAt as string,
    trustedCrossAccountRoleArns: arns,
    // Stored account entries stay readable next to the list that replaces them.
    trustedCrossAccountIds: normalizeAccountIds(
      oldAttrs?.[TRUSTED_ACCOUNTS_ATTRIBUTE],
    ),
  };
}
