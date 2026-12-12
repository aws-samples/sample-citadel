/**
 * The STS external id of an imported agent's cross-account invoke role is a
 * confused-deputy control and must never reach a client. `mapToAgentConfig`
 * builds the GraphQL `config` AWSJSON from the record description, so records
 * persisted BEFORE the external id moved to Secrets Manager (they carry
 * `invocation.externalId` inline) must be redacted on the way out.
 */
import {
  RegistryService,
  RegistryRecord,
  RegistryRecordStatusValues,
} from "../registry-service";

const LEGACY_EXTERNAL_ID = "legacy-ext-id-7781";
const REF =
  "arn:aws:secretsmanager:us-east-1:111122223333:secret:/citadel/agents/org-a/abc-AbCdEf";

function importedRecord(invocation: Record<string, unknown>): RegistryRecord {
  return {
    recordId: "agent-imp-1",
    name: "Imported",
    status: RegistryRecordStatusValues.DRAFT,
    description: JSON.stringify({
      name: "Imported",
      manifest: { name: "Imported", description: "d", version: "1.0.0" },
      invocation,
      origin: { substrate: "LAMBDA", ownership: "external" },
    }),
    customDescriptorContent: JSON.stringify({
      citadelKind: "agent",
      orgId: "org-a",
      invocation,
    }),
  } as RegistryRecord;
}

describe("RegistryService.mapToAgentConfig: external id redaction", () => {
  let service: RegistryService;

  beforeEach(() => {
    service = new RegistryService({
      registryId: "test-registry",
      region: "us-east-1",
    });
  });

  it("strips a legacy inline invocation.externalId from the returned config", () => {
    const record = importedRecord({
      protocol: "LAMBDA_INVOKE",
      target: "arn:aws:lambda:us-east-1:999988887777:function:f",
      auth: { mode: "NONE" },
      mode: "sync",
      roleArn: "arn:aws:iam::999988887777:role/r",
      externalId: LEGACY_EXTERNAL_ID,
    });

    const out = service.mapToAgentConfig(record);

    expect(JSON.stringify(out)).not.toContain(LEGACY_EXTERNAL_ID);
    const cfg = JSON.parse(out.config as string);
    expect(cfg.invocation.roleArn).toBe("arn:aws:iam::999988887777:role/r");
  });

  it("keeps the secret reference on a record that has no inline external id", () => {
    const record = importedRecord({
      protocol: "LAMBDA_INVOKE",
      target: "arn:aws:lambda:us-east-1:999988887777:function:f",
      auth: { mode: "NONE" },
      mode: "sync",
      roleArn: "arn:aws:iam::999988887777:role/r",
      externalIdRef: REF,
    });

    const out = service.mapToAgentConfig(record);

    const cfg = JSON.parse(out.config as string);
    expect(cfg.invocation.externalIdRef).toBe(REF);
    expect(cfg.invocation.externalId).toBeUndefined();
  });

  // CIT-776: the ARN of a stored invocation secret is the handle the test and
  // probe paths used to accept from a client, so it is not returned either.
  it("strips invocation.auth.secretRef from the returned config and keeps the rest of auth", () => {
    const record = importedRecord({
      protocol: "HTTP_ENDPOINT",
      target: "https://agent.example.com/invoke",
      auth: { mode: "API_KEY", secretRef: REF, header: "x-api-key" },
      mode: "sync",
    });

    const out = service.mapToAgentConfig(record);

    expect(JSON.stringify(out)).not.toContain(REF);
    const cfg = JSON.parse(out.config as string);
    expect(cfg.invocation.auth).toEqual({
      mode: "API_KEY",
      header: "x-api-key",
    });
    expect(cfg.invocation.target).toBe("https://agent.example.com/invoke");
  });

  it("leaves the stored record untouched (the invoke path still reads the ref from the record)", () => {
    const record = importedRecord({
      protocol: "HTTP_ENDPOINT",
      target: "https://agent.example.com/invoke",
      auth: { mode: "API_KEY", secretRef: REF },
      mode: "sync",
    });
    const before = record.description;

    service.mapToAgentConfig(record);

    expect(record.description).toBe(before);
    expect(record.customDescriptorContent).toContain(REF);
  });

  it("returns a config with no auth block unchanged", () => {
    const record = importedRecord({
      protocol: "LAMBDA_INVOKE",
      target: "arn:aws:lambda:us-east-1:999988887777:function:f",
      mode: "sync",
    });

    const cfg = JSON.parse(service.mapToAgentConfig(record).config as string);

    expect(cfg.invocation.auth).toBeUndefined();
  });
});
