/**
 * The Subscription fields that register a `userSub` invalidation filter
 * (CIT-463), grouped by the CDK stack whose resolver registers it.
 *
 * One list feeds two consumers so they cannot drift:
 *   - lib/subscription-invalidation.ts builds the response template of
 *     `Mutation.invalidateUserSubscriptions` from it, and
 *   - utils/appsync-publish.ts calls that mutation once per part.
 *
 * Each stack's test asserts that the Subscription resolvers it synthesises
 * with the filter are exactly its group, and
 * __tests__/subscription-invalidation.test.ts asserts that the union of the
 * groups is every field of `type Subscription` in schema.graphql. A new
 * subscription field therefore fails a test until it is listed here and given
 * a resolver that sets the filter.
 */
export const USER_SUB_INVALIDATION_FIELDS = {
  /** ProjectsStack (lib/projects-stack.ts). */
  projects: [
    "onChatter",
    "onDesignProgress",
    "onAgentStatusUpdate",
    "onConversationMessage",
    "onProjectProgress",
    "onAssessmentCompleted",
  ],
  /** RegistryStack (lib/registry-stack.ts). */
  registry: ["onFabricationEvent"],
  /** BackendStack (lib/backend-stack.ts). */
  backend: ["onWorkflowProgress", "onAppStatusChange"],
  /**
   * GovernanceStack (lib/governance-stack.ts). Admin-group only and not
   * org-scoped. Demoting an admin (removeUserRole, assignUserRole) calls the
   * same mutation, which closes these streams.
   */
  governance: ["onGovernanceEvent", "onGovernanceFinding"],
} as const;

export type UserSubInvalidationStack =
  keyof typeof USER_SUB_INVALIDATION_FIELDS;

/** Every field that registers the userSub invalidation filter, in stable order. */
export const ALL_USER_SUB_INVALIDATION_FIELDS: readonly string[] = [
  ...USER_SUB_INVALIDATION_FIELDS.projects,
  ...USER_SUB_INVALIDATION_FIELDS.registry,
  ...USER_SUB_INVALIDATION_FIELDS.backend,
  ...USER_SUB_INVALIDATION_FIELDS.governance,
];

/**
 * AppSync allows at most five `$extensions.invalidateSubscriptions()` calls in
 * one request (AWS AppSync resolver reference, "Subscription invalidation"
 * extensions). The fields above are split into parts of at most this many,
 * and a caller makes one mutation request per part.
 */
export const MAX_INVALIDATIONS_PER_REQUEST = 5;

/** Number of mutation requests needed to invalidate every field. */
export const INVALIDATION_PART_COUNT = Math.ceil(
  ALL_USER_SUB_INVALIDATION_FIELDS.length / MAX_INVALIDATIONS_PER_REQUEST,
);

/** The fields the mutation invalidates for one `part` (0-based). */
export function invalidationFieldsForPart(part: number): readonly string[] {
  const start = part * MAX_INVALIDATIONS_PER_REQUEST;
  return ALL_USER_SUB_INVALIDATION_FIELDS.slice(
    start,
    start + MAX_INVALIDATIONS_PER_REQUEST,
  );
}
