/**
 * Guard (CIT-466): agent-message-handler must not log conversation content.
 *
 * The handler's event carries the customer's message and metadata, and the
 * AgentCore response carries the agent's reply. A `console.*` call that
 * receives the event, the message, the metadata, the payload, a response, or a
 * caught error (whose message can echo any of them) writes that content to
 * CloudWatch Logs. Log ids, sizes, timings and the outcome instead, and use
 * `describeError(error)` for errors.
 *
 * Modelled on no-auth-logging.guard.test.ts (CIT-445).
 */
import * as fs from "fs";
import * as path from "path";
import * as ts from "typescript";

const HANDLER = path.resolve(__dirname, "..", "agent-message-handler.ts");

const CONSOLE_METHODS = ["log", "info", "debug", "warn", "error", "trace"];

/** Identifiers that hold, or can echo, conversation content. */
const CONTENT_IDENTIFIERS = new Set([
  "event",
  "detail",
  "message",
  "metadata",
  "payload",
  "prompt",
  "responseText",
  "fullResponse",
  "agentResponse",
  "response",
  "result",
  "chunk",
  "chunks",
  "chunkStr",
  "dataChunks",
  "lines",
  "data",
  "parsed",
  "sanitized",
  "sessionAttributes",
  "errorMessage",
  "error",
  "notifyError",
  "err",
  "body",
  "variables",
  "req",
  "descriptor",
  "record",
  "responseRecord",
  "errorRecord",
  "messageRecord",
  "progressRecord",
]);

/** The only property chains on a content identifier that are safe to log. */
const SAFE_CHAINS = new Set([
  "event.id",
  "event.detail?.projectId",
  "event.detail?.agentId",
  "event.detail?.messageId",
  "response.$metadata.httpStatusCode",
  "response.$metadata.requestId",
  "response.$metadata?.requestId",
  "response.contentType",
  "response.status",
  "messageRecord.id",
  "responseRecord.id",
  "progressRecord.id",
]);

/** Calls whose arguments are reduced to a safe description. */
const SAFE_WRAPPERS = new Set(["describeError"]);

function isSizeOnly(chain: string): boolean {
  // `responseText.length`, `agentResponse.length`: a size, not content.
  return /^[A-Za-z_$][\w$]*\.length$/.test(chain);
}

/**
 * Returns `file:line: snippet` for every console call that passes a
 * content-bearing identifier (other than a whitelisted id/size chain), uses
 * console in a way the detector cannot follow, or logs a template that
 * interpolates one.
 */
export function findContentLogging(fileName: string, source: string): string[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const hits: string[] = [];
  const hit = (node: ts.Node): void => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push(`${fileName}:${line + 1}: ${node.getText(sf).slice(0, 80)}`);
  };

  const isConsoleCall = (node: ts.Node): node is ts.CallExpression =>
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === "console" &&
    CONSOLE_METHODS.includes(node.expression.name.text);

  /** Identifier occurrences in `node` that leak content. */
  const leaksIn = (node: ts.Node): ts.Identifier[] => {
    const leaks: ts.Identifier[] = [];
    const visit = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        SAFE_WRAPPERS.has(n.expression.text)
      ) {
        return; // arguments are reduced to a safe description
      }
      if (ts.isIdentifier(n) && CONTENT_IDENTIFIERS.has(n.text)) {
        const parent = n.parent;
        // `{ message: x }` / `obj.message`: the NAME is not a value read.
        const isName =
          (ts.isPropertyAssignment(parent) && parent.name === n) ||
          (ts.isPropertyAccessExpression(parent) && parent.name === n) ||
          (ts.isPropertySignature(parent) && parent.name === n);
        if (!isName) {
          let top: ts.Node = n;
          while (
            ts.isPropertyAccessExpression(top.parent) &&
            top.parent.expression === top
          ) {
            top = top.parent;
          }
          const chain = top.getText(sf);
          if (!SAFE_CHAINS.has(chain) && !isSizeOnly(chain)) leaks.push(n);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return leaks;
  };

  const visit = (node: ts.Node): void => {
    if (isConsoleCall(node)) {
      if (node.arguments.some((a) => leaksIn(a).length > 0)) hit(node);
    } else if (
      // `const log = console.log` or `console` passed around escapes the
      // call-site analysis above.
      ts.isIdentifier(node) &&
      node.text === "console" &&
      !(
        ts.isPropertyAccessExpression(node.parent) &&
        node.parent.expression === node &&
        ts.isCallExpression(node.parent.parent) &&
        node.parent.parent.expression === node.parent
      )
    ) {
      hit(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

describe("agent-message-handler does not log conversation content (CIT-466)", () => {
  test("detector flags the event, the payload, responses, messages, metadata and raw errors", () => {
    const bad = [
      'console.log("e", JSON.stringify(event, null, 2));',
      'console.log("e", event);',
      'console.log("e", event.detail);',
      'console.log("e", event.detail.message);',
      'console.log("p", { payload: payload });',
      'console.log("p", { payload });',
      'console.log("r", fullResponse);',
      'console.log("r", responseText.substring(0, 200));',
      'console.log("r", agentResponse);',
      'console.log("m", metadata);',
      'console.log("m", message);',
      'console.log("s", JSON.stringify(sessionAttributes));',
      "console.error(error);",
      'console.error("failed", error);',
      'console.error("failed", { agentId, error });',
      'console.error("failed", error.message);',
      'console.error("failed", result);',
      "console.log(`got ${responseText}`);",
      "const log = console.log;",
      "const c = console;",
    ];
    for (const line of bad) {
      expect({ line, hits: findContentLogging("x.ts", line) }).toEqual({
        line,
        hits: [expect.stringContaining("x.ts:1")],
      });
    }
  });

  test("detector allows ids, sizes, timings and describeError", () => {
    const ok = [
      'console.log("e", event.detail?.projectId, event.detail?.messageId);',
      'console.log("e", { messageId: event.id });',
      'console.log("r", { responseChars: responseText.length });',
      'console.log("r", { statusCode: response.$metadata.httpStatusCode });',
      'console.log("r", { requestId: response.$metadata?.requestId });',
      'console.log("m", { message: "agent-message-handler completed" });',
      'console.error("failed", { agentId, ...describeError(error) });',
      "console.error(`failed for ${agentId}`);",
      'console.log("k", { keys: sessionAttributeKeys });',
    ];
    for (const line of ok) {
      expect({ line, hits: findContentLogging("x.ts", line) }).toEqual({
        line,
        hits: [],
      });
    }
  });

  test("agent-message-handler.ts passes the guard", () => {
    const source = fs.readFileSync(HANDLER, "utf8");
    expect(findContentLogging("agent-message-handler.ts", source)).toEqual([]);
  });
});
