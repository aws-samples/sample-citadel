/**
 * canRunOrgLevelWorkflow mirrors the backend write gate: running, cancelling
 * or resuming an organisation-level workflow needs registry:update, which the
 * architect and admin roles hold (backend/src/utils/write-gate.ts, auth.ts).
 */
import {
  canRunOrgLevelWorkflow,
  isOrgLevelWorkflow,
  ORG_LEVEL_WORKFLOW_ACTION_DISABLED_MESSAGE,
  ORG_LEVEL_WORKFLOW_UNPUBLISH_DISABLED_MESSAGE,
} from "../orgWorkflowRoleGate";

describe("canRunOrgLevelWorkflow", () => {
  it("allows an architect", () => {
    expect(canRunOrgLevelWorkflow(["architect"])).toBe(true);
  });

  it("allows an admin", () => {
    expect(canRunOrgLevelWorkflow(["admin"])).toBe(true);
  });

  it("allows a user who holds a qualifying role among others", () => {
    expect(canRunOrgLevelWorkflow(["developer", "architect"])).toBe(true);
  });

  it.each(["developer", "project_manager", "viewer", ""])(
    "refuses the %p role",
    (role) => {
      expect(canRunOrgLevelWorkflow([role])).toBe(false);
    },
  );

  it("refuses when there are no roles", () => {
    expect(canRunOrgLevelWorkflow([])).toBe(false);
  });

  it("refuses null and undefined roles", () => {
    expect(canRunOrgLevelWorkflow(null)).toBe(false);
    expect(canRunOrgLevelWorkflow(undefined)).toBe(false);
  });

  it("matches role names exactly, not by substring or case", () => {
    expect(canRunOrgLevelWorkflow(["Admin"])).toBe(false);
    expect(canRunOrgLevelWorkflow(["architects"])).toBe(false);
    expect(canRunOrgLevelWorkflow(["not-admin"])).toBe(false);
  });
});

describe("isOrgLevelWorkflow", () => {
  it("is true when the workflow has no app", () => {
    expect(isOrgLevelWorkflow(null)).toBe(true);
    expect(isOrgLevelWorkflow(undefined)).toBe(true);
    expect(isOrgLevelWorkflow("")).toBe(true);
  });

  it("is false when the workflow belongs to an app", () => {
    expect(isOrgLevelWorkflow("app-1")).toBe(false);
  });
});

describe("ORG_LEVEL_WORKFLOW_ACTION_DISABLED_MESSAGE", () => {
  it("is the agreed tooltip text", () => {
    expect(ORG_LEVEL_WORKFLOW_ACTION_DISABLED_MESSAGE).toBe(
      "Organisation-level workflows can be run by architects and admins",
    );
  });
});

describe("ORG_LEVEL_WORKFLOW_UNPUBLISH_DISABLED_MESSAGE", () => {
  it("is the agreed tooltip text, distinct from the run message", () => {
    expect(ORG_LEVEL_WORKFLOW_UNPUBLISH_DISABLED_MESSAGE).toBe(
      "Organisation-level workflows can be unpublished by architects and admins",
    );
    expect(ORG_LEVEL_WORKFLOW_UNPUBLISH_DISABLED_MESSAGE).not.toBe(
      ORG_LEVEL_WORKFLOW_ACTION_DISABLED_MESSAGE,
    );
  });
});
