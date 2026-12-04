/**
 * Which backend the waterfall trace viewer (TraceQueryHandler) reads from.
 *
 * `xray` is the default: it works on a fresh account with no prerequisite.
 * `spans` reads the `aws/spans` log group through Logs Insights and needs
 * CloudWatch Transaction Search enabled in the account and region first.
 *
 * The handler (`src/lambda/trace-query-handler.ts`) applies the same rule at
 * runtime: anything other than the exact string `spans` means `xray`. The
 * stack uses this one function for BOTH the Lambda's TRACE_BACKEND variable
 * and the IAM grant, so the permission the role holds always matches the
 * backend the Lambda is told to use.
 */
export type TraceBackend = "xray" | "spans";

export function resolveTraceBackend(
  env: Record<string, string | undefined> = process.env,
): TraceBackend {
  return env.TRACE_BACKEND === "spans" ? "spans" : "xray";
}
