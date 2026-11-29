/**
 * Guard: resolver code must not write the caller's credentials to logs.
 *
 * AppSync forwards the bearer token in `event.request.headers.authorization`.
 * A `console.*` call that receives the request headers, an authorization
 * value, or an ID/access token writes a live JWT to CloudWatch. Use `redactingLogger` from
 * ../../utils/redact-auth instead.
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const LAMBDA_DIR = path.resolve(__dirname, "..");

const SENSITIVE =
  /request\.headers|\.headers\b|\bauthorization\b|\bidToken\b|\baccessToken\b/i;

export function findLeakyConsoleCalls(
  fileName: string,
  source: string,
): string[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "console" &&
      ["log", "info", "debug", "warn", "error"].includes(
        node.expression.name.text,
      )
    ) {
      const args = node.arguments.map((a) => a.getText(sf)).join(", ");
      if (SENSITIVE.test(args)) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        hits.push(`${fileName}:${line + 1}: ${node.getText(sf).slice(0, 80)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

const CONSOLE_METHODS = ["log", "info", "debug", "warn", "error"];

/**
 * Flags console calls that log the whole handler event: a bare `event`
 * argument or `JSON.stringify(event ...)`. For AppSync resolvers the event
 * carries request.headers.authorization (the caller's JWT) and every
 * argument. Log `summarizeAppSyncEvent(event)` or `redactAuth(...)` instead.
 */
export function findFullEventLogging(
  fileName: string,
  source: string,
): string[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const isEventIdent = (n: ts.Node): boolean =>
    ts.isIdentifier(n) && n.text === "event";
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "console" &&
      CONSOLE_METHODS.includes(node.expression.name.text)
    ) {
      const leaky = node.arguments.some(
        (a) =>
          isEventIdent(a) ||
          (ts.isCallExpression(a) &&
            a.expression.getText(sf) === "JSON.stringify" &&
            a.arguments.length > 0 &&
            isEventIdent(a.arguments[0])),
      );
      if (leaky) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        hits.push(`${fileName}:${line + 1}: ${node.getText(sf).slice(0, 80)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/**
 * Handlers allowed to log their whole event. Every entry is a non-AppSync
 * trigger: its event never carries a caller bearer token. Adding an AppSync
 * resolver here is a bug; use summarizeAppSyncEvent instead.
 */
const FULL_EVENT_LOGGING_ALLOWLIST: Record<string, string> = {
  "agent-message-handler.ts":
    "EventBridge message.sent_to_agent; no caller JWT",
  "app-component-registration-handler.ts": "EventBridge fabrication event",
  "chatter-publisher.ts": "EventBridge event; no caller JWT",
  "design-progress-notifier.ts": "EventBridge design.progress.updated",
  "fabrication-event-handler.ts": "EventBridge fabrication event",
  "gateway-registration-handler.ts": "EventBridge integration event",
  "pdf-created-notifier.ts": "S3 object-created event",
  "project-progress-updater.ts": "internal progress event from the platform",
  "registry-provisioner.ts": "CloudFormation custom resource event",
  "registry-sync.ts": "EventBridge registry event",
  "seed-blueprints/index.ts": "CloudFormation custom resource event",
  "seed-eval-suites/index.ts": "CloudFormation custom resource event",
  "seed-model-catalog/index.ts": "CloudFormation custom resource event",
  "seed-smoke-echo-tool/index.ts": "CloudFormation custom resource event",
};

function listSources(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "__tests__" || e.name === "node_modules") continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listSources(p));
    else if (/\.ts$/.test(e.name) && !/\.d\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("no credential logging in lambda sources", () => {
  test("detector flags console calls that pass headers, authorization or tokens", () => {
    const bad = [
      'console.log("h", event.request.headers);',
      'console.log("a", authorization);',
      'console.error("t", idToken);',
    ];
    for (const line of bad) {
      expect(findLeakyConsoleCalls("x.ts", line)).toHaveLength(1);
    }
    expect(
      findLeakyConsoleCalls("x.ts", 'console.log("ok", event.arguments.id);'),
    ).toHaveLength(0);
  });

  test("full-event detector flags bare event and JSON.stringify(event)", () => {
    const bad = [
      'console.log("e", JSON.stringify(event, null, 2));',
      'console.log("e", JSON.stringify(event));',
      'console.info("e", event);',
      "console.error(event);",
    ];
    for (const line of bad) {
      expect(findFullEventLogging("x.ts", line)).toHaveLength(1);
    }
    const ok = [
      'console.log("e", JSON.stringify(summarizeAppSyncEvent(event)));',
      'console.log("e", JSON.stringify(redactAuth(event)));',
      'console.log("e", event.info.fieldName);',
      "const body = JSON.stringify(event.detail);",
    ];
    for (const line of ok) {
      expect(findFullEventLogging("x.ts", line)).toHaveLength(0);
    }
  });

  test("full-event allowlist entries exist and carry a reason", () => {
    for (const [file, reason] of Object.entries(FULL_EVENT_LOGGING_ALLOWLIST)) {
      expect(reason.length).toBeGreaterThan(5);
      expect(fs.existsSync(path.join(LAMBDA_DIR, file))).toBe(true);
    }
  });

  test("no lambda source logs the whole event outside the allowlist", () => {
    const hits = listSources(LAMBDA_DIR)
      .filter(
        (f) => !(path.relative(LAMBDA_DIR, f) in FULL_EVENT_LOGGING_ALLOWLIST),
      )
      .flatMap((f) =>
        findFullEventLogging(
          path.relative(LAMBDA_DIR, f),
          fs.readFileSync(f, "utf8"),
        ),
      );
    expect(hits).toEqual([]);
  });

  test("no lambda source passes credentials to console", () => {
    const hits = listSources(LAMBDA_DIR).flatMap((f) =>
      findLeakyConsoleCalls(
        path.relative(LAMBDA_DIR, f),
        fs.readFileSync(f, "utf8"),
      ),
    );
    expect(hits).toEqual([]);
  });
});
