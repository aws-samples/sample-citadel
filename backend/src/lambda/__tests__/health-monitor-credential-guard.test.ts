/**
 * Tests for health-monitor scoped-credential compliance.
 *
 * 1. Probe credentials returned by the health monitor's role-assume path
 *    satisfy isScopedCredentials (WeakSet provenance).
 * 2. A health probe against a guard-protected adapter succeeds when
 *    PolicyManager.assumeScopedRole provides the credentials.
 * 3. Guard-parity: every `new AssumeRoleCommand(` caller under backend/src
 *    either feeds no adapter path or marks its credentials. Allowlist with
 *    reasons for connection-tester.ts and trust-path.ts.
 */
import * as fs from "fs";
import * as path from "path";
import {
  STSClient,
  GetCallerIdentityCommand,
  AssumeRoleCommand,
} from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { processHealthChecks } from "../health-monitor";
import { PolicyManager } from "../../utils/policy-manager";
import {
  isScopedCredentials,
  requireScopedCredentials,
} from "../adapters/credential-guard";

// ---------------------------------------------------------------------------
// STS mock — required so health-monitor's processHealthChecks doesn't hang
// ---------------------------------------------------------------------------
const stsMock = mockClient(STSClient);

let savedAwsRegion: string | undefined;

beforeEach(() => {
  savedAwsRegion = process.env.AWS_REGION;
  process.env.AWS_REGION = "us-west-2";
  stsMock.reset();
  stsMock.on(GetCallerIdentityCommand).resolves({
    Account: "123456789012",
    Arn: "arn:aws:sts::123456789012:assumed-role/citadel-services-dev-HealthMonitorFunctionServiceRo-abc/handler",
  });
  stsMock.on(AssumeRoleCommand).resolves({
    Credentials: {
      AccessKeyId: "AKIAIOSFODNN7EXAMPLE",
      SecretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      SessionToken: "FwoGZXIvYXdzE...",
      Expiration: new Date("2099-01-01"),
    },
  });
});

afterEach(() => {
  if (savedAwsRegion !== undefined) {
    process.env.AWS_REGION = savedAwsRegion;
  } else {
    delete process.env.AWS_REGION;
  }
});

// ---------------------------------------------------------------------------
// 1. Probed credentials satisfy isScopedCredentials
// ---------------------------------------------------------------------------
describe("health-monitor credential provenance", () => {
  it("credentials passed to adapter.testConnection satisfy isScopedCredentials", async () => {
    let receivedCreds: unknown = undefined;

    const store = {
      dataStoreId: "ds-probe-001",
      orgId: "org-test",
      type: "S3",
      status: "CONNECTED" as const,
      config: JSON.stringify({ bucketName: "test-bucket" }),
    };

    const getAdapterFn = () => ({
      testConnection: async (
        _config: Record<string, unknown>,
        credentials?: Record<string, unknown>,
      ) => {
        receivedCreds = credentials;
        return { success: true, message: "OK" };
      },
    });

    const updateStoreFn = async () => {};

    await processHealthChecks([store], getAdapterFn, updateStoreFn);

    expect(receivedCreds).toBeDefined();
    expect(isScopedCredentials(receivedCreds)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 1b. AssumeRole failure is logged at WARN with the error name and role id
// ---------------------------------------------------------------------------
describe("health-monitor AssumeRole failure logging", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("logs a WARN entry with error name and role id, then probes with default creds", async () => {
    const accessDenied = Object.assign(new Error("not authorized"), {
      name: "AccessDenied",
    });
    jest
      .spyOn(PolicyManager.prototype, "assumeScopedRole")
      .mockRejectedValue(accessDenied);
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    let receivedCreds: unknown = "unset";
    const store = {
      dataStoreId: "ds-warn-001",
      orgId: "org-test",
      type: "S3",
      status: "CONNECTED" as const,
      config: JSON.stringify({ bucketName: "test-bucket" }),
    };
    const getAdapterFn = () => ({
      testConnection: async (
        _config: Record<string, unknown>,
        credentials?: Record<string, unknown>,
      ) => {
        receivedCreds = credentials;
        return { success: true, message: "OK" };
      },
    });

    await processHealthChecks([store], getAdapterFn, async () => {});

    const entries = logSpy.mock.calls
      .map((c) => {
        try {
          return JSON.parse(String(c[0]));
        } catch {
          return undefined;
        }
      })
      .filter((e) => e && e.component === "HealthMonitor");
    const warn = entries.find((e) => e.level === "WARN");
    expect(warn).toBeDefined();
    expect(warn.error).toBe("AccessDenied");
    expect(warn.roleId).toBe("ds-warn-001");
    expect(
      entries.some(
        (e) => e.level === "DEBUG" && String(e.message).includes("scoped role"),
      ),
    ).toBe(false);
    expect(receivedCreds).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 2. Guard-protected adapter succeeds with health-monitor credentials
// ---------------------------------------------------------------------------
describe("guard-protected adapter with health-monitor credentials", () => {
  it("requireScopedCredentials accepts credentials from the health monitor path", async () => {
    let receivedCreds: Record<string, unknown> | undefined;

    const store = {
      dataStoreId: "ds-guard-001",
      orgId: "org-test",
      type: "S3",
      status: "ERROR" as const,
      config: JSON.stringify({ bucketName: "test-bucket" }),
    };

    const getAdapterFn = () => ({
      testConnection: async (
        _config: Record<string, unknown>,
        credentials?: Record<string, unknown>,
      ) => {
        receivedCreds = credentials;
        // Simulate what a guard-protected adapter does:
        const validated = requireScopedCredentials(credentials, {
          adapter: "test",
          op: "testConnection",
        });
        expect(validated.accessKeyId).toBe("AKIAIOSFODNN7EXAMPLE");
        return { success: true, message: "OK" };
      },
    });

    const updateStoreFn = async () => {};

    const results = await processHealthChecks(
      [store],
      getAdapterFn,
      updateStoreFn,
    );

    expect(receivedCreds).toBeDefined();
    expect(results[0].newStatus).toBe("CONNECTED");
  });
});

// ---------------------------------------------------------------------------
// 3. Guard-parity: AssumeRoleCommand caller audit
// ---------------------------------------------------------------------------
describe("AssumeRoleCommand caller guard-parity", () => {
  /**
   * Allowlist of files that call `new AssumeRoleCommand(` but do NOT feed
   * the result into an adapter path (no requireScopedCredentials).
   *
   * Each entry: { file, reason }
   */
  const ALLOWLIST: Array<{ file: string; reason: string }> = [
    {
      file: "src/capabilities/docparse/reader.ts",
      reason:
        "cap-docparse object reader (CIT-787). Assumes the read-only twin role of one data store with a one-object session policy and uses the session for one s3:GetObject. Not an adapter data-plane call: the credentials never reach an adapter, are never returned or kept, and the broker holds no other S3 or STS path.",
    },
    {
      file: "src/utils/connection-tester.ts",
      reason:
        "Integration connection tests (Lambda, Smithy). Builds its own SDK clients directly for integration-type connections, never passes through adapter.makeClient/requireScopedCredentials.",
    },
    {
      file: "src/utils/trust-path.ts",
      reason:
        "IAM trust-path introspection probe. Not an adapter data-plane call — probes whether an STS assume succeeds, discards the credentials.",
    },
    {
      file: "src/utils/policy-manager.ts",
      reason:
        "The blessed path: PolicyManager.assumeScopedRole calls markScopedCredentials on the result. Cross-account hop also uses AssumeRoleCommand but feeds into the second hop, not an adapter directly.",
    },
  ];

  const allowedFiles = new Set(ALLOWLIST.map((a) => a.file));

  it("every AssumeRoleCommand caller under backend/src either marks credentials or is allowlisted", () => {
    const srcDir = path.resolve(__dirname, "../../..");
    const srcPath = path.join(srcDir, "src");

    // Recursively find all .ts files under backend/src (excluding tests)
    function findTsFiles(dir: string): string[] {
      const files: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "__tests__" || entry.name === "node_modules")
            continue;
          files.push(...findTsFiles(full));
        } else if (
          entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts") &&
          !entry.name.endsWith(".d.ts")
        ) {
          files.push(full);
        }
      }
      return files;
    }

    const tsFiles = findTsFiles(srcPath);
    const callersWithAssumeRole: string[] = [];

    for (const filePath of tsFiles) {
      const content = fs.readFileSync(filePath, "utf-8");
      if (content.includes("new AssumeRoleCommand(")) {
        const relative = path.relative(srcDir, filePath);
        callersWithAssumeRole.push(relative);
      }
    }

    // Every caller must be in the allowlist
    const unaccounted = callersWithAssumeRole.filter(
      (f) => !allowedFiles.has(f),
    );

    expect(unaccounted).toEqual([]);
    // Verify the allowlist entries actually exist (no stale entries)
    for (const entry of ALLOWLIST) {
      const fullPath = path.join(srcDir, entry.file);
      expect(fs.existsSync(fullPath)).toBe(true);
    }
  });
});
