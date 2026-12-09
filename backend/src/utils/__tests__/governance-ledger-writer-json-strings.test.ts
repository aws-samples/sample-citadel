/**
 * The ledger `details` sanitiser redacts secrets inside JSON-encoded string
 * values (CIT-747), at any encoding depth up to the unwrap bound, and fails
 * closed beyond it.
 */
import * as fc from "fast-check";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { writeAuditRow, type AuditRowInput } from "../governance-ledger-writer";
import { MAX_JSON_STRING_UNWRAP_DEPTH } from "../redact-json-string";

const ddbMock = mockClient(DynamoDBDocumentClient);

beforeEach(() => {
  ddbMock.reset();
  ddbMock.on(PutCommand).resolves({});
  process.env.GOVERNANCE_LEDGER_TABLE = "citadel-governance-ledger-test";
});
afterAll(() => {
  delete process.env.GOVERNANCE_LEDGER_TABLE;
});

const encode = (value: unknown, times: number): string => {
  let out: unknown = value;
  for (let i = 0; i < times; i++) out = JSON.stringify(out);
  return out as string;
};

function input(details: Record<string, unknown>): AuditRowInput {
  return {
    scope: "registry-approval",
    decision: "permit",
    requestingAgent: "registry-approval",
    targetAgent: "agent-record-1",
    reason: "Approved agent-record-1",
    orgId: "org-1",
    decidedBy: "user-sub-1",
    details,
  };
}

async function storedDetails(
  details: Record<string, unknown>,
): Promise<string> {
  await writeAuditRow(input(details));
  const item = ddbMock.commandCalls(PutCommand)[0].args[0].input.Item as Record<
    string,
    unknown
  >;
  return item.details as string;
}

describe("writeAuditRow details — JSON-encoded string values (CIT-747)", () => {
  test("redacts a secret key inside a single-encoded string", async () => {
    const raw = await storedDetails({
      body: encode({ password: "hunter2-ledger-1", ok: "yes" }, 1),
    });
    expect(raw).not.toContain("hunter2-ledger-1");
    const body = JSON.parse(JSON.parse(raw).body);
    expect(body).toEqual({ password: "[REDACTED]", ok: "yes" });
  });

  test("redacts a secret key inside a double-encoded string", async () => {
    const raw = await storedDetails({
      body: encode({ Authorization: "hunter2-ledger-2" }, 2),
    });
    expect(raw).not.toContain("hunter2-ledger-2");
  });

  test("redacts a mixed-case secret key", async () => {
    const raw = await storedDetails({
      ApiKey: "hunter2-ledger-3",
      PASSWORD: "x",
    });
    expect(raw).not.toContain("hunter2-ledger-3");
  });

  test("leaves plain strings unchanged", async () => {
    const raw = await storedDetails({ note: "approved by ops", n: "123" });
    expect(JSON.parse(raw)).toEqual({ note: "approved by ops", n: "123" });
  });

  test("replaces a string wrapped beyond the unwrap bound", async () => {
    const raw = await storedDetails({
      body: encode({ password: "hunter2-ledger-4" }, 12),
    });
    expect(raw).not.toContain("hunter2-ledger-4");
    expect(JSON.parse(raw)).toEqual({ body: "[REDACTED]" });
  });

  test("hostile input never throws", async () => {
    const deep = "[".repeat(50_000) + "]".repeat(50_000);
    await expect(
      writeAuditRow(input({ a: deep, b: "\\".repeat(4000) })),
    ).resolves.toEqual(expect.any(String));
  });

  test("property: no encoding depth up to the bound lets the secret through", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: MAX_JSON_STRING_UNWRAP_DEPTH + 4 }),
        fc.stringMatching(/^[a-z]{10,20}$/),
        async (times, secret) => {
          ddbMock.reset();
          ddbMock.on(PutCommand).resolves({});
          const raw = await storedDetails({
            body: encode({ nested: [{ password: secret }] }, times),
          });
          expect(raw).not.toContain(secret);
          if (times > MAX_JSON_STRING_UNWRAP_DEPTH) {
            expect(JSON.parse(raw)).toEqual({ body: "[REDACTED]" });
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});
