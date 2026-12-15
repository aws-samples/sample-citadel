/**
 * CIT-773: the per-app API Gateway authorizer must not cache allow decisions,
 * so revoking, rotating or expiring an app API key takes effect on the next
 * request. These guards keep the TTL in one named constant and keep the docs
 * from promising a cache window again.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { APP_AUTHORIZER_RESULT_TTL_SECONDS } from "../../utils/app-authorizer-ttl";

const BACKEND_ROOT = path.resolve(__dirname, "..", "..", "..");
const REPO_ROOT = path.resolve(BACKEND_ROOT, "..");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...sourceFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("app authorizer result TTL (CIT-773)", () => {
  it("is zero: API Gateway keeps no cached allow decision", () => {
    expect(APP_AUTHORIZER_RESULT_TTL_SECONDS).toBe(0);
  });

  it("is never set from a numeric literal in backend/src or backend/lib", () => {
    const offenders: string[] = [];
    for (const dir of ["src", "lib"]) {
      for (const file of sourceFiles(path.join(BACKEND_ROOT, dir))) {
        const text = fs.readFileSync(file, "utf8");
        if (/AuthorizerResultTtlInSeconds\s*:\s*\d/.test(text)) {
          offenders.push(path.relative(REPO_ROOT, file));
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("is not described as a 300 second window in AGENT_APPS.md", () => {
    const doc = fs.readFileSync(
      path.join(REPO_ROOT, "docs", "AGENT_APPS.md"),
      "utf8",
    );
    expect(doc).not.toMatch(/Authorizer results are cached for 300 seconds/);
    expect(doc).not.toMatch(/keep authorizing for up to 5 minutes/);
    expect(doc).toContain("set-app-authorizer-ttl");
  });
});
