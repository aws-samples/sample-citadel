/**
 * assertLiveAuthority: the staged live-membership gate for privileged
 * resolvers (CIT-463). Runs utils/live-authz-core.ts's check and applies the
 * mode from the `LIVE_MEMBERSHIP_PARAMETER` SSM parameter:
 *   - permissive: no check, no read.
 *   - shadow: a denial is logged (`live_authz_denied`) and counted
 *     (`LiveAuthzDenied`, namespace Citadel/Authz) but the call proceeds.
 *   - strict: the same, then the call is refused.
 * Pass `{ mode: "strict" }` to bypass the parameter.
 *
 * Imports the read-only check (live-authz-read.ts), not live-authz-core.ts:
 * the shared tenancy primitives reach this file (live-authz-event.ts), and
 * the watermark writer in the core must stay out of their closure.
 */
import { checkLiveAuthority, LiveAuthzReason } from "./live-authz-read";
import {
  getLiveMembershipMode,
  LiveMembershipMode,
} from "./live-membership-mode";
import { emitMetrics } from "./emf";

export class LiveAuthorityError extends Error {
  constructor(
    message = "Access denied: your session is out of date. Sign in again.",
  ) {
    super(message);
    this.name = "LiveAuthorityError";
  }
}

export interface AssertLiveAuthorityOptions {
  /** Overrides the SSM mode. */
  mode?: LiveMembershipMode;
}

function fieldOf(event: unknown): string {
  const field = (event as { info?: { fieldName?: unknown } } | undefined)?.info
    ?.fieldName;
  return typeof field === "string" && field ? field : "unknown";
}

function subOf(event: unknown): string | undefined {
  const identity = (event as { identity?: Record<string, unknown> } | undefined)
    ?.identity;
  const sub =
    identity?.sub ?? (identity?.claims as Record<string, unknown>)?.sub;
  return typeof sub === "string" ? sub : undefined;
}

export async function assertLiveAuthority(
  event: unknown,
  options: AssertLiveAuthorityOptions = {},
): Promise<void> {
  const mode = options.mode ?? (await getLiveMembershipMode());
  if (mode === "permissive") return;

  let reason: LiveAuthzReason | null = null;
  try {
    const decision = await checkLiveAuthority(event);
    if (!decision.allowed) reason = decision.reason;
  } catch (err) {
    console.error("live-authz: check threw", err);
    reason = "liveauthz_lookup_failed";
  }
  if (!reason) return;

  console.warn(
    JSON.stringify({
      event: "live_authz_denied",
      field: fieldOf(event),
      sub: subOf(event),
      reason,
      mode,
    }),
  );
  emitMetrics({
    namespace: "Citadel/Authz",
    metrics: [{ name: "LiveAuthzDenied", value: 1, unit: "Count" }],
    dimensions: { Reason: reason, Mode: mode },
  });

  if (mode === "strict") throw new LiveAuthorityError();
}
