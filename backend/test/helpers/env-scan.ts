/**
 * Shared scanning helpers for the handler environment-variable contract
 * guards (`handler-env-contract.guard.test.ts` and
 * `all-stacks-env-contract.guard.test.ts`).
 *
 * Two halves:
 *   1. Source side: walk a Node.js handler's transitive local imports under
 *      `backend/src/` and collect every `process.env.X` / `process.env["X"]`
 *      name it can reach.
 *   2. Template side: list the Node.js Lambda functions of a synthesized
 *      template with the keys of their Environment Variables.
 *
 * The source walk skips type-only imports (`import type ...` /
 * `export type ... from`). They are erased at compile time, so a module that
 * is only type-imported is never loaded and its env reads are unreachable.
 */
import { Template } from "aws-cdk-lib/assertions";
import * as fs from "fs";
import * as path from "path";

export const BACKEND_ROOT = path.resolve(__dirname, "..", "..");
export const SRC_ROOT = path.join(BACKEND_ROOT, "src");

/** Ambient / Lambda-runtime-injected vars: never expected from CDK. */
export const AMBIENT_VARS = new Set<string>([
  "AWS_REGION", // Lambda runtime injects the execution region.
  "AWS_ACCESS_KEY_ID", // Lambda runtime credential chain.
  "AWS_SECRET_ACCESS_KEY", // Lambda runtime credential chain.
  "AWS_SESSION_TOKEN", // Lambda runtime credential chain.
  "AWS_DEFAULT_REGION", // Lambda runtime injects it next to AWS_REGION.
  "AWS_LAMBDA_FUNCTION_NAME", // Lambda runtime metadata.
  "NODE_ENV", // Not set by CDK; read defensively in some utils.
  "_X_AMZN_TRACE_ID", // X-Ray trace header — runtime-injected.
]);

/**
 * Variables whose read selects a security behaviour, mapped to the backend/src
 * files whose read of that variable does so. A defaulted read there is a
 * silent downgrade, so a function that reaches one of these reads must have
 * the variable set; the contract guards never accept an optional / known-gap /
 * excluded classification for them. Reads of the same variable elsewhere (for
 * example ENVIRONMENT as a metric dimension in utils/emf.ts) are ordinary.
 */
export const SECURITY_MODE_REQUIRED: ReadonlyMap<string, readonly string[]> =
  new Map([
    // ENVIRONMENT names the SSM parameter /citadel/governance/enforce/<env>
    // (getGovernanceEnforce) or the grandfathering cutoff; a defaulted value
    // ("dev"/"unknown") makes the function enforce a different env's mode.
    [
      "ENVIRONMENT",
      [
        "lambda/agent-config-resolver.ts",
        "lambda/agent-import-resolver.ts",
        "lambda/app-publish-handler.ts",
        "lambda/governance-ui-resolver.ts",
        "lambda/project-resolver.ts",
        "lambda/registry-agent-record-resolver.ts",
        "lambda/tag-policy-check.ts",
        "utils/is-grandfathered.ts",
      ],
    ],
    // SSM parameter name of the role-gate mode; unset resolves to the default
    // mode instead of the deployed one.
    ["ROLE_GATE_PARAMETER", ["utils/role-gate-mode.ts"]],
    // SSM parameter name of the live-membership mode; unset resolves to the
    // default (shadow) instead of the deployed mode.
    ["LIVE_MEMBERSHIP_PARAMETER", ["utils/live-membership-mode.ts"]],
    // JSON list the mode refresher walks; unset makes it a no-op, so
    // governance-aware functions keep a stale enforcement mode.
    ["GOVERNANCE_AWARE_FUNCTIONS", ["lambda/governance-mode-refresher.ts"]],
  ]);

/** Security-mode variables a function's read sites reach. */
export function securityModeReads(
  reads: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const hit: string[] = [];
  for (const [variable, readers] of SECURITY_MODE_REQUIRED) {
    const sites = reads.get(variable);
    if (sites && readers.some((r) => sites.has(r))) hit.push(variable);
  }
  return hit;
}

/**
 * Regex: process.env.SOME_VAR (dot access) OR process.env["SOME_VAR"] /
 * process.env['SOME_VAR'] (bracket access, either quote style).
 * Carries the `g` flag for matchAll(); reset `lastIndex` before `.test()`.
 */
export const PROCESS_ENV_RE =
  /process\.env\.([A-Z][A-Z0-9_]*)|process\.env\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g;

/** Regex: local relative imports (from "./foo" or require("../bar")). */
export const LOCAL_IMPORT_RE =
  /(?:from\s+['"](\.[^'"]+)['"]|require\(\s*['"](\.[^'"]+)['"]\s*\))/g;

/**
 * Type-only module statements, erased at compile time:
 *   import type { A } from "./x";   export type { A } from "./x";
 *   import type * as T from "./x";   import type D from "./x";
 */
export const TYPE_ONLY_STATEMENT_RE =
  /\b(?:import|export)\s+type\s+(?:\{[^}]*\}|\*\s+as\s+\w+|\w+)\s+from\s+['"][^'"]+['"]\s*;?/g;

/** Remove type-only import/export-from statements from TS source text. */
export function stripTypeOnlyStatements(src: string): string {
  return src.replace(TYPE_ONLY_STATEMENT_RE, "");
}

/**
 * Remove block comments, full-line `//` comments and trailing ` // ...`
 * comments so a `process.env.X` mentioned in prose is not counted as a read.
 * A `//` that directly follows a non-space character (for example the one in
 * "https://host") is left alone, so string literals are not truncated.
 */
export function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/(\s)\/\/[^\n"'`]*$/gm, "$1");
}

/**
 * Given an absolute TS file path, return all process.env var names it
 * references directly (dot and bracket forms), ignoring comments.
 */
export function envVarsInFile(absPath: string): Set<string> {
  const names = new Set<string>();
  let src: string;
  try {
    src = fs.readFileSync(absPath, "utf8");
  } catch (err) {
    // An unreadable file contributes no reads; the walk reports reachable
    // files only, so surface the cause instead of swallowing it.
    console.error(`env-scan: cannot read ${absPath}`, err);
    return names;
  }
  for (const m of stripComments(src).matchAll(PROCESS_ENV_RE)) {
    names.add((m[1] ?? m[2]) as string);
  }
  return names;
}

/**
 * Resolve a TS import specifier to an absolute file path.
 * Tries .ts, /index.ts, and bare (already has extension).
 */
export function resolveImport(
  fromFile: string,
  specifier: string,
): string | undefined {
  const dir = path.dirname(fromFile);
  const base = path.resolve(dir, specifier);
  for (const candidate of [
    base + ".ts",
    path.join(base, "index.ts"),
    base,
    base + ".js",
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Walk the runtime import graph of a TS file within backend/src/ and return,
 * for every process.env name reached, the files that read it.
 */
export function envReadSitesTransitive(
  entryFile: string,
): Map<string, Set<string>> {
  const visited = new Set<string>();
  const sites = new Map<string, Set<string>>();

  function walk(absPath: string): void {
    const real = fs.realpathSync(absPath);
    if (visited.has(real)) return;
    visited.add(real);

    // Only follow files under backend/src/ (skip node_modules, etc.).
    if (!real.startsWith(SRC_ROOT)) return;

    for (const v of envVarsInFile(real)) {
      if (!sites.has(v)) sites.set(v, new Set());
      sites.get(v)!.add(path.relative(SRC_ROOT, real));
    }

    let src: string;
    try {
      src = fs.readFileSync(real, "utf8");
    } catch (err) {
      console.error(`env-scan: cannot read ${real}`, err);
      return;
    }

    for (const m of stripTypeOnlyStatements(src).matchAll(LOCAL_IMPORT_RE)) {
      const spec = m[1] || m[2];
      const resolved = resolveImport(real, spec);
      if (resolved) walk(resolved);
    }
  }

  walk(entryFile);
  return sites;
}

/** Union of all process.env.X names reachable from `entryFile`. */
export function envVarsTransitive(entryFile: string): Set<string> {
  return new Set(envReadSitesTransitive(entryFile).keys());
}

/**
 * Resolve a CDK handler string (e.g. "document-upload-resolver.handler") to
 * the absolute path of the TS entry file under backend/src/lambda/.
 */
export function handlerToSourceFile(handler: string): string | undefined {
  // handler = "foo-bar.handler" → file = "foo-bar"
  // handler = "seed-blueprints/index.handler" → file = "seed-blueprints/index"
  const dotIdx = handler.lastIndexOf(".");
  if (dotIdx < 0) return undefined;
  const filePart = handler.substring(0, dotIdx);
  const candidate = path.join(SRC_ROOT, "lambda", filePart + ".ts");
  if (fs.existsSync(candidate)) return candidate;
  return undefined;
}

type CfnFunctionProps = {
  Properties?: {
    Handler?: string;
    Runtime?: string;
    Environment?: { Variables?: Record<string, unknown> };
  };
};

export interface LambdaEnvEntry {
  logicalId: string;
  handler: string;
  envKeys: Set<string>;
}

/** Node.js Lambda functions of a synthesized template with their env keys. */
export function extractLambdaEnvMap(template: Template): LambdaEnvEntry[] {
  const fns = template.findResources("AWS::Lambda::Function") as Record<
    string,
    CfnFunctionProps
  >;
  const results: LambdaEnvEntry[] = [];

  for (const [logicalId, resource] of Object.entries(fns)) {
    const handler = resource.Properties?.Handler;
    const runtime = resource.Properties?.Runtime ?? "";
    // Skip non-Node.js runtimes (Python lambdas are covered separately).
    if (!handler || !runtime.toString().startsWith("nodejs")) continue;

    const envVars = resource.Properties?.Environment?.Variables ?? {};
    results.push({
      logicalId,
      handler,
      envKeys: new Set(Object.keys(envVars)),
    });
  }
  return results;
}
