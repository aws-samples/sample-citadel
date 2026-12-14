/**
 * The `citadel-imp-<id>` invoke role of a same-account imported agent (CIT-218).
 *
 * An admin may import an AgentCore runtime, Lambda function or Bedrock agent
 * that lives in the platform account. Such a record carries a server-stamped
 * platform-target approval bound to exactly its target (see
 * `import-invoke-identity.ts`). Before this module the import resolver held
 * account-wide invoke grants, so that approval was only a check in code: the
 * Lambda's own identity could invoke every function, runtime and agent alias
 * of the account.
 *
 * Now each such record gets its own role, minted when the record is written.
 * The role trusts the Lambdas that invoke imports and holds one statement:
 * the single invoke action for the protocol, on the one target the approval
 * names. The target ARN is rebuilt from its parsed parts, so the string in the
 * policy is never the caller's raw input, and a wildcard or a target of
 * another account or partition gets no role. The role sits under the import
 * permissions boundary, which allows only these three invoke actions in this
 * account and denies every resource tagged Project=Citadel.
 *
 * The callers assume the role and hand the credentials to the adapter, which
 * reads that as vended credentials. Nothing here widens what an agent role,
 * integration role or datastore role can do.
 */
import { randomUUID } from "crypto";
import type { PolicyStatement } from "../adapters/base";
import type { InvokeCredentials } from "../adapters/agent-source/invoke-support";
import type { AgentInvocationBlock } from "../services/registry-service";
import {
  hasValidPlatformTargetApproval,
  isImportInvokeProtocol,
  parseAgentCoreRuntimeArn,
  parseBedrockAgentHandle,
  parseLambdaFunctionArn,
} from "./import-invoke-identity";
import type { PolicyManager } from "./policy-manager";

/** Where the platform runs: the account and the deployment region. */
export interface ImportRoleContext {
  readonly accountId: string;
  readonly region: string;
  /**
   * Roles besides the minting Lambda that assume the role (the message
   * handler). Each must be an IAM role ARN of this account; PolicyManager
   * refuses any other principal.
   */
  readonly trustedPrincipals?: readonly string[];
  /**
   * The role that stands in the trust policy as the minting principal, in place
   * of the caller's own role. For the operator script, so the operator who runs
   * it never ends up in the trust of a role the platform's Lambdas assume.
   */
  readonly trustedCallerRoleArn?: string;
}

/** What identifies one record's role. */
export interface ImportInvokeRoleInput {
  readonly roleId: string;
  readonly orgId: string;
  readonly invocation: AgentInvocationBlock;
}

/** Env var that lists the extra roles trusted by every minted role. */
export const IMPORT_INVOKE_TRUSTED_ROLES_ENV =
  "IMPORT_INVOKE_TRUSTED_ROLE_ARNS";

// `citadel-imp-` is 12 characters and the STS session name `citadel-import-`
// is 15; STS allows 64, so an id stays at 48 or fewer characters.
const ROLE_ID = /^[A-Za-z0-9_-]{1,48}$/;
const AWS_REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const RUNTIME_ID = /^[A-Za-z0-9_-]{1,128}$/;
const FUNCTION_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const BEDROCK_ID = /^[A-Za-z0-9]{1,32}$/;
const DEFAULT_REGION = "ap-southeast-2";
/** The alias the Bedrock agent adapter uses for a handle without one. */
const BEDROCK_TEST_ALIAS = "TSTALIASID";

function assertRoleId(roleId: string): void {
  if (typeof roleId !== "string" || !ROLE_ID.test(roleId)) {
    throw new Error(
      "Refusing an import role id that is not a plain identifier",
    );
  }
}

/** The account and region this Lambda runs in, or undefined when unknown. */
export function importRoleContextFromEnv(
  env: Record<string, string | undefined> = process.env,
): ImportRoleContext | undefined {
  const accountId = env.ACCOUNT_ID?.trim();
  if (!accountId || !/^\d{12}$/.test(accountId)) return undefined;
  const trusted = (env[IMPORT_INVOKE_TRUSTED_ROLES_ENV] ?? "")
    .split(",")
    .map((arn) => arn.trim())
    .filter((arn) => arn !== "");
  return {
    accountId,
    region: env.AWS_REGION?.trim() || DEFAULT_REGION,
    trustedPrincipals: trusted,
  };
}

/**
 * True when the record may invoke its target with the platform account's own
 * identity: one of the three AWS-native protocols, with a valid server-stamped
 * approval for exactly this target in the platform account. Only such a record
 * gets a role, and only such a record is invoked through one.
 */
export function usesPlatformInvokeRole(
  invocation: AgentInvocationBlock | undefined,
  ctx: Pick<ImportRoleContext, "accountId">,
): boolean {
  return (
    invocation !== undefined &&
    isImportInvokeProtocol(invocation.protocol) &&
    hasValidPlatformTargetApproval(invocation, ctx.accountId)
  );
}

/**
 * The one statement of the role: the invoke action on the approved target,
 * rebuilt from the parsed ARN. `undefined` when the record gets no role (not a
 * platform-approved target) or when its target is not one concrete resource of
 * this account in the `aws` partition.
 */
export function computeImportInvokePolicies(
  invocation: AgentInvocationBlock,
  ctx: ImportRoleContext,
): PolicyStatement[] | undefined {
  if (!usesPlatformInvokeRole(invocation, ctx)) return undefined;
  switch (invocation.protocol) {
    case "AGENTCORE_RUNTIME": {
      const arn = parseAgentCoreRuntimeArn(invocation.target);
      if (
        !arn ||
        arn.partition !== "aws" ||
        arn.account !== ctx.accountId ||
        !AWS_REGION.test(arn.region) ||
        !RUNTIME_ID.test(arn.runtimeId)
      ) {
        return undefined;
      }
      const runtime = `arn:aws:bedrock-agentcore:${arn.region}:${arn.account}:runtime/${arn.runtimeId}`;
      return [
        {
          actions: ["bedrock-agentcore:InvokeAgentRuntime"],
          // The adapter invokes the DEFAULT endpoint, which IAM names as a
          // sub-resource of the runtime.
          resources: [runtime, `${runtime}/runtime-endpoint/*`],
        },
      ];
    }
    case "LAMBDA_INVOKE": {
      const arn = parseLambdaFunctionArn(invocation.target);
      if (
        !arn ||
        arn.partition !== "aws" ||
        arn.account !== ctx.accountId ||
        !AWS_REGION.test(arn.region) ||
        !FUNCTION_NAME.test(arn.functionName)
      ) {
        return undefined;
      }
      const fn = `arn:aws:lambda:${arn.region}:${arn.account}:function:${arn.functionName}`;
      // A version or alias of the same function is the same target.
      return [
        {
          actions: ["lambda:InvokeFunction"],
          resources: [fn, `${fn}:*`],
        },
      ];
    }
    case "BEDROCK_AGENT": {
      const handle = parseBedrockAgentHandle(invocation.target);
      if (!handle || !BEDROCK_ID.test(handle.agentId)) return undefined;
      const aliasId = handle.aliasId ?? BEDROCK_TEST_ALIAS;
      if (!BEDROCK_ID.test(aliasId)) return undefined;
      // The adapter's client region: the record's, else the deployment's.
      const claimed =
        typeof invocation.region === "string" ? invocation.region.trim() : "";
      const region = claimed || ctx.region;
      if (!AWS_REGION.test(region)) return undefined;
      return [
        {
          actions: ["bedrock:InvokeAgent"],
          resources: [
            `arn:aws:bedrock:${region}:${ctx.accountId}:agent-alias/${handle.agentId}/${aliasId}`,
          ],
        },
      ];
    }
    default:
      return undefined;
  }
}

/**
 * Create (or update) the role of a record. Returns `false`, with no IAM call,
 * when the record is not a platform-approved same-account target. Throws when
 * IAM refuses, so an import that cannot get its role does not succeed.
 */
export async function mintImportInvokeRole(
  policyManager: Pick<PolicyManager, "ensureRole">,
  input: ImportInvokeRoleInput,
  ctx: ImportRoleContext,
): Promise<boolean> {
  assertRoleId(input.roleId);
  const policies = computeImportInvokePolicies(input.invocation, ctx);
  if (!policies) return false;
  if (typeof input.orgId !== "string" || input.orgId.length === 0) {
    throw new Error("Refusing to mint an import role without an organisation");
  }
  await policyManager.ensureRole(
    input.roleId,
    policies,
    ctx.accountId,
    "import",
    undefined,
    ctx.trustedPrincipals ? [...ctx.trustedPrincipals] : undefined,
    undefined,
    { orgId: input.orgId, agentId: input.roleId },
    ctx.trustedCallerRoleArn
      ? { trustedCallerRoleArn: ctx.trustedCallerRoleArn }
      : undefined,
  );
  return true;
}

/** Delete the role of a record. A role that is already gone is success. */
export async function removeImportInvokeRole(
  policyManager: Pick<PolicyManager, "deleteRole">,
  roleId: string,
): Promise<void> {
  assertRoleId(roleId);
  await policyManager.deleteRole(roleId, "import");
}

/**
 * Make the role match the record's current invocation: mint it for a
 * platform-approved target, remove it for anything else (a replace that moved
 * the record to a cross-account role). Safe to repeat. Returns whether a role
 * now exists.
 */
export async function syncImportInvokeRole(
  policyManager: Pick<PolicyManager, "ensureRole" | "deleteRole">,
  input: ImportInvokeRoleInput,
  ctx: ImportRoleContext,
): Promise<boolean> {
  const minted = await mintImportInvokeRole(policyManager, input, ctx);
  if (!minted) {
    await removeImportInvokeRole(policyManager, input.roleId);
  }
  return minted;
}

/**
 * Assume the record's role and return the credentials in the shape the adapters
 * take. Throws rather than hand back nothing: a caller must never fall back to
 * its own identity for an approved platform target.
 */
export async function vendImportInvokeCredentials(
  policyManager: Pick<PolicyManager, "assumeScopedRole">,
  roleId: string,
  ctx: Pick<ImportRoleContext, "accountId">,
): Promise<InvokeCredentials> {
  assertRoleId(roleId);
  const creds = await policyManager.assumeScopedRole(
    roleId,
    ctx.accountId,
    "import",
  );
  if (
    typeof creds.accessKeyId !== "string" ||
    typeof creds.secretAccessKey !== "string" ||
    typeof creds.sessionToken !== "string"
  ) {
    throw new Error("Import invoke role assume produced no usable credentials");
  }
  return {
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    sessionToken: creds.sessionToken,
    ...(typeof creds.expiresAt === "string"
      ? { expiration: new Date(creds.expiresAt) }
      : {}),
  };
}

/**
 * Run `fn` with the credentials of a short-lived role for a candidate that has
 * no record yet (the pre-import test-invoke and probe). The role is minted
 * under a fresh `t-<uuid>` id, assumed, and deleted when `fn` returns or
 * throws, so no test leaves a role behind. Throws, with no IAM call, when the
 * candidate is not a platform-approved target.
 */
export async function withEphemeralImportInvokeCredentials<T>(
  policyManager: Pick<
    PolicyManager,
    "ensureRole" | "deleteRole" | "assumeScopedRole"
  >,
  input: Omit<ImportInvokeRoleInput, "roleId">,
  ctx: ImportRoleContext,
  fn: (credentials: InvokeCredentials) => Promise<T>,
): Promise<T> {
  // Refused before any IAM call when the candidate gets no role.
  if (!computeImportInvokePolicies(input.invocation, ctx)) {
    throw new Error(
      "Refusing a test invoke under the platform identity: the target is not an approved platform-account target",
    );
  }
  const roleId = `t-${randomUUID()}`;
  try {
    await mintImportInvokeRole(policyManager, { ...input, roleId }, ctx);
    const credentials = await vendImportInvokeCredentials(
      policyManager,
      roleId,
      ctx,
    );
    return await fn(credentials);
  } finally {
    try {
      await removeImportInvokeRole(policyManager, roleId);
    } catch (error) {
      // The role is pinned to one target under the boundary and its name holds
      // a random id, so a failed delete leaves a bounded, unused role; the
      // invoke result must not be lost to it.
      console.error(
        JSON.stringify({
          level: "error",
          msg: "import-invoke-role: could not delete the test role",
          roleId,
          error: error instanceof Error ? error.name : "unknown",
        }),
      );
    }
  }
}
