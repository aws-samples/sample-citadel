/**
 * VTL for the userSub subscription-invalidation filter (CIT-463) and for the
 * mutation that fires it. The field list lives in
 * src/utils/subscription-invalidation.ts, shared with the Lambda caller.
 */
import {
  INVALIDATION_PART_COUNT,
  invalidationFieldsForPart,
} from "../src/utils/subscription-invalidation";

/**
 * Registers the caller's Cognito sub on a subscription so
 * `Mutation.invalidateUserSubscriptions(sub)` can close it. Every subscription
 * resolver that is listed in USER_SUB_INVALIDATION_FIELDS embeds this exact
 * text.
 */
export const USER_SUB_INVALIDATION_FILTER_VTL = `$extensions.setSubscriptionInvalidationFilter($util.transform.toSubscriptionFilter({
  "userSub": { "eq": $ctx.identity.sub }
}))`;

/**
 * Response template for a subscription field whose only job is to register
 * the invalidation filter. There is no backend to call, so it sits on a NONE
 * data source and returns null, the pattern AWS documents for a subscription
 * resolver that has nothing to resolve. Used for the admin-only governance
 * fields, which carry no org id.
 */
export const INVALIDATION_FILTER_ONLY_RESPONSE_VTL = `
${USER_SUB_INVALIDATION_FILTER_VTL}
$util.toJson(null)`;

/** Request template for that NONE data source resolver. */
export const NONE_SUBSCRIPTION_REQUEST_VTL = `{
  "version": "2017-02-28",
  "payload": {}
}`;

/**
 * Response template of `Mutation.invalidateUserSubscriptions(sub, part)`.
 *
 * AppSync allows at most 5 `$extensions.invalidateSubscriptions()` calls in a
 * request, and more fields than that register the filter. The calls are
 * therefore split into parts of at most 5, one `#if` branch each; the caller
 * (utils/appsync-publish.ts) sends one request per part. A missing `part` is
 * part 0, and a `part` past the last one invalidates nothing.
 */
export function invalidateUserSubscriptionsResponseVTL(): string {
  const branches = Array.from(
    { length: INVALIDATION_PART_COUNT },
    (_, part) => {
      const calls = invalidationFieldsForPart(part)
        .map(
          (field) => `$extensions.invalidateSubscriptions({
  "subscriptionField": "${field}",
  "payload": { "userSub": $ctx.args.sub }
})`,
        )
        .join("\n");
      return `${part === 0 ? "#if" : "#elseif"}($part == ${part})\n${calls}`;
    },
  ).join("\n");
  return `
#set($part = $util.defaultIfNull($ctx.args.part, 0))
${branches}
#end
$util.toJson($ctx.result)`;
}
