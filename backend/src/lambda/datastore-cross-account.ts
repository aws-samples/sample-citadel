/**
 * The customer-role hop of a cross-account data store, shared by every path
 * that vends the store's scoped credentials in datastore-resolver.ts: create,
 * connect and test, and (CIT-652) delete and disconnect. The health monitor
 * does not take it: it leaves a cross-account store unprobed.
 *
 * A store whose `config.crossAccountRoleArn` names a role in another account
 * takes two hops, both presenting the organisation's STS external id: the
 * platform identity assumes the customer role, and that session assumes the
 * platform's `citadel-ds-<id>` role. `PolicyManager.assumeScopedRole` runs the
 * trust guard (utils/cross-account-trust-guard.ts) before the first of them.
 * Keeping the validation, the external id and the trust context in one place
 * stops a path from assuming `citadel-ds-<id>` straight from the platform
 * account for a store that is only reachable through the customer's role.
 */
import type {
  AssumeTrustContext,
  PolicyManager,
  ScopedCredentials,
} from "../utils/policy-manager";
import { ValidationError } from "./adapters/errors";
import {
  assertCrossAccountRole,
  isSameAccountIamArn,
  ArnRejectedError,
  emitArnRefused,
} from "../utils/arn-safety";
import {
  OrgExternalIdError,
  rejectClientExternalId,
  resolveHopExternalId,
} from "../utils/external-id";

/**
 * CIT-731: the stored cross-account configuration (`crossAccountRoleArn`,
 * `analysisRoleArn`) is not a valid one. A ValidationError for every caller
 * that already handles one (same name, same message); delete and disconnect
 * tell it apart from the organisation's external id being unavailable.
 */
export class InvalidCrossAccountConfigError extends ValidationError {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, InvalidCrossAccountConfigError.prototype);
  }
}

/**
 * CIT-254 C12 + CIT-406: validate `config.crossAccountRoleArn` at mutation time
 * and return the external id every hop on this record presents.
 *
 * Same-account ARNs must match the platform account (from STS, not caller).
 * Non-IAM or malformed ARNs are rejected.
 *
 * The external id is minted by Citadel per organisation, never chosen by the
 * tenant. `mode: "new"` (create) rejects a client-supplied `config.externalId`.
 * `mode: "existing"` (connect, test) honours the id stored on a record created
 * before org-minted ids only during an opt-in grace period set by
 * EXTERNAL_ID_LEGACY_CUTOFF (see {@link resolveHopExternalId}); otherwise it is
 * refused. Returns `undefined` for same-account / absent.
 * Fails closed (ValidationError) when the organisation's id cannot be resolved.
 */
export async function validateCrossAccountConfig(
  config: Record<string, unknown>,
  pm: PolicyManager,
  ctx: { org: string | undefined; mode: "new" | "existing" },
): Promise<string | undefined> {
  const storedId =
    typeof config.externalId === "string" ? config.externalId : undefined;
  if (ctx.mode === "new") {
    rejectClientExternalId(storedId, (m) => new ValidationError(m));
  }

  const crossAccountRoleArn = config.crossAccountRoleArn;
  if (!crossAccountRoleArn || typeof crossAccountRoleArn !== "string") {
    return undefined;
  }

  const { accountId: platformAccountId } = await pm.getAccountContext();

  if (isSameAccountIamArn(crossAccountRoleArn, platformAccountId)) {
    return undefined; // same-account, no externalId needed
  }

  // Not same-account: must be a well-formed cross-account IAM role. The id is
  // resolved first so the ARN check sees the id the hop will actually use.
  let externalId: string;
  try {
    externalId = await resolveHopExternalId({
      org: ctx.org ?? "",
      hop: "datastore",
      legacyId: ctx.mode === "existing" ? storedId : undefined,
    });
  } catch (e) {
    if (e instanceof OrgExternalIdError) {
      throw new ValidationError(e.message);
    }
    throw e;
  }

  try {
    assertCrossAccountRole(crossAccountRoleArn, {
      platformAccountId,
      externalId,
    });
  } catch (e) {
    if (e instanceof ArnRejectedError) {
      emitArnRefused("datastore-resolver");
    }
    throw new InvalidCrossAccountConfigError("Invalid resource reference");
  }
  assertAnalysisRole(config, crossAccountRoleArn, {
    platformAccountId,
    externalId,
  });
  return externalId;
}

/**
 * CIT-573: the optional read-only analysis role the trust guard reads the
 * customer role's trust policy through. It must be an IAM role in the SAME
 * account as `config.crossAccountRoleArn`: IAM answers by role name inside the
 * account the client runs in, so an analysis role elsewhere could answer for a
 * same-named decoy. Absent is allowed here; strict mode refuses the hop later
 * unless its `crossAccountRoleArn` is registered for the organisation
 * (`setOrganizationTrustedRoleArns`).
 */
function assertAnalysisRole(
  config: Record<string, unknown>,
  crossAccountRoleArn: string,
  ctx: { platformAccountId: string; externalId: string },
): void {
  const analysis = config.analysisRoleArn;
  if (analysis === undefined || analysis === null || analysis === "") return;
  if (typeof analysis !== "string") {
    throw new InvalidCrossAccountConfigError(
      "config.analysisRoleArn must be an IAM role ARN",
    );
  }
  if (analysis.split(":")[4] !== crossAccountRoleArn.split(":")[4]) {
    throw new InvalidCrossAccountConfigError(
      "config.analysisRoleArn must be an IAM role in the same account as config.crossAccountRoleArn",
    );
  }
  try {
    assertCrossAccountRole(analysis, ctx);
  } catch (e) {
    if (e instanceof ArnRejectedError) {
      emitArnRefused("datastore-resolver");
    }
    throw new InvalidCrossAccountConfigError("Invalid resource reference");
  }
}

/**
 * CIT-731: `updateDataStore` validates `config.analysisRoleArn` with the check
 * create and connect run, because the value is stored and later names the IAM
 * client the trust guard reads the customer role's trust policy through. The
 * customer role itself is pinned (CIT-652), so the account to compare against
 * is the recorded one. A value on a store that has no cross-account role is
 * refused too, since nothing reads it there; a legacy row may send back the
 * value it already holds.
 */
export async function validateAnalysisRoleOnUpdate(
  recorded: Record<string, unknown>,
  updated: Record<string, unknown>,
  pm: PolicyManager,
  org: string | undefined,
): Promise<void> {
  const analysis = updated.analysisRoleArn;
  if (analysis === undefined || analysis === null || analysis === "") return;
  if (typeof analysis !== "string") {
    throw new InvalidCrossAccountConfigError(
      "config.analysisRoleArn must be an IAM role ARN",
    );
  }
  const crossAccountRoleArn = updated.crossAccountRoleArn;
  const { accountId: platformAccountId } = await pm.getAccountContext();
  if (
    typeof crossAccountRoleArn !== "string" ||
    crossAccountRoleArn === "" ||
    isSameAccountIamArn(crossAccountRoleArn, platformAccountId)
  ) {
    if (analysis === recorded.analysisRoleArn) return;
    throw new InvalidCrossAccountConfigError(
      "config.analysisRoleArn applies only to a data store whose config.crossAccountRoleArn is in another account",
    );
  }
  let externalId: string;
  try {
    externalId = await resolveHopExternalId({
      org: org ?? "",
      hop: "datastore",
    });
  } catch (e) {
    if (e instanceof OrgExternalIdError) {
      throw new ValidationError(e.message);
    }
    throw e;
  }
  assertAnalysisRole(updated, crossAccountRoleArn, {
    platformAccountId,
    externalId,
  });
}

/**
 * CIT-731: true when delete or disconnect must treat `error` the way it treats
 * a trust-guard refusal: the stored cross-account configuration is invalid and
 * the organisation enforces strict (so does an unreadable mode). Under any
 * other mode the failure stays the warning it was.
 */
export async function isStrictConfigRefusal(
  error: unknown,
  org: string | undefined,
): Promise<boolean> {
  if (!(error instanceof InvalidCrossAccountConfigError)) return false;
  const { isStrictForOrg } = await import("../utils/cross-account-trust-guard");
  return isStrictForOrg(org);
}

/** Who is assuming the customer role, and how its trust policy is read. */
export function datastoreTrust(
  config: Record<string, unknown>,
  org: string | undefined,
): AssumeTrustContext {
  const analysis = config.analysisRoleArn;
  return {
    hop: "datastore",
    org,
    analysisRoleArn:
      typeof analysis === "string" && analysis.trim() !== ""
        ? analysis.trim()
        : undefined,
  };
}

/**
 * True for the error `assertCrossAccountTrust` throws under strict when the
 * customer role is not shown safe. Matched by name so a function that only
 * assumes in-account roles never loads the guard (see PolicyManager).
 */
export function isTrustRefusal(error: unknown): boolean {
  return error instanceof Error && error.name === "CrossAccountTrustError";
}

/**
 * Scoped credentials for an existing data store, for the paths that act on a
 * record that is already stored (delete, disconnect).
 *
 * A store whose `crossAccountRoleArn` is in another account takes the hop
 * connect takes: the organisation's external id is resolved from the store's
 * own organisation, and the customer role is assumed with it, behind the trust
 * guard, before `citadel-ds-<id>`. Any other store keeps the direct assume of
 * `citadel-ds-<id>` it always had, with the same arguments.
 *
 * Throws the trust guard's refusal under strict, a ValidationError when the
 * hop cannot be set up (no organisation external id, a refused legacy id, a
 * malformed ARN), and whatever STS answers. The caller decides which of them
 * stops its operation; none of them falls back to the direct assume.
 */
export async function assumeStoreScopedRole(
  pm: PolicyManager,
  store: {
    dataStoreId: string;
    accountId: string;
    config: Record<string, unknown>;
    org: string | undefined;
  },
): Promise<ScopedCredentials> {
  const externalId = await validateCrossAccountConfig(store.config, pm, {
    org: store.org,
    mode: "existing",
  });
  if (externalId === undefined) {
    return pm.assumeScopedRole(store.dataStoreId, store.accountId, "datastore");
  }
  return pm.assumeScopedRole(
    store.dataStoreId,
    store.accountId,
    "datastore",
    store.config.crossAccountRoleArn as string,
    externalId,
    datastoreTrust(store.config, store.org),
  );
}
