/**
 * Call from a Code-tab save to the code validator Lambda (CIT-833).
 *
 * The validator is the Python allowlist checker of the fabricator
 * (arbiter/fabricator/code_validation.py), deployed as its own function with
 * no grant but logs. The save only records what it says: this call never
 * throws, and every way of not getting a well-formed answer (no function
 * name, a call error, a function error, a wrong shape, code over the size the
 * function accepts, a timeout) reads as `unchecked`, which the approval page
 * shows as "not checked". An answer of `error` is also `unchecked`.
 *
 * The code text is never logged.
 */
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import type { CodeValidatorResult } from "./code-validation-findings";

/** Same bound as arbiter/fabricator/code_validator_handler.py MAX_CODE_BYTES. */
export const VALIDATOR_MAX_CODE_BYTES = 4 * 1024 * 1024;
export const VALIDATOR_TIMEOUT_MS = 10_000;

const UNCHECKED: CodeValidatorResult = { status: "unchecked", findings: [] };

let client: LambdaClient | undefined;
function getClient(): LambdaClient {
  client ??= new LambdaClient({});
  return client;
}

function parseAnswer(payload: Uint8Array | undefined): CodeValidatorResult {
  if (!payload || payload.length === 0) return { ...UNCHECKED };
  let body: unknown;
  try {
    body = JSON.parse(Buffer.from(payload).toString("utf8"));
  } catch {
    return { ...UNCHECKED };
  }
  if (typeof body !== "object" || body === null) return { ...UNCHECKED };
  const { status, findings } = body as Record<string, unknown>;
  if (status === "passed") return { status: "passed", findings: [] };
  if (
    status === "findings" &&
    Array.isArray(findings) &&
    findings.every((f) => typeof f === "string")
  ) {
    return { status: "findings", findings: findings as string[] };
  }
  return { ...UNCHECKED };
}

/** Runs the validator on `code`. Never throws. */
export async function validateAgentCode(
  code: string,
): Promise<CodeValidatorResult> {
  const functionName = process.env.CODE_VALIDATOR_FUNCTION;
  if (!functionName) {
    console.warn("code validator: CODE_VALIDATOR_FUNCTION is not set");
    return { ...UNCHECKED };
  }
  if (Buffer.byteLength(code, "utf8") > VALIDATOR_MAX_CODE_BYTES) {
    console.warn("code validator: code is over the size the validator accepts");
    return { ...UNCHECKED };
  }
  try {
    const response = await getClient().send(
      new InvokeCommand({
        FunctionName: functionName,
        InvocationType: "RequestResponse",
        Payload: Buffer.from(JSON.stringify({ code }), "utf8"),
      }),
      { abortSignal: AbortSignal.timeout(VALIDATOR_TIMEOUT_MS) },
    );
    if (response.FunctionError) {
      console.warn("code validator: function error", response.FunctionError);
      return { ...UNCHECKED };
    }
    return parseAnswer(response.Payload);
  } catch (err) {
    console.warn(
      "code validator: call failed",
      err instanceof Error ? err.name : "error",
    );
    return { ...UNCHECKED };
  }
}
