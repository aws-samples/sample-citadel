import type { Template } from "aws-cdk-lib/assertions";

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Subscription fields in this template whose resolver registers the userSub invalidation filter. */
export function subscriptionFieldsWithInvalidationFilter(
  template: Template,
): string[] {
  return (
    Object.values(
      template.findResources("AWS::AppSync::Resolver", {
        Properties: { TypeName: "Subscription" },
      }),
    ) as Json[]
  )
    .filter((r) =>
      String(r.Properties.ResponseMappingTemplate).includes(
        "$extensions.setSubscriptionInvalidationFilter(",
      ),
    )
    .map((r) => r.Properties.FieldName as string)
    .sort();
}

/**
 * Splits the invalidation mutation's response template into its parts:
 * part number -> the subscription fields that branch invalidates. Every
 * `invalidateSubscriptions` call must sit inside a `#if($part == N)` /
 * `#elseif($part == N)` branch, so a call outside one throws.
 */
export function invalidatedFieldsByPart(tpl: string): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const branch = /#(?:if|elseif)\(\$part == (\d+)\)([\s\S]*?)(?=#elseif|#end)/g;
  let inBranches = 0;
  for (const m of tpl.matchAll(branch)) {
    const fields = [
      ...m[2].matchAll(/"subscriptionField":\s*"([A-Za-z]+)"/g),
    ].map((f) => f[1]);
    out.set(Number(m[1]), fields);
    inBranches += fields.length;
  }
  const total = (tpl.match(/\$extensions\.invalidateSubscriptions\(/g) ?? [])
    .length;
  if (total !== inBranches) {
    throw new Error(
      `${total - inBranches} invalidateSubscriptions call(s) sit outside a part branch`,
    );
  }
  return out;
}
