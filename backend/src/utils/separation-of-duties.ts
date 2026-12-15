/**
 * Separation of duties for approvals (CIT-697, decision 34441a33 option B,
 * staged by consensus option C).
 *
 * The requester of an execution specification may not approve it, and the
 * author of a release (AgentRelease.createdBy) may not approve its promotion
 * under strict governance. CIT-818: for an execution specification the
 * identities that revised it or submitted it count as the requester, because
 * a revise rewrites the content and the creator field stays. The caller
 * passes them as `contributorIds`.
 * `enforceSeparationOfDuties` compares the approver with those identities
 * and acts in the mode of
 * `/citadel/governance/separation-of-duties/<env>`
 * (utils/separation-of-duties-mode.ts):
 *   - permissive, shadow: the approval proceeds. One
 *     `separation_of_duties_would_block` log line and a
 *     `SeparationOfDutiesWouldBlock` count (per Path, and on the dimension-less
 *     series the alarm reads) record what strict would have refused.
 *   - strict: the approval is refused with `SeparationOfDutiesError`, after one
 *     `separation_of_duties_refused` log line and a `SeparationOfDutiesRefused`
 *     count.
 * A different approver, and a resource with no known requester and no
 * contributor, are not touched and read no mode. The check compares identities only: it does not
 * decide who may approve (the permission checks around it do) and offers no
 * break-glass for an organisation with one approver.
 */
import { emitMetrics } from "./emf";
import {
  DIMENSION_SEPARATION_PATH,
  METRIC_NAMESPACE_AUTHZ,
  METRIC_SEPARATION_OF_DUTIES_REFUSED,
  METRIC_SEPARATION_OF_DUTIES_WOULD_BLOCK,
  UNIT_COUNT,
} from "./metrics-constants";
import { getSeparationOfDutiesMode } from "./separation-of-duties-mode";

export type SeparationOfDutiesPath = "execution_spec" | "release_promotion";

const PATH_LABEL: Record<SeparationOfDutiesPath, string> = {
  execution_spec: "an execution specification",
  release_promotion: "a release promotion",
};

const PATH_ROLE: Record<SeparationOfDutiesPath, string> = {
  execution_spec: "requested, revised or submitted",
  release_promotion: "requested",
};

export class SeparationOfDutiesError extends Error {
  constructor(public readonly path: SeparationOfDutiesPath) {
    super(
      `SeparationOfDutiesError: the person who ${PATH_ROLE[path]} ${PATH_LABEL[path]} may not approve it; ask a second approver.`,
    );
    this.name = "SeparationOfDutiesError";
  }
}

export interface SeparationOfDutiesCheck {
  path: SeparationOfDutiesPath;
  /** Who requested the resource; unknown (not a non-empty string) skips the check. */
  requesterId: unknown;
  /**
   * Others who shaped the resource (revisers, the submitter). Each entry that
   * is a non-empty string is compared with the approver like the requester;
   * anything else is ignored.
   */
  contributorIds?: unknown;
  approverId: string;
  /** Logged, never a metric dimension. */
  resourceId: string;
}

export async function enforceSeparationOfDuties(
  check: SeparationOfDutiesCheck,
): Promise<void> {
  const { path, requesterId, contributorIds, approverId, resourceId } = check;
  if (typeof approverId !== "string" || approverId.length === 0) return;
  const involved = [
    requesterId,
    ...(Array.isArray(contributorIds) ? contributorIds : []),
  ];
  if (!involved.some((id) => typeof id === "string" && id === approverId)) {
    return;
  }

  const mode = await getSeparationOfDutiesMode();
  if (mode === "strict") {
    console.warn(
      JSON.stringify({
        event: "separation_of_duties_refused",
        path,
        resourceId,
        userId: approverId,
        mode,
      }),
    );
    emitMetrics({
      namespace: METRIC_NAMESPACE_AUTHZ,
      metrics: [
        {
          name: METRIC_SEPARATION_OF_DUTIES_REFUSED,
          value: 1,
          unit: UNIT_COUNT,
        },
      ],
      dimensions: { [DIMENSION_SEPARATION_PATH]: path },
    });
    throw new SeparationOfDutiesError(path);
  }

  console.warn(
    JSON.stringify({
      event: "separation_of_duties_would_block",
      path,
      resourceId,
      userId: approverId,
      mode,
    }),
  );
  const metrics = [
    {
      name: METRIC_SEPARATION_OF_DUTIES_WOULD_BLOCK,
      value: 1,
      unit: UNIT_COUNT,
    },
  ];
  emitMetrics({
    namespace: METRIC_NAMESPACE_AUTHZ,
    metrics,
    dimensions: { [DIMENSION_SEPARATION_PATH]: path },
  });
  // The dimension-less series: an alarm matches one exact dimension set.
  emitMetrics({ namespace: METRIC_NAMESPACE_AUTHZ, metrics, dimensions: {} });
}
