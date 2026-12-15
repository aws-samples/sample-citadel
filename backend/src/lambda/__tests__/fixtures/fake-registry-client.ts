/**
 * A stateful fake of the AgentCore Registry control-plane API, installed on a
 * `mockClient(AgentRegistryControlClient)` stub.
 *
 * Unlike the per-command canned replies used elsewhere, this fake STORES what
 * a create or update call wrote and returns exactly that on the next read, as
 * the live service does. A suite built on it runs the REAL `RegistryService`
 * (kind checks included) over the descriptor a resolver really wrote, so a
 * record the writer cannot read back fails here and not in the first smoke run
 * (CIT-760: createAgentConfig wrote a record getResource refused).
 *
 * No AWS call is made. Only the commands the create / read-back / delete
 * paths use are implemented.
 */
import {
  CreateRegistryRecordCommand,
  DeleteRegistryRecordCommand,
  GetRegistryRecordCommand,
  ListRegistryRecordsCommand,
  SubmitRegistryRecordForApprovalCommand,
  UpdateRegistryRecordCommand,
  UpdateRegistryRecordStatusCommand,
} from "@aws-sdk/client-agent-registry-control";
import type { AwsClientStub } from "aws-sdk-client-mock";

export interface FakeRegistryRecord {
  recordId: string;
  name: string;
  description?: string;
  status: string;
  /** The CUSTOM descriptor's `data`: the string a resolver serialised. */
  data?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface FakeRegistry {
  records: Map<string, FakeRegistryRecord>;
  /** Parsed descriptor of a stored record (the shape a reader sees). */
  descriptor(recordId: string): Record<string, unknown>;
  /** Puts a record in the store without going through a create call. */
  seed(record: {
    recordId: string;
    name: string;
    descriptor?: Record<string, unknown>;
    description?: string;
    status?: string;
  }): FakeRegistryRecord;
}

/**
 * The create call sends plain fields; the update call sends PATCH wrappers
 * (`{ optionalValue: ... }`, see RegistryService.updateResource). Both shapes
 * are read here.
 */
interface RegistryCallInput {
  recordId?: string;
  name?: string;
  description?: string | { optionalValue?: string };
  status?: string;
  descriptors?: {
    custom?: { data?: string };
    optionalValue?: {
      custom?: { optionalValue?: { data?: { optionalValue?: string } } };
    };
  };
}

function descriptorData(input: RegistryCallInput): string | undefined {
  const created = input.descriptors?.custom?.data;
  if (typeof created === "string") return created;
  return input.descriptors?.optionalValue?.custom?.optionalValue?.data
    ?.optionalValue;
}

function descriptionOf(input: RegistryCallInput): string | undefined {
  const d = input.description;
  return typeof d === "string" ? d : d?.optionalValue;
}

export function installFakeRegistry(
  stub: AwsClientStub<never> | { on: (...args: never[]) => unknown },
  options: { autoApprove?: boolean } = {},
): FakeRegistry {
  // The stub is typed loosely so any `mockClient(...)` result is accepted.
  const s = stub as unknown as AwsClientStub<never>;
  const records = new Map<string, FakeRegistryRecord>();
  let counter = 0;

  const toOutput = (r: FakeRegistryRecord) => ({
    recordId: r.recordId,
    name: r.name,
    displayName: r.name,
    description: r.description,
    status: r.status,
    recordType: "CUSTOM",
    descriptors: r.data === undefined ? {} : { custom: { data: r.data } },
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  });
  const need = (recordId: string | undefined): FakeRegistryRecord => {
    const found = recordId ? records.get(recordId) : undefined;
    if (!found) {
      throw Object.assign(new Error(`Record ${recordId} not found`), {
        name: "ResourceNotFoundException",
        $metadata: { httpStatusCode: 404 },
      });
    }
    return found;
  };

  s.on(CreateRegistryRecordCommand as never).callsFake(
    async (input: RegistryCallInput) => {
      counter += 1;
      const recordId = `rec${String(counter).padStart(9, "0")}`;
      const now = new Date();
      records.set(recordId, {
        recordId,
        name: input.name ?? "",
        description: descriptionOf(input),
        status: "DRAFT",
        data: descriptorData(input),
        createdAt: now,
        updatedAt: now,
      });
      return {
        recordArn: `arn:aws:bedrock-agentcore:us-east-1:111122223333:registry/test-registry/record/${recordId}`,
        status: "DRAFT",
      };
    },
  );
  s.on(GetRegistryRecordCommand as never).callsFake(
    async (input: RegistryCallInput) => toOutput(need(input.recordId)),
  );
  s.on(UpdateRegistryRecordCommand as never).callsFake(
    async (input: RegistryCallInput) => {
      const r = need(input.recordId);
      if (input.name !== undefined) r.name = input.name;
      const description = descriptionOf(input);
      if (description !== undefined) r.description = description;
      const data = descriptorData(input);
      if (data !== undefined) r.data = data;
      r.updatedAt = new Date();
      return toOutput(r);
    },
  );
  s.on(UpdateRegistryRecordStatusCommand as never).callsFake(
    async (input: RegistryCallInput) => {
      const r = need(input.recordId);
      r.status = input.status ?? r.status;
      r.updatedAt = new Date();
      return toOutput(r);
    },
  );
  s.on(SubmitRegistryRecordForApprovalCommand as never).callsFake(
    async (input: RegistryCallInput) => {
      const r = need(input.recordId);
      r.status = options.autoApprove ? "APPROVED" : "PENDING_APPROVAL";
      r.updatedAt = new Date();
      return toOutput(r);
    },
  );
  s.on(DeleteRegistryRecordCommand as never).callsFake(
    async (input: RegistryCallInput) => {
      need(input.recordId);
      records.delete(input.recordId as string);
      return {};
    },
  );
  s.on(ListRegistryRecordsCommand as never).callsFake(async () => ({
    registryRecords: [...records.values()].map((r) => ({
      recordId: r.recordId,
      name: r.name,
      status: r.status,
      recordType: "CUSTOM",
    })),
  }));

  return {
    records,
    descriptor(recordId) {
      const r = records.get(recordId);
      return r?.data ? (JSON.parse(r.data) as Record<string, unknown>) : {};
    },
    seed(record) {
      const now = new Date();
      const stored: FakeRegistryRecord = {
        recordId: record.recordId,
        name: record.name,
        description: record.description,
        status: record.status ?? "DRAFT",
        data:
          record.descriptor === undefined
            ? undefined
            : JSON.stringify(record.descriptor),
        createdAt: now,
        updatedAt: now,
      };
      records.set(record.recordId, stored);
      return stored;
    },
  };
}
