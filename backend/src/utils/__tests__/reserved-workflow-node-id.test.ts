/**
 * Unit tests for isReservedWorkflowNodeId / RESERVED_WORKFLOW_NODE_IDS
 * (finding 679abf74).
 *
 * This set is a second, independent copy of
 * arbiter/supervisor/index.py's RESERVED_WORKFLOW_TRACKING_KEYS — there is
 * no module shared between the TypeScript backend and the Python arbiter —
 * so these tests pin the exact literal strings the Python side also
 * pins (arbiter/common/workflow_tracking.py), to catch the two sides
 * drifting out of sync. CIT-563 added `createdAt`, `ttl` and
 * `orchestrationId` (tracking-row stamps read by the supervisor watchdog).
 */

import * as fs from "fs";
import * as path from "path";
import {
  isReservedWorkflowNodeId,
  RESERVED_WORKFLOW_NODE_IDS,
} from "../validation";

describe("RESERVED_WORKFLOW_NODE_IDS", () => {
  test("is exactly the keys the arbiter supervisor reserves", () => {
    expect([...RESERVED_WORKFLOW_NODE_IDS].sort()).toEqual(
      ["createdAt", "data", "orchestrationId", "requestId", "ttl"].sort(),
    );
  });

  test("matches RESERVED_WORKFLOW_TRACKING_KEYS in the Python source of truth", () => {
    const py = fs.readFileSync(
      path.resolve(
        __dirname,
        "../../../../arbiter/common/workflow_tracking.py",
      ),
      "utf8",
    );
    const body = py.match(
      /RESERVED_WORKFLOW_TRACKING_KEYS = frozenset\(\s*\{([^}]*)\}\s*\)/,
    )?.[1];
    expect(body).toBeDefined();
    const pyKeys = [...(body as string).matchAll(/"([^"]+)"/g)].map(
      (m) => m[1],
    );
    expect([...RESERVED_WORKFLOW_NODE_IDS].sort()).toEqual(pyKeys.sort());
  });
});

describe("isReservedWorkflowNodeId", () => {
  test.each(RESERVED_WORKFLOW_NODE_IDS)(
    "returns true for reserved key %p",
    (reserved) => {
      expect(isReservedWorkflowNodeId(reserved)).toBe(true);
    },
  );

  test("returns false for an ordinary agent name", () => {
    expect(isReservedWorkflowNodeId("my-agent")).toBe(false);
  });

  test("returns false for undefined", () => {
    expect(isReservedWorkflowNodeId(undefined)).toBe(false);
  });

  test("returns false for an empty string", () => {
    expect(isReservedWorkflowNodeId("")).toBe(false);
  });

  test("is case-sensitive: 'Data' and 'REQUESTID' are not reserved", () => {
    expect(isReservedWorkflowNodeId("Data")).toBe(false);
    expect(isReservedWorkflowNodeId("REQUESTID")).toBe(false);
  });

  test("returns false for a superstring of a reserved key", () => {
    expect(isReservedWorkflowNodeId("metadata")).toBe(false);
    expect(isReservedWorkflowNodeId("requestId2")).toBe(false);
  });
});
