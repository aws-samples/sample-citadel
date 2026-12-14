/**
 * CIT-573 coverage guard. Every production path that assumes a role in another
 * account must go through the trust guard (utils/cross-account-trust-guard.ts).
 * This test lists the files allowed to call the assume primitives; a new caller
 * fails here until it is added to the list with a note on how it is guarded.
 *
 * It is a source scan, not a proof: it catches the usual way a hop gets
 * missed (a new file that assumes a customer role directly).
 */
import * as fs from "fs";
import * as path from "path";

const SRC = path.resolve(__dirname, "../..");

function productionFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      productionFiles(full, out);
    } else if (/\.ts$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function codeLines(file: string): string[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line));
}

/** Files (relative to src/) whose code matches `pattern`. */
function filesMatching(pattern: RegExp): string[] {
  return productionFiles(SRC)
    .filter((f) => codeLines(f).some((line) => pattern.test(line)))
    .map((f) => path.relative(SRC, f))
    .sort();
}

describe("cross-account assume call sites are guarded (CIT-573)", () => {
  it("assumeRoleCredentials is called only by the guard, the primitive's own module and the guarded tag scan", () => {
    expect(filesMatching(/\bassumeRoleCredentials\s*\(/)).toEqual([
      // assume closure handed to assumeInspectedCredentials
      "services/agent-discovery.ts",
      // the guard's default assume
      "utils/cross-account-trust-guard.ts",
      // the primitive and assumeAnalysisRoleClient
      "utils/trust-path.ts",
    ]);
  });

  it("assumeAnalysisRoleClient is called only by the guard and the primitive's own module", () => {
    expect(filesMatching(/\bassumeAnalysisRoleClient\s*\(/)).toEqual([
      "utils/trust-path.ts",
    ]);
    // The guard passes it by reference as the default analysis-client factory.
    expect(filesMatching(/\bassumeAnalysisRoleClient\b/)).toEqual([
      "utils/cross-account-trust-guard.ts",
      "utils/trust-path.ts",
    ]);
  });

  it("assumeScopedRole is called only by files that pass the trust context or assume in-account", () => {
    expect(filesMatching(/\.assumeScopedRole\s*\(/)).toEqual(
      [
        // in-account only: no cross-account role is named
        "lambda/agent-credential-vender.ts",
        // cross-account: passes datastoreTrust(config, org)
        "lambda/datastore-resolver.ts",
        // in-account only
        "lambda/health-monitor.ts",
        // cross-account (CIT-652): delete and disconnect assume through
        // assumeStoreScopedRole, which passes datastoreTrust(config, org) for
        // a cross-account store
        "lambda/datastore-cross-account.ts",
        // cross-account: passes { hop, org, analysisRoleArn }
        "adapters/agent-source/invoke-support.ts",
        // in-account only (CIT-218): the citadel-imp-<id> role of an approved
        // platform-account import; no cross-account role is named
        "utils/import-invoke-role.ts",
      ].sort(),
    );
  });

  it("no other module builds an AssumeRoleCommand", () => {
    expect(filesMatching(/new AssumeRoleCommand\s*\(/)).toEqual([
      // cap-docparse assumes the read-only twin role (citadel-ds-ro-<id>) of
      // one data store of THIS account, with a one-object session policy
      // (CIT-787). In-account: it never names a cross-account role, and the
      // handler refuses a store that has one before the reader is called.
      "capabilities/docparse/reader.ts",
      // integration connection tests assume an execution role named in the
      // integration config; not one of the CROSS_ACCOUNT_HOPS (follow-up)
      "utils/connection-tester.ts",
      "utils/policy-manager.ts",
      "utils/trust-path.ts",
    ]);
  });

  it("every cross-account assumeScopedRole call in the datastore resolver passes the trust context", () => {
    const text = fs.readFileSync(
      path.join(SRC, "lambda/datastore-resolver.ts"),
      "utf8",
    );
    const crossCalls = text
      .split("policyManager.assumeScopedRole(")
      .slice(1)
      .filter((call) =>
        call.slice(0, 400).includes("config.crossAccountRoleArn"),
      );
    // The CREATE_NEW provisioner role (CIT-585) is assumed without the
    // tenant's cross-account hop, so it is no longer one of these calls.
    expect(crossCalls.length).toBeGreaterThanOrEqual(3);
    for (const call of crossCalls) {
      expect(call.slice(0, 500)).toMatch(/datastoreTrust\(/);
    }
  });

  it("every cross-account assumeScopedRole call in the shared datastore hop passes the trust context", () => {
    const text = fs.readFileSync(
      path.join(SRC, "lambda/datastore-cross-account.ts"),
      "utf8",
    );
    const calls = text.split("pm.assumeScopedRole(").slice(1);
    const crossCalls = calls.filter((call) =>
      call.slice(0, 400).includes("crossAccountRoleArn"),
    );
    expect(crossCalls).toHaveLength(1);
    expect(crossCalls[0].slice(0, 500)).toMatch(/datastoreTrust\(/);
    // The only other call is the direct assume of a same-account store.
    expect(calls).toHaveLength(2);
  });

  it("delete and disconnect reach the scoped role only through the shared datastore hop, and the health monitor never takes it (CIT-652)", () => {
    const monitor = fs.readFileSync(
      path.join(SRC, "lambda/health-monitor.ts"),
      "utf8",
    );
    expect(monitor).not.toMatch(/assumeStoreScopedRole\(/);
    expect(monitor).not.toMatch(/datastoreTrust\(/);
    const resolver = fs.readFileSync(
      path.join(SRC, "lambda/datastore-resolver.ts"),
      "utf8",
    );
    expect(resolver.match(/assumeStoreScopedRole\(/g)).toHaveLength(2);
  });
});
