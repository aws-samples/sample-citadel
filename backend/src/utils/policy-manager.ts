/**
 * Generalized Policy Manager
 *
 * Manages scoped IAM roles for datastores, integrations, and agents.
 * The scope parameter controls the role name prefix.
 */

import {
  IAMClient,
  CreateRoleCommand,
  PutRolePolicyCommand,
  DeleteRolePolicyCommand,
  DeleteRoleCommand,
  TagRoleCommand,
  GetRoleCommand,
} from "@aws-sdk/client-iam";
import {
  STSClient,
  GetCallerIdentityCommand,
  AssumeRoleCommand,
} from "@aws-sdk/client-sts";
import { PolicyStatement } from "../adapters/base";
import { PermissionError } from "../adapters/errors";
import {
  assertCrossAccountRole,
  assertSameAccountArn,
  ArnRejectedError,
  emitArnRefused,
} from "./arn-safety";
import { markScopedCredentials } from "../lambda/adapters/credential-guard";
import { assertCrossAccountExternalId } from "./trust-path";
import { sessionPolicyRefusal } from "./session-policy";
import type { CrossAccountTrustContext } from "./cross-account-hops";
import {
  boundaryFamilyForScope,
  readBoundaryArn,
} from "./permissions-boundary";

export type PolicyScope =
  "datastore" | "integration" | "agent" | "eval" | "import";

export type ScopedCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  /**
   * ISO 8601 expiry of the assumed credentials, when STS returns one. Additive
   * and optional: existing callers that ignore it are unaffected.
   */
  expiresAt?: string;
};

const SCOPE_PREFIXES: Record<PolicyScope, string> = {
  datastore: "citadel-ds-",
  integration: "citadel-int-",
  agent: "citadel-agent-",
  // CIT-102: per-eval-run scoped role (citadel-eval-{evalRunId}) — reuses
  // ensureRole/assumeScopedRole verbatim, no new IAM machinery.
  eval: "citadel-eval-",
  // CIT-218: per-import invoke role of a same-account imported agent.
  import: "citadel-imp-",
};

const INLINE_POLICY_NAME = "DataStoreAccess";

/**
 * AWS IAM limit: max 50 tags per role.
 * @see https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_iam-quotas.html
 */
const IAM_TAG_LIMIT = 50;

/** Role-name prefixes vended by PolicyManager — tagExistingRole is scoped to these. */
const VENDED_PREFIXES = [
  "citadel-agent-",
  "citadel-ds-",
  "citadel-int-",
  "citadel-eval-",
  "citadel-imp-",
];

/**
 * IAM tag key rules: up to 128 unicode chars, alphanumeric + ` _ . : / = + - @`.
 * IAM tag value rules: up to 256 unicode chars, same character set (empty allowed).
 * Returns null when the entry cannot be sanitised (dropped).
 */
function sanitiseTagEntry(
  key: string,
  value: string,
): { Key: string; Value: string } | null {
  // eslint-disable-next-line no-control-regex
  const ALLOWED = /^[\w\s_.:/=+\-@]+$/;
  const sanitised = (s: string, max: number): string | null => {
    const trimmed = s.slice(0, max);
    return ALLOWED.test(trimmed) ? trimmed : null;
  };
  const k = sanitised(key, 128);
  const v = sanitised(value, 256);
  if (!k) return null; // key is mandatory
  return { Key: k, Value: v ?? "" };
}

/** Optional tag-propagation input accepted by ensureRole and tagExistingRole. */
export interface RoleTagInput {
  tags?: Record<string, string>;
  orgId?: string;
  agentId?: string;
}

/** Loads the guard on first use; see the constructor. */
const defaultTrustGuard: CrossAccountTrustGuard = async (
  ctx,
  targetRoleArn,
  externalId,
) => {
  const { assertCrossAccountTrust } =
    await import("./cross-account-trust-guard");
  await assertCrossAccountTrust(ctx, targetRoleArn, externalId);
};

/** Who is assuming a cross-account role; the target is passed separately. */
export type CrossAccountTrustGuard = (
  ctx: CrossAccountTrustContext,
  targetRoleArn: string,
  externalId: string | undefined,
) => Promise<void>;

/** The caller's side of {@link TrustGuardContext}; the hop defaults by scope. */
export type AssumeTrustContext = Partial<CrossAccountTrustContext>;

/** Optional behaviour of {@link PolicyManager.ensureRole}. */
export interface EnsureRoleOptions {
  /**
   * The role that stands in the trust policy as the creating principal, in
   * place of the caller's own role. For an operator script that creates a role
   * the platform's functions assume: the operator must not end up in its
   * trust. Must be a role of the platform account.
   */
  trustedCallerRoleArn?: string;
}

const ROLE_ARN_RE = /^arn:aws:iam::(\d{12}):role\/[\w+=,.@/-]+$/;

export class PolicyManager {
  private iamClient: IAMClient;
  private stsClient: STSClient;
  private trustGuard: CrossAccountTrustGuard;

  /**
   * @param trustGuard runs before the first AssumeRole of a cross-account hop
   *   and throws to refuse it (CIT-573). Defaults to
   *   `assertCrossAccountTrust`, loaded on first use so a function that only
   *   assumes in-account roles never loads the guard (or its environment and
   *   IAM needs); tests inject a stub.
   */
  constructor(
    iamClient?: IAMClient,
    stsClient?: STSClient,
    trustGuard?: CrossAccountTrustGuard,
  ) {
    this.iamClient = iamClient ?? new IAMClient({});
    this.stsClient = stsClient ?? new STSClient({});
    this.trustGuard = trustGuard ?? defaultTrustGuard;
  }

  async getAccountContext(): Promise<{ accountId: string; region: string }> {
    const identity = await this.stsClient.send(
      new GetCallerIdentityCommand({}),
    );
    const accountId = identity.Account!;
    const region = await this.stsClient.config.region();
    return {
      accountId,
      region: typeof region === "string" ? region : "us-east-1",
    };
  }

  /** Account the platform runs in. Looked up once per instance. */
  private callerAccountId?: Promise<string | undefined>;

  private getCallerAccountId(): Promise<string | undefined> {
    if (!this.callerAccountId) {
      this.callerAccountId = this.stsClient
        .send(new GetCallerIdentityCommand({}))
        .then((identity) => identity?.Account)
        .catch((error: unknown) => {
          // Do not cache a failed lookup: the next call retries.
          this.callerAccountId = undefined;
          throw error;
        });
    }
    return this.callerAccountId;
  }

  /** 12-digit account id of an IAM role ARN, or undefined when unparseable. */
  private static accountOfRoleArn(arn: string): string | undefined {
    const account = arn.split(":")[4];
    return account !== undefined && /^\d{12}$/.test(account)
      ? account
      : undefined;
  }

  /**
   * Confused-deputy guard: an AssumeRole whose target role lives in a
   * different account than the identity making the call MUST carry a
   * non-blank ExternalId. An unknown or unparseable account on either side is
   * treated as a different account (fail closed). In-account hops are not
   * affected.
   */
  private static requireExternalIdIfCrossAccount(
    callerAccount: string | undefined,
    targetRoleArn: string,
    externalId: string | undefined,
  ): void {
    const targetAccount = PolicyManager.accountOfRoleArn(targetRoleArn);
    const sameAccount =
      callerAccount !== undefined &&
      targetAccount !== undefined &&
      callerAccount === targetAccount;
    if (!sameAccount) assertCrossAccountExternalId(externalId);
  }

  private static isScope(value: unknown): value is PolicyScope {
    return (
      value === "datastore" ||
      value === "integration" ||
      value === "agent" ||
      value === "eval" ||
      value === "import"
    );
  }

  /**
   * The permissions boundary a new role of this scope must carry (CIT-557).
   * Fails closed, before any IAM call: a role created without the boundary
   * would be outside the cap, and the mint grants would refuse it anyway.
   */
  private static boundaryArnFor(scope: PolicyScope, roleName: string): string {
    const family = boundaryFamilyForScope(scope);
    if (!family) {
      throw new PermissionError(
        `Refusing to create ${scope} role ${roleName}: ${scope} roles have no permissions boundary`,
      );
    }
    try {
      return readBoundaryArn(family);
    } catch (error) {
      throw new PermissionError(
        `Refusing to create ${scope} role ${roleName}: ${(error as Error).message}`,
        error as Error,
      );
    }
  }

  /**
   * Why was a role's policy write refused? When the role lacks the family
   * boundary, the conditioned grant (CIT-557) refuses the write; say so, and
   * name the script that fixes it. Best effort: a failed lookup is logged and
   * the original refusal stands.
   */
  private async missingBoundaryHint(
    roleName: string,
    boundaryArn: string,
  ): Promise<string> {
    try {
      const { Role } = await this.iamClient.send(
        new GetRoleCommand({ RoleName: roleName }),
      );
      if (Role?.PermissionsBoundary?.PermissionsBoundaryArn === boundaryArn) {
        return "";
      }
      return (
        ` Role ${roleName} does not carry its permissions boundary ${boundaryArn}; ` +
        `run backend/scripts/attach-permissions-boundaries.ts --apply to attach it.`
      );
    } catch (error) {
      console.error(
        `ensureRole: could not read ${roleName} to explain a refused policy write`,
        error,
      );
      return "";
    }
  }

  async ensureRole(
    resourceId: string,
    policies: PolicyStatement[],
    accountId: string,
    scopeOrCrossAccountArn?: PolicyScope | string,
    crossAccountRoleArn?: string,
    additionalTrustedPrincipals?: string[],
    externalId?: string,
    resourceTags?: RoleTagInput,
    options?: EnsureRoleOptions,
  ): Promise<void> {
    // Backward compat: if 4th arg looks like an ARN, treat it as crossAccountRoleArn
    let scope: PolicyScope = "datastore";
    let crossArn = crossAccountRoleArn;
    if (scopeOrCrossAccountArn) {
      if (PolicyManager.isScope(scopeOrCrossAccountArn)) {
        scope = scopeOrCrossAccountArn;
      } else {
        crossArn = scopeOrCrossAccountArn;
      }
    }

    const roleName = PolicyManager.getRoleName(resourceId, scope);
    const boundaryArn = PolicyManager.boundaryArnFor(scope, roleName);

    const callerIdentity = await this.stsClient.send(
      new GetCallerIdentityCommand({}),
    );
    const callerArn = callerIdentity.Arn!;
    let lambdaRoleArn = this.getLambdaRoleArn(callerArn);
    if (options?.trustedCallerRoleArn !== undefined) {
      // A role of this account, named as a role: never a user, a root or
      // another account. Checked before any IAM call.
      const named = ROLE_ARN_RE.exec(options.trustedCallerRoleArn);
      if (!named || named[1] !== callerIdentity.Account) {
        throw new PermissionError(
          `Refusing to create ${scope} role ${roleName}: the trusted caller must be a role of this account`,
        );
      }
      lambdaRoleArn = options.trustedCallerRoleArn;
    }

    const principals: string[] = [lambdaRoleArn];
    if (crossArn) {
      // CIT-254 C21: cross-account principals MUST be parsed IAM role ARNs
      // with a non-blank externalId. Same-account IAM ARNs are also accepted
      // (e.g. health-monitor role). No raw string ever reaches the trust policy.
      try {
        const platformAccountId = callerIdentity.Account!;
        // Try same-account first (iam service, same account)
        try {
          assertSameAccountArn(crossArn, {
            platformAccountId,
            allowedServices: ["iam"],
          });
        } catch {
          // Not same-account IAM — must be cross-account role with externalId
          assertCrossAccountRole(crossArn, {
            platformAccountId,
            externalId: externalId ?? "",
          });
        }
      } catch (e) {
        if (e instanceof ArnRejectedError) {
          emitArnRefused("policy-manager.ensureRole");
        }
        throw e instanceof ArnRejectedError
          ? new PermissionError("Invalid resource reference")
          : e;
      }
      principals.push(crossArn);
    }
    // Add any additional trusted principals (e.g. health monitor role)
    if (additionalTrustedPrincipals) {
      const platformAccountId = callerIdentity.Account!;
      for (const p of additionalTrustedPrincipals) {
        if (p && !principals.includes(p)) {
          // CIT-254 C21: every additional principal must be a valid IAM ARN.
          try {
            assertSameAccountArn(p, {
              platformAccountId,
              allowedServices: ["iam"],
            });
          } catch (e) {
            if (e instanceof ArnRejectedError) {
              emitArnRefused("policy-manager.ensureRole.additionalPrincipal");
            }
            throw e instanceof ArnRejectedError
              ? new PermissionError("Invalid resource reference")
              : e;
          }
          principals.push(p);
        }
      }
    }

    // Wave 2b (fix/vender-org-scoping): a datastore/integration-scoped role
    // must NEVER trust an agent role directly -- agents reach ds/int
    // credentials exclusively through the credential vender's own
    // sts:AssumeRole GRANT (computeAgentPolicies), never through the
    // ds/int role's OWN trust policy. Reject even when a citadel-agent-*
    // principal arrives via additionalTrustedPrincipals (e.g. a
    // misconfigured caller), before any IAM call is made. Agent-scoped
    // roles are exempt -- an agent role legitimately trusting another
    // agent role (or itself) is not the invariant being enforced here.
    if (scope !== "agent") {
      const agentPrincipal = principals.find((p) => /citadel-agent-/.test(p));
      if (agentPrincipal) {
        throw new PermissionError(
          `Refusing to create ${scope} role ${roleName}: trust policy would ` +
            `include a citadel-agent-* principal (${agentPrincipal}), which ` +
            `is never permitted to be trusted directly by a datastore/` +
            `integration role.`,
        );
      }
    }

    const trustStatement: Record<string, unknown> = {
      Effect: "Allow",
      Principal: { AWS: principals.length === 1 ? principals[0] : principals },
      Action: "sts:AssumeRole",
    };
    // Additive: only constrain the trust with an sts:ExternalId condition when
    // an externalId is supplied (cross-account confused-deputy guard). Absent ⇒
    // the statement is byte-for-byte what it was before this change.
    if (externalId) {
      trustStatement.Condition = {
        StringEquals: { "sts:ExternalId": externalId },
      };
    }

    const trustPolicy = {
      Version: "2012-10-17",
      Statement: [trustStatement],
    };

    try {
      // --- Build merged tag set ---
      const iamTags: { Key: string; Value: string }[] = [
        { Key: "ManagedBy", Value: "citadel" },
        { Key: "ResourceId", Value: resourceId },
        { Key: "Scope", Value: scope },
      ];

      if (resourceTags) {
        // System tags: citadel:org (always when available)
        if (resourceTags.orgId) {
          iamTags.push({ Key: "citadel:org", Value: resourceTags.orgId });
        }

        // System tags: scope-specific identifier
        if (resourceTags.agentId) {
          const scopeTagKey =
            scope === "datastore"
              ? "citadel:datastore"
              : scope === "integration"
                ? "citadel:integration"
                : scope === "import"
                  ? "citadel:import"
                  : "citadel:agent";
          iamTags.push({ Key: scopeTagKey, Value: resourceTags.agentId });
        }

        // User-defined policy tags
        if (resourceTags.tags) {
          for (const [key, value] of Object.entries(resourceTags.tags)) {
            const entry = sanitiseTagEntry(key, value);
            if (entry) {
              // Avoid duplicating system keys
              if (!iamTags.some((t) => t.Key === entry.Key)) {
                iamTags.push(entry);
              }
            } else {
              console.warn(
                `ensureRole: dropped tag with invalid characters: key=${key}`,
              );
            }
          }
        }
      }

      // AWS IAM limit: 50 tags per role
      if (iamTags.length > IAM_TAG_LIMIT) {
        console.warn(
          `ensureRole: tag count (${iamTags.length}) exceeds IAM limit (${IAM_TAG_LIMIT}), truncating`,
        );
      }
      const finalTags = iamTags.slice(0, IAM_TAG_LIMIT);

      await this.iamClient.send(
        new CreateRoleCommand({
          RoleName: roleName,
          AssumeRolePolicyDocument: JSON.stringify(trustPolicy),
          PermissionsBoundary: boundaryArn,
          Tags: finalTags,
        }),
      );
    } catch (error: unknown) {
      const err = error as Error;
      if (err.name !== "EntityAlreadyExistsException") {
        throw new PermissionError(
          `Failed to create IAM role ${roleName}: ${err.message}`,
          err,
        );
      }
    }

    const policyDocument = PolicyManager.buildPolicyDocument(policies);
    try {
      await this.iamClient.send(
        new PutRolePolicyCommand({
          RoleName: roleName,
          PolicyName: INLINE_POLICY_NAME,
          PolicyDocument: JSON.stringify(policyDocument),
        }),
      );
    } catch (error: unknown) {
      const err = error as Error;
      const hint = /^AccessDenied/.test(err.name)
        ? await this.missingBoundaryHint(roleName, boundaryArn)
        : "";
      throw new PermissionError(
        `Failed to attach policy to role ${roleName}: ${err.message}${hint}`,
        err,
      );
    }
  }

  /**
   * Tags an existing vended IAM role. Guarded to role names starting with
   * a known vended prefix (citadel-agent-/citadel-ds-/citadel-int-/citadel-eval-).
   * Swallows NoSuchEntityException (role may have been deleted externally).
   */
  async tagExistingRole(
    roleName: string,
    tags: Record<string, string>,
  ): Promise<void> {
    if (!VENDED_PREFIXES.some((p) => roleName.startsWith(p))) {
      throw new PermissionError(
        `tagExistingRole: refusing to tag role "${roleName}" — name does not ` +
          `start with a vended prefix (${VENDED_PREFIXES.join(", ")})`,
      );
    }

    const iamTags: { Key: string; Value: string }[] = [];
    for (const [key, value] of Object.entries(tags)) {
      const entry = sanitiseTagEntry(key, value);
      if (entry) {
        iamTags.push(entry);
      } else {
        console.warn(
          `tagExistingRole: dropped tag with invalid characters: key=${key}`,
        );
      }
    }

    if (iamTags.length === 0) return;

    // Cap at IAM limit
    if (iamTags.length > IAM_TAG_LIMIT) {
      console.warn(
        `tagExistingRole: tag count (${iamTags.length}) exceeds IAM limit (${IAM_TAG_LIMIT}), truncating`,
      );
    }
    const finalTags = iamTags.slice(0, IAM_TAG_LIMIT);

    try {
      await this.iamClient.send(
        new TagRoleCommand({
          RoleName: roleName,
          Tags: finalTags,
        }),
      );
    } catch (error: unknown) {
      const err = error as Error;
      if (err.name === "NoSuchEntityException") {
        console.warn(
          `tagExistingRole: role ${roleName} does not exist, skipping`,
        );
        return;
      }
      throw new PermissionError(
        `Failed to tag IAM role ${roleName}: ${err.message}`,
        err,
      );
    }
  }

  /**
   * Assumes the scoped role for `resourceId`.
   *
   * `sessionPolicy` (CIT-723) is an inline IAM policy document, already
   * serialised, passed as the `Policy` of the FINAL AssumeRole only; the
   * cross-account first hop never carries it. A document over the STS limit of
   * 2,048 characters is refused with a PermissionError before any STS call.
   * Callers that pass none get the call they always got.
   */
  async assumeScopedRole(
    resourceId: string,
    accountId: string,
    scopeOrCrossAccountArn?: PolicyScope | string,
    crossAccountRoleArn?: string,
    externalId?: string,
    trust?: AssumeTrustContext,
    sessionPolicy?: string,
  ): Promise<ScopedCredentials> {
    // CIT-723: refuse an over-size session policy before any STS call, so the
    // role is never assumed without the policy the caller asked for.
    if (sessionPolicy !== undefined) {
      const refusal = sessionPolicyRefusal(sessionPolicy);
      if (refusal) {
        throw new PermissionError(refusal);
      }
    }

    // Backward compat: if 3rd arg looks like an ARN, treat it as crossAccountRoleArn
    let scope: PolicyScope = "datastore";
    let crossArn = crossAccountRoleArn;
    if (scopeOrCrossAccountArn) {
      if (PolicyManager.isScope(scopeOrCrossAccountArn)) {
        scope = scopeOrCrossAccountArn;
      } else {
        crossArn = scopeOrCrossAccountArn;
      }
    }

    const roleName = PolicyManager.getRoleName(resourceId, scope);
    const roleArn = `arn:aws:iam::${accountId}:role/${roleName}`;

    let stsClient = this.stsClient;

    // Reject before any STS call. Hop 1 is made by the platform identity; hop 2
    // by whichever identity hop 1 produced (the customer account's role when
    // crossArn is set, otherwise the platform identity).
    const platformAccount = await this.getCallerAccountId();
    if (crossArn) {
      PolicyManager.requireExternalIdIfCrossAccount(
        platformAccount,
        crossArn,
        externalId,
      );
    }
    PolicyManager.requireExternalIdIfCrossAccount(
      crossArn ? PolicyManager.accountOfRoleArn(crossArn) : platformAccount,
      roleArn,
      externalId,
    );

    // CIT-573: show the customer role safe to assume (its trust policy needs an
    // sts:ExternalId condition equal to the id presented and must not trust the
    // platform account root) before any STS call. Only hop 1 is Citadel's to
    // judge: hop 2 is the customer's own role assuming the role in their
    // account. The guard skips a same-account target by itself.
    if (crossArn) {
      await this.trustGuard(
        {
          hop:
            trust?.hop ??
            (scope === "datastore" ? "datastore" : "import-invoke"),
          org: trust?.org,
          analysisRoleArn: trust?.analysisRoleArn,
        },
        crossArn,
        externalId,
      );
    }

    if (crossArn) {
      const crossAccountCreds = await this.retryWithBackoff(
        async () => {
          const result = await this.stsClient.send(
            new AssumeRoleCommand({
              RoleArn: crossArn,
              RoleSessionName: `citadel-cross-${resourceId}`,
              ...(externalId ? { ExternalId: externalId } : {}),
            }),
          );
          return result.Credentials!;
        },
        3,
        1000,
      );

      stsClient = new STSClient({
        credentials: {
          accessKeyId: crossAccountCreds.AccessKeyId!,
          secretAccessKey: crossAccountCreds.SecretAccessKey!,
          sessionToken: crossAccountCreds.SessionToken!,
        },
      });
    }

    const credentials = await this.retryWithBackoff(
      async () => {
        const result = await stsClient.send(
          new AssumeRoleCommand({
            RoleArn: roleArn,
            RoleSessionName: `citadel-${scope}-${resourceId}`,
            ...(externalId ? { ExternalId: externalId } : {}),
            // CIT-723: final hop only. Bounds the session to `role ∩ policy`,
            // whatever the role's inline policy holds when the session is used.
            ...(sessionPolicy !== undefined ? { Policy: sessionPolicy } : {}),
          }),
        );
        return result.Credentials!;
      },
      3,
      2000,
    );

    return markScopedCredentials({
      accessKeyId: credentials.AccessKeyId!,
      secretAccessKey: credentials.SecretAccessKey!,
      sessionToken: credentials.SessionToken!,
      expiresAt: credentials.Expiration
        ? credentials.Expiration.toISOString()
        : undefined,
    });
  }

  async deleteRole(
    resourceId: string,
    scope: PolicyScope = "datastore",
  ): Promise<void> {
    const roleName = PolicyManager.getRoleName(
      resourceId,
      typeof scope === "string" && PolicyManager.isScope(scope)
        ? scope
        : "datastore",
    );

    try {
      await this.iamClient.send(
        new DeleteRolePolicyCommand({
          RoleName: roleName,
          PolicyName: INLINE_POLICY_NAME,
        }),
      );
    } catch (error: unknown) {
      const err = error as Error;
      if (err.name !== "NoSuchEntityException") {
        throw new PermissionError(
          `Failed to delete policy from role ${roleName}: ${err.message}`,
          err,
        );
      }
    }

    try {
      await this.iamClient.send(new DeleteRoleCommand({ RoleName: roleName }));
    } catch (error: unknown) {
      const err = error as Error;
      if (err.name !== "NoSuchEntityException") {
        throw new PermissionError(
          `Failed to delete IAM role ${roleName}: ${err.message}`,
          err,
        );
      }
    }
  }

  private getLambdaRoleArn(callerArn: string): string {
    const match = callerArn.match(/arn:aws:sts::(\d+):assumed-role\/([^/]+)/);
    if (match) {
      return `arn:aws:iam::${match[1]}:role/${match[2]}`;
    }
    return callerArn;
  }

  async retryWithBackoff<T>(
    fn: () => Promise<T>,
    maxRetries: number,
    baseDelayMs: number,
  ): Promise<T> {
    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (error: unknown) {
        lastError = error as Error;
        if (attempt < maxRetries) {
          const delay = baseDelayMs * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    }
    throw lastError;
  }

  static buildPolicyDocument(
    policies: PolicyStatement[],
  ): Record<string, unknown> {
    return {
      Version: "2012-10-17",
      Statement: policies.map((p) => ({
        Effect: "Allow",
        Action: p.actions,
        Resource: p.resources,
        ...(p.condition ? { Condition: p.condition } : {}),
      })),
    };
  }

  static getRoleName(
    resourceId: string,
    scope: PolicyScope = "datastore",
  ): string {
    return `${SCOPE_PREFIXES[scope]}${resourceId}`;
  }
}
