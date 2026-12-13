/**
 * Activation-time trust-path attestation from the role's REAL IAM policies.
 *
 * On the APPROVED activation of an imported, pending record the resolver
 * inspects the execution role's effective permissions (computeTrustPath with
 * `attestFromIam`) and compares them with the manifest's permission claims:
 *   - match            → auto-attest, attestedFrom 'iam'
 *   - mismatch, shadow → log + TrustPathAttestMismatch metric, keep today's
 *                        outcome (auto-attest), attestedFrom 'manifest'
 *   - mismatch, strict → refuse auto-attest (manual attestation required)
 *   - IAM unreadable   → no attestation, clear finding
 */
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

mockClient(DynamoDBDocumentClient);

const mockGetResource = jest.fn();
const mockUpdateResource = jest.fn();
const mockUpdateResourceStatus = jest.fn();
const mockSubmitForApproval = jest.fn();
const mockMapToAgentConfig = jest.fn((record: { recordId?: string }) => ({
  agentId: record?.recordId,
  state: "active",
}));
const mockDeserializeCustomMetadata = jest.fn(
  (json: string | null, defaults: Record<string, unknown>) => {
    if (!json) return defaults;
    try {
      return { ...defaults, ...JSON.parse(json) };
    } catch {
      return defaults;
    }
  },
);

// CIT-801: the tenancy primitives read the live membership row; these events
// carry no session, so the check is not the subject here.
jest.mock("../../utils/live-authz-event", () => ({
  assertLiveAuthorityOnce: jest.fn().mockResolvedValue(undefined),
}));
jest.mock("../../services/registry-service", () => {
  const MockRegistryService = jest.fn().mockImplementation(() => ({
    listResources: jest.fn(),
    listResourcesChecked: jest.fn(),
    updateResourceStatus: mockUpdateResourceStatus,
    submitForApproval: mockSubmitForApproval,
    deserializeCustomMetadata: mockDeserializeCustomMetadata,
    getResource: mockGetResource,
    updateResource: mockUpdateResource,
    serializeCustomMetadata: (meta: unknown) => JSON.stringify(meta),
    toRegistryStatus: (state: string) =>
      state === "active" ? "APPROVED" : "DRAFT",
    mapToAgentConfig: mockMapToAgentConfig,
  }));
  (
    MockRegistryService as unknown as Record<string, unknown>
  ).isThrottlingError = () => false;
  return {
    RegistryService: MockRegistryService,
    RegistryRecordStatusValues: {
      DRAFT: "DRAFT",
      PENDING_APPROVAL: "PENDING_APPROVAL",
      APPROVED: "APPROVED",
      REJECTED: "REJECTED",
      DEPRECATED: "DEPRECATED",
      CREATING: "CREATING",
      UPDATING: "UPDATING",
      CREATE_FAILED: "CREATE_FAILED",
      UPDATE_FAILED: "UPDATE_FAILED",
    },
    RegistryThrottledError: class RegistryThrottledError extends Error {},
  };
});

const mockComputeTrustPath = jest.fn();
const mockAssumeAnalysisRoleClient = jest.fn();
// The trust guard has its own suite (utils/__tests__/cross-account-trust-guard
// .test.ts); here it passes the assume straight through.
const mockGuardCtxs: unknown[] = [];
jest.mock("../../utils/cross-account-trust-guard", () => ({
  assumeInspectedAnalysisClient: (ctx: unknown, role: string, id: unknown) => {
    mockGuardCtxs.push(ctx);
    return mockAssumeAnalysisRoleClient(role, id);
  },
}));

jest.mock("../../utils/trust-path", () => ({
  ...jest.requireActual("../../utils/trust-path"),
  computeTrustPath: mockComputeTrustPath,
  assumeAnalysisRoleClient: mockAssumeAnalysisRoleClient,
}));

jest.mock("../../utils/credential-manager", () => ({
  ...jest.requireActual("../../utils/credential-manager"),
  getAgentInvocationSecret: jest.fn(),
}));

const mockGetGovernanceEnforce = jest.fn();
jest.mock("../../utils/governance-flag", () => ({
  getGovernanceEnforce: mockGetGovernanceEnforce,
  getGovernanceEffectiveAt: jest.fn(),
  // The org-aware resolver delegates to the deployment-mode mock here (no org
  // override in these tests; the override itself is covered in
  // utils/__tests__/governance-flag-org-mode.test.ts).
  resolveEnforcementModeForOrgName: (_org: string, env: string) =>
    mockGetGovernanceEnforce(env),
}));
jest.mock("../../utils/events", () => ({
  publishEvent: jest.fn().mockResolvedValue(undefined),
}));
const mockEmitMetrics = jest.fn();
jest.mock("../../utils/emf", () => ({
  emitMetrics: (...args: unknown[]) => mockEmitMetrics(...args),
}));
jest.mock("../../utils/project-org-access", () => ({
  assertProjectOrgAccess: jest.fn().mockResolvedValue(undefined),
  ProjectOrgAccessError: class ProjectOrgAccessError extends Error {},
}));

import { handler, _resetRegistryService } from "../agent-config-resolver";

const AGENT_ID = "agent-import-1";
const ROLE_ARN = "arn:aws:iam::123456789012:role/imported-agent-role";
const ANALYSIS_ROLE_ARN = "arn:aws:iam::999999999999:role/citadel-analysis";
const CROSS_ROLE_ARN = "arn:aws:iam::999999999999:role/imported-agent-role";
const DEPLOYMENT_ACCOUNT = "111111111111";
const DECOY_ANALYSIS_ROLE_ARN =
  "arn:aws:iam::222222222222:role/citadel-analysis";
const DECOY_ROLE_ARN = "arn:aws:iam::222222222222:role/imported-agent-role";

const EFFECTIVE = {
  roleArn: ROLE_ARN,
  inlinePolicyNames: ["P"],
  attachedPolicyArns: [],
  allowedActions: ["s3:GetObject"],
  allowedResources: ["arn:aws:s3:::b/*"],
  deniedActions: [],
  wildcardActions: [],
  wildcardResources: false,
};

function tpResult(opts: {
  clean?: boolean;
  findings?: string[];
  status?: "ok" | "denied" | "error";
  discrepancies?: string[];
  error?: string;
  resolvedRoleArn?: string | null;
  recordedRoleArn?: string;
}) {
  const status = opts.status ?? "ok";
  return {
    ...(opts.recordedRoleArn
      ? {
          roleArnBinding: {
            recordedRoleArn: opts.recordedRoleArn,
            resolvedRoleArn: opts.resolvedRoleArn ?? null,
            matched: opts.resolvedRoleArn === opts.recordedRoleArn,
          },
        }
      : {}),
    hops: [],
    notes: [],
    findings: opts.findings ?? [],
    clean: opts.clean ?? (opts.findings ?? []).length === 0,
    iam: {
      status,
      discrepancies: opts.discrepancies ?? [],
      ...(status === "ok" ? { effective: EFFECTIVE } : {}),
      ...(opts.error ? { error: opts.error } : {}),
    },
  };
}

function importedRecord(opts: {
  roleArn: string;
  analysisRoleArn?: string;
  externalId?: string;
  manifest?: Record<string, unknown>;
}) {
  const meta: Record<string, unknown> = {
    citadelKind: "agent",
    orgId: "org-1",
    categories: [],
    icon: "",
    state: "inactive",
    ...(opts.manifest ? { manifest: opts.manifest } : {}),
    governanceAttestation: {
      status: "pending",
      enforcementMode: "strict",
      authorityRequested: true,
      requestedAt: "2026-01-01T00:00:00.000Z",
    },
    invocation: {
      protocol: "AGENTCORE_RUNTIME",
      target: opts.roleArn,
      auth: { mode: "SIGV4" },
      mode: "sync",
      roleArn: opts.roleArn,
      ...(opts.analysisRoleArn
        ? { analysisRoleArn: opts.analysisRoleArn }
        : {}),
      ...(opts.externalId ? { externalId: opts.externalId } : {}),
    },
  };
  return {
    recordId: AGENT_ID,
    name: "Imported Agent",
    status: "PENDING_APPROVAL",
    customDescriptorContent: JSON.stringify(meta),
  };
}

const approvedRecord = () => ({
  recordId: AGENT_ID,
  name: "Imported Agent",
  status: "APPROVED",
  customDescriptorContent: "{}",
});

const activateEvent = () => ({
  info: { fieldName: "updateAgentConfig" },
  arguments: { input: { agentId: AGENT_ID, state: "active" } },
  // An architect: activating a non-DRAFT record needs admin or architect
  // (CIT-640).
  identity: {
    claims: {
      "custom:organization": "org-1",
      "cognito:groups": ["architect"],
    },
  },
});

function persisted() {
  return JSON.parse(mockUpdateResource.mock.calls[0][2].customMetadata);
}

describe("activation trust-path attestation from IAM", () => {
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    // These records carry a stored, tenant-chosen external id. That is refused
    // by default, so opt into the grace period.
    process.env.EXTERNAL_ID_LEGACY_CUTOFF = "2999-01-01T00:00:00Z";
    process.env.REGISTRY_ENABLED = "true";
    process.env.REGISTRY_ID = "reg-123";
    process.env.ENVIRONMENT = "dev";
    _resetRegistryService();
    mockGetResource.mockReset();
    mockUpdateResource
      .mockReset()
      .mockImplementation(
        async (_t: string, id: string, input: { customMetadata?: string }) => ({
          recordId: id,
          status: "UPDATING",
          customDescriptorContent: input.customMetadata,
        }),
      );
    mockUpdateResourceStatus.mockReset().mockResolvedValue({});
    mockSubmitForApproval.mockReset().mockResolvedValue({});
    mockComputeTrustPath.mockReset();
    mockAssumeAnalysisRoleClient.mockReset();
    mockGetGovernanceEnforce.mockReset().mockResolvedValue("shadow");
    mockEmitMetrics.mockReset();
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
    delete process.env.EXTERNAL_ID_LEGACY_CUTOFF;
    delete process.env.REGISTRY_ENABLED;
    delete process.env.REGISTRY_ID;
    delete process.env.ENVIRONMENT;
    delete process.env.ACCOUNT_ID;
  });

  test("manifest permission claims are handed to the IAM inspection", async () => {
    mockGetResource
      .mockResolvedValueOnce(
        importedRecord({
          roleArn: ROLE_ARN,
          manifest: {
            name: "a",
            iamPermissions: {
              actions: ["s3:GetObject"],
              resources: ["arn:aws:s3:::b/*"],
            },
          },
        }),
      )
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue(tpResult({}));

    await handler(activateEvent());

    expect(mockComputeTrustPath).toHaveBeenCalledWith(ROLE_ARN, {
      bindRoleArn: true,
      attestFromIam: {
        claims: {
          declared: true,
          actions: ["s3:GetObject"],
          resources: ["arn:aws:s3:::b/*"],
        },
      },
    });
  });

  test("IAM matches the manifest → auto-attested with attestedFrom 'iam'", async () => {
    mockGetResource
      .mockResolvedValueOnce(importedRecord({ roleArn: ROLE_ARN }))
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue(tpResult({}));

    await handler(activateEvent());

    const meta = persisted();
    expect(meta.governanceAttestation.status).toBe("attested");
    expect(meta.governanceAttestation.attestedBy).toBe("system:trust-path");
    expect(meta.governanceAttestation.attestedFrom).toBe("iam");
    expect(meta.governanceAttestation.trustPath.attestedFrom).toBe("iam");
    expect(meta.governanceAttestation.trustPath.discrepancies).toEqual([]);
    expect(
      meta.governanceAttestation.trustPath.effective.allowedActions,
    ).toEqual(["s3:GetObject"]);
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  test("mismatch in shadow → logs, emits TrustPathAttestMismatch, keeps today's outcome (attested from manifest)", async () => {
    mockGetResource
      .mockResolvedValueOnce(importedRecord({ roleArn: ROLE_ARN }))
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue(
      tpResult({ discrepancies: ["over-broad-action: *"] }),
    );

    await handler(activateEvent());

    const meta = persisted();
    expect(meta.governanceAttestation.status).toBe("attested");
    expect(meta.governanceAttestation.attestedFrom).toBe("manifest");
    expect(meta.governanceAttestation.trustPath.discrepancies).toEqual([
      "over-broad-action: *",
    ]);
    expect(mockEmitMetrics).toHaveBeenCalledTimes(1);
    const metric = mockEmitMetrics.mock.calls[0][0];
    expect(metric.metrics).toEqual([
      { name: "TrustPathAttestMismatch", value: 1, unit: "Count" },
    ]);
    expect(metric.dimensions).toMatchObject({ Mode: "shadow" });
    expect(
      warnSpy.mock.calls.some((c) =>
        String(c[0]).includes("trust-path attestation mismatch"),
      ),
    ).toBe(true);
    expect(mockSubmitForApproval).toHaveBeenCalledWith(AGENT_ID);
  });

  test("mismatch in strict → auto-attest refused, metric emitted, activation blocked before any write", async () => {
    mockGetGovernanceEnforce.mockResolvedValue("strict");
    mockGetResource.mockResolvedValue(importedRecord({ roleArn: ROLE_ARN }));
    mockComputeTrustPath.mockResolvedValue(
      tpResult({ discrepancies: ["undeclared-action: dynamodb:DeleteTable"] }),
    );

    await expect(handler(activateEvent())).rejects.toThrow(
      "Activation blocked",
    );

    expect(mockEmitMetrics).toHaveBeenCalledTimes(1);
    expect(mockEmitMetrics.mock.calls[0][0].dimensions).toMatchObject({
      Mode: "strict",
    });
    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(mockSubmitForApproval).not.toHaveBeenCalled();
  });

  test("mismatch in permissive mode is treated like shadow (logged, still attests)", async () => {
    mockGetGovernanceEnforce.mockResolvedValue("permissive");
    mockGetResource
      .mockResolvedValueOnce(importedRecord({ roleArn: ROLE_ARN }))
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue(
      tpResult({ discrepancies: ["over-broad-resource: *"] }),
    );

    await handler(activateEvent());

    expect(persisted().governanceAttestation.attestedFrom).toBe("manifest");
    expect(mockEmitMetrics).toHaveBeenCalledTimes(1);
  });

  test("operator role lacks IAM read permission → clear finding, no attestation, never attested from iam", async () => {
    mockGetGovernanceEnforce.mockResolvedValue("permissive");
    const message =
      "role lacks iam:ListAttachedRolePolicies: cannot inspect arn:aws:iam::123456789012:role/imported-agent-role";
    mockGetResource
      .mockResolvedValueOnce(importedRecord({ roleArn: ROLE_ARN }))
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue(
      tpResult({
        status: "denied",
        error: message,
        findings: [`iam-inspection-denied: ${message}`],
      }),
    );

    await handler(activateEvent());

    const meta = persisted();
    expect(meta.governanceAttestation.status).toBe("pending");
    expect(meta.governanceAttestation.attestedBy).toBeUndefined();
    expect(meta.governanceAttestation.attestedFrom).toBeUndefined();
    expect(meta.governanceAttestation.trustPath.clean).toBe(false);
    expect(meta.governanceAttestation.trustPath.findings).toEqual([
      `iam-inspection-denied: ${message}`,
    ]);
    expect(mockEmitMetrics).not.toHaveBeenCalled();
  });

  test("a trust-path result with no IAM inspection is never auto-attested (fail closed)", async () => {
    mockGetGovernanceEnforce.mockResolvedValue("permissive");
    mockGetResource
      .mockResolvedValueOnce(importedRecord({ roleArn: ROLE_ARN }))
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue({
      hops: [],
      notes: [],
      findings: [],
      clean: true,
    });

    await handler(activateEvent());

    const meta = persisted();
    expect(meta.governanceAttestation.status).toBe("pending");
    expect(meta.governanceAttestation.trustPath.clean).toBe(false);
    expect(meta.governanceAttestation.trustPath.findings).toEqual([
      "iam-inspection-unavailable: manual attestation required",
    ]);
  });

  test("cross-account analysis role: inspection runs under the assumed client and a strict mismatch refuses", async () => {
    process.env.ACCOUNT_ID = DEPLOYMENT_ACCOUNT;
    mockGetGovernanceEnforce.mockResolvedValue("strict");
    const fakeIamClient = { __brand: "assumed-analysis-role-client" };
    mockAssumeAnalysisRoleClient.mockResolvedValue(fakeIamClient);
    mockGetResource.mockResolvedValue(
      importedRecord({
        roleArn: CROSS_ROLE_ARN,
        analysisRoleArn: ANALYSIS_ROLE_ARN,
        externalId: "ext-1",
      }),
    );
    mockComputeTrustPath.mockResolvedValue(
      tpResult({ discrepancies: ["over-broad-action: *"] }),
    );

    await expect(handler(activateEvent())).rejects.toThrow(
      "Activation blocked",
    );

    expect(mockAssumeAnalysisRoleClient).toHaveBeenCalledWith(
      ANALYSIS_ROLE_ARN,
      "ext-1",
    );
    // CIT-573: the analysis role is checked under the import-attest hop for
    // the record's organisation before it reads the invoke role.
    expect(mockGuardCtxs).toContainEqual({
      hop: "import-attest",
      org: "org-1",
    });
    expect(mockComputeTrustPath).toHaveBeenCalledWith(CROSS_ROLE_ARN, {
      iamClient: fakeIamClient,
      bindRoleArn: true,
      attestFromIam: {
        claims: { declared: false, actions: [], resources: [] },
      },
    });
    // The record carries a pre-existing (legacy) external id, so the hop also
    // reports ExternalIdLegacyUsed; the gate's own metric is the other call.
    const gateMetrics = mockEmitMetrics.mock.calls.filter(
      (c) => (c[0] as { namespace?: string }).namespace !== "Citadel/Authz",
    );
    expect(gateMetrics).toHaveLength(1);
    const legacyMetrics = mockEmitMetrics.mock.calls.filter(
      (c) => (c[0] as { namespace?: string }).namespace === "Citadel/Authz",
    );
    expect(legacyMetrics).toHaveLength(1);
    expect(legacyMetrics[0][0]).toMatchObject({
      metrics: [{ name: "ExternalIdLegacyUsed" }],
      dimensions: { Hop: "import-attest" },
    });
  });

  test("cross-account analysis role: a match attests from iam and records crossAccount", async () => {
    process.env.ACCOUNT_ID = DEPLOYMENT_ACCOUNT;
    mockAssumeAnalysisRoleClient.mockResolvedValue({ __brand: "x" });
    mockGetResource
      .mockResolvedValueOnce(
        importedRecord({
          roleArn: CROSS_ROLE_ARN,
          analysisRoleArn: ANALYSIS_ROLE_ARN,
          externalId: "ext-1",
        }),
      )
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue(tpResult({}));

    await handler(activateEvent());

    const meta = persisted();
    expect(meta.governanceAttestation.attestedFrom).toBe("iam");
    expect(meta.governanceAttestation.trustPath.crossAccount).toBe(true);
  });

  test("same-account activation records the recorded ARN as the evidence compared", async () => {
    mockGetResource
      .mockResolvedValueOnce(importedRecord({ roleArn: ROLE_ARN }))
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue(
      tpResult({ recordedRoleArn: ROLE_ARN, resolvedRoleArn: ROLE_ARN }),
    );

    await handler(activateEvent());

    const trustPath = persisted().governanceAttestation.trustPath;
    expect(persisted().governanceAttestation.status).toBe("attested");
    expect(trustPath.roleArnCompared).toBe(ROLE_ARN);
    expect(trustPath.resolvedRoleArn).toBe(ROLE_ARN);
  });

  test("cross-account: analysis role and invoke role in the same account passes and records both accounts' ARN", async () => {
    process.env.ACCOUNT_ID = DEPLOYMENT_ACCOUNT;
    mockAssumeAnalysisRoleClient.mockResolvedValue({ __brand: "x" });
    mockGetResource
      .mockResolvedValueOnce(
        importedRecord({
          roleArn: CROSS_ROLE_ARN,
          analysisRoleArn: ANALYSIS_ROLE_ARN,
          externalId: "ext-1",
        }),
      )
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue(
      tpResult({
        recordedRoleArn: CROSS_ROLE_ARN,
        resolvedRoleArn: CROSS_ROLE_ARN,
      }),
    );

    await handler(activateEvent());

    const trustPath = persisted().governanceAttestation.trustPath;
    expect(persisted().governanceAttestation.attestedFrom).toBe("iam");
    expect(trustPath.roleArnCompared).toBe(CROSS_ROLE_ARN);
    expect(trustPath.resolvedRoleArn).toBe(CROSS_ROLE_ARN);
  });

  test("cross-account: an analysis role in a DIFFERENT account than the invoke role is refused before any STS call or IAM read", async () => {
    process.env.ACCOUNT_ID = DEPLOYMENT_ACCOUNT;
    mockGetGovernanceEnforce.mockResolvedValue("permissive");
    mockGetResource
      .mockResolvedValueOnce(
        importedRecord({
          roleArn: CROSS_ROLE_ARN,
          // The decoy account: holds a same-named role the operator controls.
          analysisRoleArn: DECOY_ANALYSIS_ROLE_ARN,
          externalId: "ext-1",
        }),
      )
      .mockResolvedValueOnce(approvedRecord());

    await handler(activateEvent());

    expect(mockAssumeAnalysisRoleClient).not.toHaveBeenCalled();
    expect(mockComputeTrustPath).not.toHaveBeenCalled();
    const meta = persisted();
    expect(meta.governanceAttestation.status).toBe("pending");
    expect(meta.governanceAttestation.attestedFrom).toBeUndefined();
    const trustPath = meta.governanceAttestation.trustPath;
    expect(trustPath.clean).toBe(false);
    expect(trustPath.crossAccount).toBe(true);
    expect(trustPath.roleArnCompared).toBe(CROSS_ROLE_ARN);
    expect(trustPath.findings).toEqual([
      "analysis-account-mismatch: analysis role account 222222222222 differs from invoke role account 999999999999; manual attestation required",
    ]);
  });

  test("cross-account: an unparseable analysis role ARN is refused the same way", async () => {
    process.env.ACCOUNT_ID = DEPLOYMENT_ACCOUNT;
    mockGetGovernanceEnforce.mockResolvedValue("permissive");
    mockGetResource
      .mockResolvedValueOnce(
        importedRecord({
          roleArn: CROSS_ROLE_ARN,
          analysisRoleArn: "citadel-analysis",
          externalId: "ext-1",
        }),
      )
      .mockResolvedValueOnce(approvedRecord());

    await handler(activateEvent());

    expect(mockAssumeAnalysisRoleClient).not.toHaveBeenCalled();
    expect(mockComputeTrustPath).not.toHaveBeenCalled();
    expect(persisted().governanceAttestation.trustPath.findings[0]).toMatch(
      /^analysis-account-mismatch: /,
    );
  });

  test("strict: an analysis role in another account blocks activation before any write", async () => {
    process.env.ACCOUNT_ID = DEPLOYMENT_ACCOUNT;
    mockGetGovernanceEnforce.mockResolvedValue("strict");
    mockGetResource.mockResolvedValue(
      importedRecord({
        roleArn: CROSS_ROLE_ARN,
        analysisRoleArn: DECOY_ANALYSIS_ROLE_ARN,
        externalId: "ext-1",
      }),
    );

    await expect(handler(activateEvent())).rejects.toThrow(
      "Activation blocked",
    );
    expect(mockAssumeAnalysisRoleClient).not.toHaveBeenCalled();
    expect(mockUpdateResource).not.toHaveBeenCalled();
    expect(mockSubmitForApproval).not.toHaveBeenCalled();
  });

  test("the role resolved by IAM differs from the recorded ARN: refused, never attested, both ARNs recorded", async () => {
    process.env.ACCOUNT_ID = DEPLOYMENT_ACCOUNT;
    mockGetGovernanceEnforce.mockResolvedValue("permissive");
    mockAssumeAnalysisRoleClient.mockResolvedValue({ __brand: "x" });
    mockGetResource
      .mockResolvedValueOnce(
        importedRecord({
          roleArn: CROSS_ROLE_ARN,
          analysisRoleArn: ANALYSIS_ROLE_ARN,
          externalId: "ext-1",
        }),
      )
      .mockResolvedValueOnce(approvedRecord());
    mockComputeTrustPath.mockResolvedValue(
      tpResult({
        status: "error",
        recordedRoleArn: CROSS_ROLE_ARN,
        resolvedRoleArn: DECOY_ROLE_ARN,
        findings: [
          `role-arn-mismatch: recorded ${CROSS_ROLE_ARN}, resolved ${DECOY_ROLE_ARN}`,
        ],
      }),
    );

    await handler(activateEvent());

    const meta = persisted();
    expect(meta.governanceAttestation.status).toBe("pending");
    expect(meta.governanceAttestation.attestedBy).toBeUndefined();
    const trustPath = meta.governanceAttestation.trustPath;
    expect(trustPath.clean).toBe(false);
    expect(trustPath.roleArnCompared).toBe(CROSS_ROLE_ARN);
    expect(trustPath.resolvedRoleArn).toBe(DECOY_ROLE_ARN);
    expect(trustPath.findings).toEqual([
      `role-arn-mismatch: recorded ${CROSS_ROLE_ARN}, resolved ${DECOY_ROLE_ARN}`,
    ]);
  });
});
