/**
 * Governance gate for IMPORTED agents, shared by the two places that make an
 * imported agent usable: the APPROVED (activation) transition in
 * agent-config-resolver, and dispatch in agent-message-handler (CIT-579).
 *
 * {@link evaluateImportActivationGate} is the single decision: is this record
 * an imported, not-yet-attested one, and does the enforcement mode block it?
 * Activation keeps its own telemetry (an EventBridge event) around that
 * decision. Dispatch adds the record-status check and its own metric in
 * {@link assertImportedAgentDispatchable}. This module deliberately imports no
 * event publisher or logger, so the message handler does not take on an event
 * bus dependency it has no permissions for.
 */

import type { RegistryService } from "../services/registry-service";
import { RegistryRecordStatusValues } from "../services/registry-service";
import {
  getGovernanceEnforce,
  resolveEnforcementModeForOrgName,
} from "./governance-flag";

/** Outcome of {@link evaluateImportActivationGate}. */
export type ImportActivationGateDecision =
  | { applies: false }
  | {
      applies: true;
      /** True only under strict: the caller must refuse. */
      blocked: boolean;
      /** The enforcement mode that produced the decision. */
      mode: string;
      /** The attestation status that triggered the gate (never 'attested'). */
      attestationStatus: string;
    };

/**
 * Decide the governance activation gate for a Registry record.
 *
 * Triggers when the record is imported (its customMetadata carries a
 * `governanceAttestation` block, stamped by the import resolver; non-imported
 * agents never have one) AND the attestation is not yet 'attested'. Otherwise
 * returns `{ applies: false }` WITHOUT reading the governance flag, so every
 * non-imported or already-attested record behaves exactly as it did before the
 * gate existed.
 *
 * The mode is the deployment mode, tightened by the record's organisation
 * override when `orgId` is given (an org read failure yields the deployment
 * mode). `getGovernanceEnforce` fails open to 'shadow' internally and never
 * throws, so a flag outage cannot newly block anything: only a configured
 * 'strict' blocks.
 */
export async function evaluateImportActivationGate(
  registryService: RegistryService,
  customDescriptorContent: string | undefined,
  orgId?: string,
): Promise<ImportActivationGateDecision> {
  const meta = registryService.deserializeCustomMetadata<{
    governanceAttestation?: { status: "pending" | "attested" };
  }>(customDescriptorContent ?? null, { governanceAttestation: undefined });

  const attestation = meta.governanceAttestation;
  if (!attestation || attestation.status === "attested") {
    return { applies: false };
  }

  const gateEnv = process.env.ENVIRONMENT || "unknown";
  const mode = orgId
    ? await resolveEnforcementModeForOrgName(orgId, gateEnv)
    : await getGovernanceEnforce(gateEnv);
  return {
    applies: true,
    blocked: mode === "strict",
    mode,
    attestationStatus: attestation.status,
  };
}

/** Why {@link assertImportedAgentDispatchable} refused a dispatch. */
export type ImportDispatchRefusalReason =
  "not_approved" | "attestation_pending";

/**
 * Thrown when an imported agent may not be invoked. `message` is written for
 * the end user (it is stored as the agent's reply); it names the agent and the
 * state to fix, never a credential or a tenant identifier.
 */
export class ImportedAgentNotDispatchableError extends Error {
  readonly reason: ImportDispatchRefusalReason;
  readonly agentId: string;
  readonly recordStatus: string | undefined;
  constructor(
    reason: ImportDispatchRefusalReason,
    agentId: string,
    recordStatus: string | undefined,
  ) {
    super(
      reason === "not_approved"
        ? `Imported agent ${agentId} cannot be invoked: its registry record is not approved ` +
            `(status: ${recordStatus ?? "unknown"}). Activate and approve the agent first.`
        : `Imported agent ${agentId} cannot be invoked: its governance attestation is pending. ` +
            `Attest the agent's trust path first (activation gate).`,
    );
    this.name = "ImportedAgentNotDispatchableError";
    this.reason = reason;
    this.agentId = agentId;
    this.recordStatus = recordStatus;
  }
}

/** What a passing {@link assertImportedAgentDispatchable} saw. */
export interface ImportDispatchGateResult {
  /**
   * True when the activation gate WOULD have refused (attestation pending) but
   * the mode is shadow or permissive, so dispatch proceeds. The caller emits
   * the rollout metric.
   */
  wouldBlock: boolean;
  mode?: string;
  attestationStatus?: string;
}

/**
 * Dispatch-time gate for an IMPORTED agent (CIT-579, finding f77229cd).
 *
 * Activation checks approval and attestation once, when the record moves to
 * APPROVED. Dispatch did not check them at all, so a DRAFT or unattested
 * import could be invoked by anyone in the organisation, which is the bypass
 * the activation gate exists to prevent. Two checks, in this order:
 *
 *  1. The record must be APPROVED. A DRAFT, PENDING_APPROVAL, REJECTED or
 *     DEPRECATED record, or one with no status, is refused in every
 *     enforcement mode: the registry lifecycle is not a progressive-rollout
 *     control, and an unapproved agent has no business being called.
 *  2. The activation gate ({@link evaluateImportActivationGate}) is applied to
 *     the record's attestation, so the enforcement mode decides exactly as it
 *     does at activation: strict refuses a pending attestation; shadow and
 *     permissive proceed and report `wouldBlock`.
 *
 * Call this only for a record that carries an `invocation` block (an imported
 * agent); it does not decide whether a record is imported.
 *
 * @throws ImportedAgentNotDispatchableError when dispatch must be refused.
 */
export async function assertImportedAgentDispatchable(args: {
  registryService: RegistryService;
  agentId: string;
  recordStatus: string | undefined;
  customDescriptorContent: string | undefined;
  orgId?: string;
}): Promise<ImportDispatchGateResult> {
  const { registryService, agentId, recordStatus, customDescriptorContent } =
    args;
  if (recordStatus !== RegistryRecordStatusValues.APPROVED) {
    throw new ImportedAgentNotDispatchableError(
      "not_approved",
      agentId,
      recordStatus,
    );
  }
  const decision = await evaluateImportActivationGate(
    registryService,
    customDescriptorContent,
    args.orgId,
  );
  if (!decision.applies) {
    return { wouldBlock: false };
  }
  if (decision.blocked) {
    throw new ImportedAgentNotDispatchableError(
      "attestation_pending",
      agentId,
      recordStatus,
    );
  }
  return {
    wouldBlock: true,
    mode: decision.mode,
    attestationStatus: decision.attestationStatus,
  };
}
