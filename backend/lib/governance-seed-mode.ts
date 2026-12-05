import type { Construct } from "constructs";
import { isProductionLikeEnvironment } from "./environment-class";

/**
 * Per-environment governance defaults (CIT-562).
 *
 * A fresh deployment used to seed `/citadel/governance/enforce/<env>` as
 * `permissive` and leave `APPROVAL_GATE_ENABLED` off, so in every environment
 * the platform evaluated governance, wrote findings and never blocked. That is
 * right for dev and wrong for a production-like environment, where the first
 * deploy must already hold the line.
 *
 *   - dev, test and any other name: seed `permissive`, approval gate off.
 *     Unchanged.
 *   - production-like (staging, stage, preprod, prod*, prd*): seed `shadow`,
 *     approval gate on. `shadow` evaluates, records the would-block evidence
 *     and blocks nothing yet; the operator flips to `strict` with
 *     `setGovernanceMode` after the WouldBlock soak (docs/GOVERNANCE_ROLLOUT_RUNBOOK.md,
 *     "Go-live checklist for a production-like environment").
 *
 * The seed is only the value a new environment starts with. The parameter is a
 * create-only seed (CIT-558, lib/create-only-ssm-seed.ts): a redeploy never
 * rewrites an existing value, so an operator's `strict` survives it.
 *
 * Overrides, environment variable first, then CDK context:
 *
 *   GOVERNANCE_SEED_MODE   / -c governanceSeedMode   permissive | shadow | strict
 *   GOVERNANCE_PERMISSIVE_ACK_UNTIL / -c governancePermissiveAckUntil   ISO date
 *
 * A production-like environment refuses to synth when:
 *   - the seed is `strict`: production reaches `strict` through `shadow` (the
 *     same rule `setGovernanceMode` enforces for `prod*`), because strict
 *     without a soak blocks on evidence nobody has looked at;
 *   - the seed is `permissive` and no acknowledgement is set, or the
 *     acknowledgement has passed. The acknowledgement is an ISO date; a
 *     date-only value holds through the end of that UTC day. It is the
 *     deliberate, dated opt-out, in the style of `EXTERNAL_ID_LEGACY_CUTOFF`
 *     (lib/external-id-cutoff.ts): it expires, so the choice is revisited.
 */

export type GovernanceSeedMode = "permissive" | "shadow" | "strict";

export const GOVERNANCE_SEED_MODE_ENV = "GOVERNANCE_SEED_MODE";
export const GOVERNANCE_PERMISSIVE_ACK_ENV = "GOVERNANCE_PERMISSIVE_ACK_UNTIL";

const SEED_MODES: readonly GovernanceSeedMode[] = [
  "permissive",
  "shadow",
  "strict",
];

/**
 * Environments that block by default: the shared production-like set
 * (`environment-class.ts`), the same one alarm delivery and the alarm
 * thresholds use. `staging`, `stage`, `preprod`, `prod`, `production`,
 * `prd` and `prod-eu` are governed; `dev`, `test` and `devprod` are not. A
 * name that only starts like a production name (`product-demo`) throws
 * rather than guessing; set `ENVIRONMENT_CLASS=production|development`.
 */
export function isGovernedByDefaultEnvironment(environment: string): boolean {
  return isProductionLikeEnvironment(environment);
}

/** Default for `APPROVAL_GATE_ENABLED` (a string, as the stack consumes it). */
export function defaultApprovalGateEnabled(
  environment: string,
): "true" | "false" {
  return isGovernedByDefaultEnvironment(environment) ? "true" : "false";
}

function setting(scope: Construct, envName: string, contextKey: string) {
  const fromEnv = process.env[envName];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const fromContext = scope.node.tryGetContext(contextKey);
  if (fromContext === undefined || fromContext === null || fromContext === "")
    return undefined;
  return String(fromContext);
}

const ISO_DATE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/**
 * Parse the acknowledgement into the instant it stops holding, or null when
 * `raw` is not an ISO date. A date-only value holds through the end of its UTC
 * day.
 */
function acknowledgementDeadline(raw: string): number | null {
  const match = ISO_DATE.exec(raw);
  if (!match) return null;
  const [, y, m, d] = match;
  const year = Number(y);
  const month = Number(m);
  const day = Number(d);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    return null;
  }
  const isDateOnly = raw.length === 10;
  const parsed = isDateOnly ? calendar.getTime() : Date.parse(raw);
  if (Number.isNaN(parsed)) return null;
  return isDateOnly ? parsed + 24 * 60 * 60 * 1000 - 1 : parsed;
}

/**
 * Resolve the value `GovernanceEnforceParam` is seeded with, or throw with the
 * remediation when a production-like environment asks for something it must
 * not have. `now` is a parameter so tests do not depend on the clock.
 */
export function resolveGovernanceSeedMode(
  scope: Construct,
  environment: string,
  now: Date = new Date(),
): GovernanceSeedMode {
  const governed = isGovernedByDefaultEnvironment(environment);
  const requested = setting(
    scope,
    GOVERNANCE_SEED_MODE_ENV,
    "governanceSeedMode",
  );

  if (requested === undefined) {
    return governed ? "shadow" : "permissive";
  }
  if (!SEED_MODES.includes(requested as GovernanceSeedMode)) {
    throw new Error(
      `Invalid ${GOVERNANCE_SEED_MODE_ENV} "${requested}": must be one of ${SEED_MODES.join(", ")}.`,
    );
  }
  const mode = requested as GovernanceSeedMode;
  if (!governed) return mode;

  if (mode === "strict") {
    throw new Error(
      `${GOVERNANCE_SEED_MODE_ENV}=strict is not allowed for environment "${environment}": ` +
        "a production-like environment seeds shadow, records would-block evidence during the soak, " +
        "then moves to strict with the setGovernanceMode mutation (docs/GOVERNANCE_ROLLOUT_RUNBOOK.md).",
    );
  }
  if (mode === "shadow") return mode;

  // permissive on a production-like environment: only with a live, dated
  // acknowledgement.
  const ack = setting(
    scope,
    GOVERNANCE_PERMISSIVE_ACK_ENV,
    "governancePermissiveAckUntil",
  );
  const remediation =
    `Set ${GOVERNANCE_PERMISSIVE_ACK_ENV} (or -c governancePermissiveAckUntil) to a future ISO date, ` +
    `e.g. 2027-03-01, to seed permissive for "${environment}" until then, ` +
    `or unset ${GOVERNANCE_SEED_MODE_ENV} to seed shadow.`;
  if (ack === undefined) {
    throw new Error(
      `${GOVERNANCE_SEED_MODE_ENV}=permissive for production-like environment "${environment}" ` +
        `needs a dated acknowledgement: ${GOVERNANCE_PERMISSIVE_ACK_ENV} is not set. ${remediation}`,
    );
  }
  const deadline = acknowledgementDeadline(ack);
  if (deadline === null) {
    throw new Error(
      `${GOVERNANCE_PERMISSIVE_ACK_ENV} "${ack}" is not an ISO date (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ). ${remediation}`,
    );
  }
  if (deadline < now.getTime()) {
    throw new Error(
      `${GOVERNANCE_PERMISSIVE_ACK_ENV} "${ack}" has expired (now ${now.toISOString()}). ${remediation}`,
    );
  }
  return mode;
}
