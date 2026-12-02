/**
 * RegistryService conflict handling (CIT-462 part B, decision 0c1463eb).
 *
 *  - A ConditionalCheck-style ConflictException from UpdateRegistryRecord
 *    becomes a typed RegistryConflictError, and withRetry does NOT retry it.
 *  - updateResource sends no `recordVersion`: the registry treats it as a
 *    client-set label, not compare-and-set, so it is not a concurrency fence.
 *    App manifest writes serialise on a per-app lock instead
 *    (utils/app-manifest-lock.ts).
 */

import {
  AgentRegistryControlClient,
  GetRegistryRecordCommand,
  UpdateRegistryRecordCommand,
  RecordType,
} from "@aws-sdk/client-agent-registry-control";
import { mockClient } from "aws-sdk-client-mock";
import { RegistryService, RegistryConflictError } from "../registry-service";

const sdkMock = mockClient(AgentRegistryControlClient);

const MANIFEST_DESCRIPTOR = '{"manifest":{"orgId":"org-1"}}';

function conflict(): Error {
  const err = new Error("The request conflicts with the current state");
  err.name = "ConflictException";
  return err;
}

describe("RegistryService conflict handling", () => {
  let service: RegistryService;

  beforeEach(() => {
    sdkMock.reset();
    service = new RegistryService({
      registryId: "test-registry",
      region: "us-east-1",
    });
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("updateResource never sends recordVersion to UpdateRegistryRecord", async () => {
    sdkMock.on(UpdateRegistryRecordCommand).resolves({
      recordId: "app-1",
      name: "App",
      status: "DRAFT",
      recordVersion: "8",
      descriptors: { custom: { data: MANIFEST_DESCRIPTOR } },
    });

    await service.updateResource("agent", "app-1", {
      customMetadata: MANIFEST_DESCRIPTOR,
    });

    const sent = sdkMock.commandCalls(UpdateRegistryRecordCommand)[0].args[0]
      .input;
    expect(sent.recordVersion).toBeUndefined();
  });

  it("returned records do not surface the registry recordVersion", async () => {
    sdkMock.on(GetRegistryRecordCommand).resolves({
      recordId: "app-1",
      name: "App",
      status: "DRAFT",
      recordType: RecordType.CUSTOM,
      recordVersion: "7",
      descriptors: { custom: { data: MANIFEST_DESCRIPTOR } },
    });

    const record = await service.getResource("agent", "app-1");

    expect(record).not.toHaveProperty("recordVersion");
  });

  it("maps ConflictException to RegistryConflictError and does not retry it", async () => {
    sdkMock.on(UpdateRegistryRecordCommand).rejects(conflict());

    await expect(
      service.updateResource("agent", "app-1", {
        customMetadata: MANIFEST_DESCRIPTOR,
      }),
    ).rejects.toBeInstanceOf(RegistryConflictError);

    expect(sdkMock.commandCalls(UpdateRegistryRecordCommand)).toHaveLength(1);
  });

  it("RegistryConflictError carries the record id and a recognisable name", async () => {
    sdkMock.on(UpdateRegistryRecordCommand).rejects(conflict());

    const err = await service
      .updateResource("agent", "app-1", { customMetadata: "{}" })
      .catch((e: unknown) => e);

    expect((err as RegistryConflictError).name).toBe("RegistryConflictError");
    expect((err as RegistryConflictError).recordId).toBe("app-1");
    expect((err as Error).message).toMatch(/conflict/i);
  });

  it("does not wrap other errors as conflicts", async () => {
    const denied = new Error("denied");
    denied.name = "AccessDeniedException";
    sdkMock.on(UpdateRegistryRecordCommand).rejects(denied);

    await expect(
      service.updateResource("agent", "app-1", { customMetadata: "{}" }),
    ).rejects.not.toBeInstanceOf(RegistryConflictError);
  });
});
