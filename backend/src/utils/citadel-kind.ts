/**
 * Explicit record-kind discriminator for the AgentCore Registry.
 *
 * The Registry stores apps, agents, and tools as records whose only type
 * distinction lives in the *shape* of `customDescriptorContent`. This module
 * adds an explicit `citadelKind` discriminator so read paths can filter
 * correctly instead of guessing from shape heuristics.
 *
 * Write-time: every creation path stamps `citadelKind` into the descriptor.
 * Read-time: `resolveKind()` reads the explicit field; falls back to shape
 * inference for pre-backfill records and emits a structured WARN + metric.
 */

// ---------------------------------------------------------------------------
// Type
// ---------------------------------------------------------------------------

export type CitadelKind = "agent" | "app" | "tool";

const VALID_KINDS: ReadonlySet<string> = new Set<string>([
  "agent",
  "app",
  "tool",
]);

// ---------------------------------------------------------------------------
// Extraction: read the explicit discriminator
// ---------------------------------------------------------------------------

/**
 * Returns the explicit `citadelKind` from a registry record's custom
 * descriptor, or `undefined` when absent / malformed.
 *
 * Accepts the two common shapes:
 *   - A `RegistryRecord` with `customDescriptorContent?: string`
 *   - An `AgentConfig`-like object with `config: string` (the serialised
 *     descriptor that `mapToAgentConfig` stores)
 */
export function extractCitadelKind(
  record:
    | { customDescriptorContent?: string | null }
    | { config?: string | null }
    | null
    | undefined,
): CitadelKind | undefined {
  if (!record) return undefined;
  try {
    const raw =
      "customDescriptorContent" in record
        ? record.customDescriptorContent
        : (record as { config?: string | null }).config;
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const kind = (parsed as Record<string, unknown>).citadelKind;
    if (typeof kind === "string" && VALID_KINDS.has(kind)) {
      return kind as CitadelKind;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Inference: shape heuristic for pre-backfill records
// ---------------------------------------------------------------------------

/**
 * Infers the kind from the *shape* of `customDescriptorContent`.
 *
 * Both agents AND apps carry a `manifest`, so manifest presence alone is
 * not sufficient to distinguish them. App descriptors are identified by
 * app-only fields (see `inferKindFromParsed`):
 *   - Top-level `appId`
 *   - `manifest.agentBindings`
 *   - `manifest.access`
 *   - `manifest.workflowIds`
 *
 * Decision tree:
 *   1. `resourceType === 'tool'`                                  → `'tool'`
 *   2. any app-only field above                                   → `'app'`
 *   3. Otherwise (including unparseable or empty content)         → `'agent'`
 *
 * Tool records are never ambiguous because their registry resource type is
 * `'tool'`; pass `resourceType` to disambiguate when available.
 */
export function inferKindFromShape(
  record: { customDescriptorContent?: string | null },
  resourceType?: "agent" | "tool",
): CitadelKind {
  if (resourceType === "tool") return "tool";
  try {
    const raw = record.customDescriptorContent;
    if (!raw) return "agent"; // null/undefined/empty → default agent
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return "agent";
    return inferKindFromParsed(parsed);
  } catch {
    return "agent";
  }
}

/**
 * Infers kind from an already-parsed descriptor object. Useful for call
 * sites that have already parsed the JSON (e.g. registry-service list
 * methods, backfill hydration).
 *
 * Inference is a fallback for records with no explicit `citadelKind`; an
 * explicit stamp always wins (`resolveKind`).
 *
 * Decision tree:
 *   1. any app marker: top-level `appId`, or `manifest.agentBindings`,
 *      `manifest.access` or `manifest.workflowIds` (presence is enough, an
 *      empty array or object counts)                              → `'app'`
 *   2. `manifest` present, with `tools` and no app marker          → `'agent'`
 *   3. `manifest` present without `tools` and without an app
 *      marker (legacy default, kept so older agent descriptors
 *      keep resolving as agents)                                   → `'agent'`
 *   4. Otherwise                                                   → `'tool'`
 *
 * Hybrids stay `'app'` unless explicitly stamped. A record that has `tools`
 * but also holds `agentBindings` (an agent that later had bindings added
 * through the app-component path, e.g. mRrYn4PhKWoQ) or a stray top-level
 * `appId` (e.g. 5vQK7yuKGHiv) is classified `'app'` here. The marker is the
 * only signal in the shape, so the way to classify such a record as an agent
 * is to stamp `citadelKind: "agent"` on it, which `resolveKind` honours.
 */
export function inferKindFromParsed(
  parsed: Record<string, unknown>,
): CitadelKind {
  const manifest =
    typeof parsed.manifest === "object" && parsed.manifest !== null
      ? (parsed.manifest as Record<string, unknown>)
      : undefined;

  if (
    manifest?.agentBindings !== undefined ||
    manifest?.access !== undefined ||
    manifest?.workflowIds !== undefined ||
    "appId" in parsed
  ) {
    return "app";
  }

  if (manifest !== undefined) {
    // `manifest.tools` present: the agent shape. Without tools the legacy
    // default (agent) applies; only a missing manifest means a tool record.
    return "agent";
  }

  return "tool";
}

/**
 * Kind of an already-parsed descriptor: the explicit `citadelKind` stamp when
 * it is one of `agent` / `app` / `tool`, otherwise the shape inference
 * (`inferKindFromParsed`). Silent, unlike `resolveKind`: it is the type gate
 * of `RegistryService.getResource` and `listResources`, which run once per
 * record on every read and list.
 *
 * The stamp is written only by server code at create time (each create path
 * names a literal kind; no request field is copied into it) and is carried
 * forward unchanged by every update. The shape is a fallback for records
 * written before the stamp existed. Without this order a record that is valid
 * by its stamp but has no `manifest` (the descriptor `createAgentConfig`
 * writes) reads as a tool, and a tool that carries a top-level `appId` (a
 * caller-supplied field on `createToolConfig`) reads as an app (CIT-760).
 */
export function resolveKindFromParsed(
  parsed: Record<string, unknown>,
): CitadelKind {
  const stamp = parsed.citadelKind;
  if (typeof stamp === "string" && VALID_KINDS.has(stamp)) {
    return stamp as CitadelKind;
  }
  return inferKindFromParsed(parsed);
}

// ---------------------------------------------------------------------------
// Resolved kind: explicit ?? inferred (with WARN)
// ---------------------------------------------------------------------------

const METRIC_NAME = "CitadelKindInferred";

/**
 * Returns the authoritative kind for a registry record:
 *   1. Explicit `citadelKind` from the descriptor (preferred).
 *   2. Shape-inferred fallback with a structured WARN log + metric name.
 *
 * The structured log is consumed by CloudWatch Logs metric filters to track
 * remaining un-backfilled records.
 */
export function resolveKind(
  record:
    | { customDescriptorContent?: string | null; recordId?: string }
    | null
    | undefined,
  resourceType?: "agent" | "tool",
): CitadelKind {
  if (!record) return resourceType === "tool" ? "tool" : "agent";

  const explicit = extractCitadelKind(record);
  if (explicit) return explicit;

  const inferred = inferKindFromShape(
    record as { customDescriptorContent?: string | null },
    resourceType,
  );

  // Structured WARN — consumable by CloudWatch Logs metric filter.
  console.warn(
    JSON.stringify({
      level: "WARN",
      metric: METRIC_NAME,
      message: "citadelKind missing from record; fell back to shape inference",
      recordId: (record as { recordId?: string }).recordId ?? "unknown",
      inferredKind: inferred,
    }),
  );

  return inferred;
}
