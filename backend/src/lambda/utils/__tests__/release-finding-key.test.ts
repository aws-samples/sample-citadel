/**
 * release-finding-key.test.ts — the shared ledger key of the release
 * promotion findings (CIT-754). A retry of one promotion attempt keeps its
 * id; a later attempt (another pointer version) or another approver gets a
 * new one; the gate's id and the approval's id never collide.
 */
import { releaseFindingId, type ReleaseFindingKeyInput } from "../release-finding-key";

function key(
  overrides: Partial<ReleaseFindingKeyInput> = {},
): ReleaseFindingKeyInput {
  return {
    orgId: "org-1",
    agentTargetId: "agent-1",
    environment: "PROD",
    releaseId: "release-1",
    decision: "permit",
    decidedBy: "user-a",
    expectedPointerVersion: 3,
    ...overrides,
  };
}

describe("releaseFindingId", () => {
  test("the same attempt (same pointer version, same decider) gives the same id", () => {
    expect(releaseFindingId(key())).toBe(releaseFindingId(key()));
  });

  test("a different pointer version gives a different id", () => {
    expect(releaseFindingId(key({ expectedPointerVersion: 5 }))).not.toBe(
      releaseFindingId(key()),
    );
  });

  test("a different decider gives a different id", () => {
    expect(releaseFindingId(key({ decidedBy: "user-b" }))).not.toBe(
      releaseFindingId(key()),
    );
  });

  test("no pointer yet (null) differs from every numeric version", () => {
    const none = releaseFindingId(key({ expectedPointerVersion: null }));
    expect(none).not.toBe(releaseFindingId(key({ expectedPointerVersion: 0 })));
    expect(none).not.toBe(releaseFindingId(key({ expectedPointerVersion: 1 })));
  });

  test("the approval kind never collides with the gate's id for the same attempt", () => {
    expect(releaseFindingId(key({ kind: "approval" }))).not.toBe(
      releaseFindingId(key()),
    );
  });

  test.each([
    ["orgId", { orgId: "org-2" }],
    ["agentTargetId", { agentTargetId: "agent-2" }],
    ["environment", { environment: "STAGING" as const }],
    ["releaseId", { releaseId: "release-2" }],
    ["decision", { decision: "deny" }],
  ])("a different %s gives a different id", (_name, override) => {
    expect(releaseFindingId(key(override))).not.toBe(releaseFindingId(key()));
  });
});
