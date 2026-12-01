/**
 * Shared jest mock for backend/src/services/registry-service.ts.
 * Used by agent-app-shim-*.test.ts in PR 3 of the AgentCore Registry
 * governance retrofit. Each test seeds per-test records via seedMockRegistry.
 */
import type {
  CreateResourceInput,
  RegistryRecord,
  RegistryRecordStatusValue,
  ResourceType,
  UpdateResourceInput,
} from "../../../services/registry-service";

export interface MockRegistryRecord extends Partial<RegistryRecord> {
  recordId: string;
  name: string;
}

const records = new Map<string, MockRegistryRecord>();

/**
 * A parsed record descriptor (`customDescriptorContent`). Deliberately loose:
 * tests poke at nested manifest fields without declaring the full shape.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type MockDescriptor = Record<string, any>;

export function seedMockRegistry(
  resourceType: ResourceType,
  recordId: string,
  record: Omit<Partial<MockRegistryRecord>, "recordId"> & { name?: string },
): void {
  records.set(`${resourceType}:${recordId}`, {
    recordId,
    name: record.name ?? "mock",
    ...record,
  } as MockRegistryRecord);
}

export function resetMockRegistry(): void {
  records.clear();
  beforeUpdateResourceHook = null;
  listResourceSummariesCallCount = 0;
  getResourceCallCounts.clear();
  updateResourceCallCount = 0;
  updateResourceStatusCallCount = 0;
  deleteResourceCallCount = 0;
}

/**
 * Optimistic-concurrency model (CIT-462 part B). A record carries a
 * `recordVersion` string. `updateResource` mirrors the real service:
 *  - when the caller passes `expectedVersion` and it differs from the stored
 *    version, it throws a `RegistryConflictError`-named error and writes
 *    nothing;
 *  - every successful content write bumps the version;
 *  - `updateResourceStatus` / `submitForApproval` deliberately do NOT bump it
 *    (production code must not rely on status transitions moving the version).
 * A record seeded without a `recordVersion` and written without an
 * `expectedVersion` behaves exactly as before this model existed.
 */
function nextVersion(current: string | undefined): string {
  const n = Number(current);
  return String((Number.isFinite(n) ? n : 0) + 1);
}

function mockConflictError(recordId: string): Error {
  const err = new Error(
    `Conflict: registry record ${recordId} was modified concurrently`,
  );
  err.name = "RegistryConflictError";
  return err;
}

/**
 * Hook run at the start of every `updateResource`, BEFORE the version check.
 * Lets a test play the concurrent writer: change the stored record between
 * the resolver's read and its write (see `simulateConcurrentWrite`).
 */
export interface UpdateResourceHookContext {
  type: ResourceType;
  id: string;
  /** 1-based count of updateResource calls since resetMockRegistry. */
  call: number;
  expectedVersion: string | undefined;
}
let beforeUpdateResourceHook:
  ((ctx: UpdateResourceHookContext) => void) | null = null;
export function setBeforeUpdateResourceHook(
  hook: ((ctx: UpdateResourceHookContext) => void) | null,
): void {
  beforeUpdateResourceHook = hook;
}

/**
 * A competing writer commits a change to the record's descriptor: `mutate`
 * edits the parsed descriptor in place, the record's version is bumped, and
 * nothing else (status, name) changes.
 */
export function simulateConcurrentWrite(
  type: ResourceType,
  id: string,
  mutate: (descriptor: MockDescriptor) => void,
): void {
  const existing = records.get(`${type}:${id}`);
  if (!existing) throw new Error(`Record not found: ${type}:${id}`);
  const descriptor = JSON.parse(existing.customDescriptorContent ?? "{}");
  mutate(descriptor);
  records.set(`${type}:${id}`, {
    ...existing,
    customDescriptorContent: JSON.stringify(descriptor),
    recordVersion: nextVersion(existing.recordVersion),
    updatedAt: new Date(),
  });
}

/** Current stored descriptor of a record (test assertions). */
export function readMockDescriptor(
  type: ResourceType,
  id: string,
): MockDescriptor {
  const existing = records.get(`${type}:${id}`);
  return JSON.parse(existing?.customDescriptorContent ?? "{}");
}

/** Test-visible call counter: how many times listResourceSummaries() ran. */
let listResourceSummariesCallCount = 0;
export function getListResourceSummariesCallCount(): number {
  return listResourceSummariesCallCount;
}

/** Test-visible call counter: getResource() invocations per `${type}:${id}` key. */
const getResourceCallCounts = new Map<string, number>();
export function getGetResourceCallCount(
  type: ResourceType,
  id: string,
): number {
  return getResourceCallCounts.get(`${type}:${id}`) ?? 0;
}

/**
 * Test-visible call counter: total updateResource() invocations across all
 * records, this test run. Used to assert "zero writes on refused access"
 * (finding 8b0e32a7) without needing to spy on a per-call service instance,
 * since `getMockRegistryService()` returns a fresh object per call but all
 * instances share this module-level counter.
 */
let updateResourceCallCount = 0;
export function getUpdateResourceCallCount(): number {
  return updateResourceCallCount;
}

/**
 * Test-visible call counter: total updateResourceStatus() invocations across
 * all records, this test run. Used by the decision-paths guard test to
 * assert exactly one status-only call on approve/reject.
 */
let updateResourceStatusCallCount = 0;
export function getUpdateResourceStatusCallCount(): number {
  return updateResourceStatusCallCount;
}

/**
 * Test-visible call counter: total deleteResource() invocations across all
 * records, this test run. Used to assert "zero deletes on refused access"
 * (finding 6400b440) the same way getUpdateResourceCallCount asserts "zero
 * writes on refused access" for the editor/owner gates.
 */
let deleteResourceCallCount = 0;
export function getDeleteResourceCallCount(): number {
  return deleteResourceCallCount;
}

export function getMockRegistryService() {
  return {
    async getResource(
      type: ResourceType,
      id: string,
    ): Promise<RegistryRecord | null> {
      const key = `${type}:${id}`;
      getResourceCallCounts.set(key, (getResourceCallCounts.get(key) ?? 0) + 1);
      return records.get(key) ?? null;
    },
    async listResources(type: ResourceType): Promise<RegistryRecord[]> {
      return Array.from(records.entries())
        .filter(([k]) => k.startsWith(`${type}:`))
        .map(([, v]) => v) as RegistryRecord[];
    },
    async listResourceSummaries(): Promise<
      Array<{ recordId: string; name: string; status?: string }>
    > {
      listResourceSummariesCallCount += 1;
      return Array.from(records.values()).map((v) => ({
        recordId: v.recordId,
        name: v.name,
        status: v.status,
      }));
    },
    /**
     * Mirrors the production dedup/legacy-name-resolution contract: at most
     * one listResourceSummaries() call for the WHOLE batch (only if a
     * non-12-char ref is present), then one getResource() per UNIQUE
     * resolved recordId.
     */
    async getResourcesByRefs(
      type: ResourceType,
      refs: string[],
    ): Promise<Map<string, RegistryRecord>> {
      const uniqueRefs = Array.from(new Set(refs.filter((r) => !!r)));
      const result = new Map<string, RegistryRecord>();
      if (uniqueRefs.length === 0) return result;

      const isRecordId = (r: string) => /^[a-zA-Z0-9]{12}$/.test(r);
      const needsNameResolution = uniqueRefs.some((r) => !isRecordId(r));

      let nameToRecordId: Map<string, string> | undefined;
      if (needsNameResolution) {
        listResourceSummariesCallCount += 1;
        nameToRecordId = new Map(
          Array.from(records.values())
            .filter((v) => v.recordId && v.name)
            .map((v) => [v.name, v.recordId]),
        );
      }

      const refToRecordId = new Map<string, string | undefined>();
      for (const ref of uniqueRefs) {
        refToRecordId.set(
          ref,
          isRecordId(ref) ? ref : nameToRecordId?.get(ref),
        );
      }

      const uniqueRecordIds = Array.from(
        new Set(
          Array.from(refToRecordId.values()).filter((id): id is string => !!id),
        ),
      );
      const recordIdToRecord = new Map<string, RegistryRecord>();
      for (const recordId of uniqueRecordIds) {
        const key = `${type}:${recordId}`;
        getResourceCallCounts.set(
          key,
          (getResourceCallCounts.get(key) ?? 0) + 1,
        );
        const record = records.get(key);
        if (record) recordIdToRecord.set(recordId, record as RegistryRecord);
      }

      for (const [ref, recordId] of refToRecordId.entries()) {
        if (!recordId) continue;
        const record = recordIdToRecord.get(recordId);
        if (record) result.set(ref, record);
      }
      return result;
    },
    /** Mirrors RegistryService.mapToAgentConfig's orgId/name extraction. */
    mapToAgentConfig(record: RegistryRecord): {
      agentId: string;
      name: string;
      orgId: string;
    } {
      let orgId = "";
      try {
        const meta = record.customDescriptorContent
          ? JSON.parse(record.customDescriptorContent)
          : {};
        orgId = typeof meta.orgId === "string" ? meta.orgId : "";
      } catch {
        orgId = "";
      }
      return { agentId: record.recordId, name: record.name ?? "", orgId };
    },
    async searchResources(
      type: ResourceType,
      _query: string,
    ): Promise<RegistryRecord[]> {
      return Array.from(records.entries())
        .filter(([k]) => k.startsWith(`${type}:`))
        .map(([, v]) => v) as RegistryRecord[];
    },
    async createResource(
      type: ResourceType,
      id: string,
      input: CreateResourceInput,
    ): Promise<RegistryRecord> {
      // Mirrors RegistryService.createResource: a caller-supplied createdBy
      // identity is stamped into the descriptor's top-level `createdBy`.
      let customDescriptorContent = input.customMetadata;
      if (input.createdBy) {
        try {
          const parsed = JSON.parse(customDescriptorContent);
          parsed.createdBy = input.createdBy;
          customDescriptorContent = JSON.stringify(parsed);
        } catch {
          // Unparseable metadata is left as-is, matching the real service.
        }
      }
      const record: MockRegistryRecord = {
        recordId: id,
        name: input.name,
        description: input.description,
        status: "DRAFT",
        customDescriptorContent,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      records.set(`${type}:${id}`, record);
      return record as RegistryRecord;
    },
    async updateResource(
      type: ResourceType,
      id: string,
      input: UpdateResourceInput,
    ): Promise<RegistryRecord> {
      updateResourceCallCount += 1;
      beforeUpdateResourceHook?.({
        type,
        id,
        call: updateResourceCallCount,
        expectedVersion: input.expectedVersion,
      });
      const existing = records.get(`${type}:${id}`);
      if (!existing) throw new Error(`Record not found: ${type}:${id}`);
      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== existing.recordVersion
      ) {
        throw mockConflictError(id);
      }
      const updated: MockRegistryRecord = {
        ...existing,
        ...(input.name !== undefined && { name: input.name }),
        ...(input.description !== undefined && {
          description: input.description,
        }),
        ...(input.customMetadata !== undefined && {
          customDescriptorContent: input.customMetadata,
        }),
        recordId: id,
        // Only versioned records move: unversioned seeds stay unversioned so
        // tests written before the model keep seeing the records they seeded.
        ...(input.expectedVersion !== undefined ||
        existing.recordVersion !== undefined
          ? { recordVersion: nextVersion(existing.recordVersion) }
          : {}),
        updatedAt: new Date(),
      };
      records.set(`${type}:${id}`, updated);
      return updated as RegistryRecord;
    },
    async updateResourceStatus(
      type: ResourceType,
      id: string,
      status: RegistryRecordStatusValue,
      _statusReason?: string,
    ): Promise<RegistryRecord> {
      updateResourceStatusCallCount += 1;
      const existing = records.get(`${type}:${id}`);
      if (!existing) throw new Error(`Record not found: ${type}:${id}`);
      const updated = { ...existing, status, updatedAt: new Date() };
      records.set(`${type}:${id}`, updated);
      return updated as RegistryRecord;
    },
    /**
     * Mirrors RegistryService.submitForApproval: the only legal path from
     * DRAFT (or REJECTED-then-DRAFT) towards approval. No autoApproval is
     * configured in tests, so this mock — like the real registry without
     * autoApproval — always lands on PENDING_APPROVAL, never auto-advancing
     * to APPROVED. Never used by updateResourceStatus/`updateApp`'s generic
     * status-change path.
     */
    async submitForApproval(id: string): Promise<RegistryRecord> {
      const key = `agent:${id}`;
      const existing = records.get(key);
      if (!existing) throw new Error(`Record not found: ${key}`);
      const updated = {
        ...existing,
        status: "PENDING_APPROVAL",
        updatedAt: new Date(),
      };
      records.set(key, updated);
      return updated as RegistryRecord;
    },
    async deleteResource(type: ResourceType, id: string): Promise<void> {
      deleteResourceCallCount += 1;
      records.delete(`${type}:${id}`);
    },
    async resolveRecordId(_type: ResourceType, id: string): Promise<string> {
      return id;
    },
    // Mirrors RegistryService.toInternalState EXACTLY (registry-service.ts) —
    // gates that derive the agent's state from record.status must behave as
    // in production. NOTE: deliberately NOT registry-sync's toInternalState,
    // which maps PENDING_APPROVAL → 'pending' for the agents-table cache;
    // the service maps it → 'active' (async auto-approval reflects intent).
    toInternalState(status: string | undefined): string {
      switch (status) {
        case "APPROVED":
        case "UPDATING":
        case "PENDING_APPROVAL":
          return "active";
        case "DRAFT":
        case "CREATING":
          return "maintenance";
        default:
          return "inactive";
      }
    },
  };
}
