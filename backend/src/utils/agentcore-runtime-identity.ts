/**
 * AGENTCORE_RUNTIME view of the import invoke-identity rule (CIT-477).
 *
 * The rule itself, shared with LAMBDA_INVOKE and BEDROCK_AGENT since CIT-487,
 * lives in `import-invoke-identity.ts`; read its module doc for the import and
 * invoke rules, the approval marker and the legacy window. This file keeps the
 * AgentCore-named entry points so their callers and tests are unchanged.
 */
import type { AgentInvocationBlock } from "../services/registry-service";
import {
  IMPORT_IDENTITY_METRIC_NAMESPACE,
  IMPORT_LEGACY_PLATFORM_INVOKE_METRIC,
  authorizeImportInvoke,
  evaluateImportInvokeIdentity,
} from "./import-invoke-identity";
import type {
  ImportInvokeIdentity,
  ImportInvokeIdentityResult,
} from "./import-invoke-identity";

export {
  AGENTCORE_LEGACY_CUTOFF_ENV,
  AgentCoreRuntimeIdentityError,
  hasValidPlatformTargetApproval,
  parseAgentCoreRuntimeArn,
  stampPlatformTargetApproval,
} from "./import-invoke-identity";
export type { ParsedAgentCoreRuntimeArn } from "./import-invoke-identity";

export const AGENTCORE_IDENTITY_METRIC_NAMESPACE =
  IMPORT_IDENTITY_METRIC_NAMESPACE;
export const AGENTCORE_LEGACY_PLATFORM_INVOKE_METRIC =
  IMPORT_LEGACY_PLATFORM_INVOKE_METRIC;

export interface AgentCoreImportPolicyInput {
  /** The effective invocation block: its target and invoke role. */
  invocation: { target: unknown; roleArn?: string };
  isAdmin: boolean;
  /** The platform's own account (`process.env.ACCOUNT_ID`). */
  platformAccountId: string | undefined;
  deploymentRegion: string;
}

export type AgentCoreImportPolicyResult = ImportInvokeIdentityResult;

/** Import-time identity rules for an AgentCore runtime. Pure. */
export function evaluateAgentCoreRuntimeImport(
  input: AgentCoreImportPolicyInput,
): AgentCoreImportPolicyResult {
  return evaluateImportInvokeIdentity({
    ...input,
    protocol: "AGENTCORE_RUNTIME",
  });
}

export type AgentCoreInvokeIdentity = ImportInvokeIdentity;

/** Decide which identity an AGENTCORE_RUNTIME invoke runs as, or throw. */
export function authorizeAgentCoreRuntimeInvoke(args: {
  invocation: AgentInvocationBlock;
  hasVendedCredentials: boolean;
  platformAccountId: string | undefined;
  now?: number;
}): AgentCoreInvokeIdentity {
  return authorizeImportInvoke({ ...args, protocol: "AGENTCORE_RUNTIME" });
}
