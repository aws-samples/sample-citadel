/**
 * Tests — backend VALID_ACTIONS matches the canonical consent_catalogue.json.
 */
import { jest, describe, it, expect } from "@jest/globals";
import * as fs from "fs";
import * as path from "path";

jest.mock("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: jest.fn(() => ({})),
}));
jest.mock("@aws-sdk/lib-dynamodb", () => ({
  DynamoDBDocumentClient: { from: () => ({ send: jest.fn() }) },
  GetCommand: jest.fn(),
  PutCommand: jest.fn(),
  ScanCommand: jest.fn(),
}));
jest.mock("../../utils/auth-event", () => ({
  requireCallerOrg: jest.fn(),
  extractOrgFromEvent: jest.fn(),
  OrgUnresolvedError: class extends Error {},
}));
jest.mock("../../utils/org-membership", () => ({
  lookupOwnerOrganization: jest.fn(),
}));

describe("intake-consent-resolver catalogue parity", () => {
  const CATALOGUE_PATH = path.resolve(
    __dirname,
    "../../../../service/agent_intake_single/tools/consent_catalogue.json",
  );

  it("consent_catalogue.json exists at the expected repo-relative path", () => {
    expect(fs.existsSync(CATALOGUE_PATH)).toBe(true);
  });

  it("VALID_ACTIONS matches the keys in consent_catalogue.json", () => {
    const json = JSON.parse(fs.readFileSync(CATALOGUE_PATH, "utf-8"));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { VALID_ACTIONS } = require("../intake-consent-resolver") as {
      VALID_ACTIONS: Set<string>;
    };
    expect(new Set(Object.keys(json))).toEqual(VALID_ACTIONS);
  });

  // CIT-720: the consent role table must keep matching the twin resolvers.
  describe("role rules match the twin resolvers", () => {
    const read = (rel: string): string =>
      fs.readFileSync(path.resolve(__dirname, rel), "utf-8");
    const squash = (text: string): string => text.replace(/\s+/g, " ");
    const PREDICATE =
      'isAdminFromEvent(event) || hasRoleFromEvent(event, "architect")';

    it("every consent action has a role rule", () => {
      const { VALID_ACTIONS, CONSENT_ACTION_RULES } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require("../intake-consent-resolver") as {
          VALID_ACTIONS: Set<string>;
          CONSENT_ACTION_RULES: Record<string, unknown>;
        };
      for (const action of VALID_ACTIONS) {
        expect(Object.keys(CONSENT_ACTION_RULES)).toContain(action);
      }
    });

    it("the fabrication actions use the predicate requestAgentCreation uses", () => {
      const twin = squash(read("../fabricator-request-resolver.ts"));
      const twinFn = twin.slice(
        twin.indexOf("function requireArchitectOrAdmin"),
      );
      expect(twinFn.slice(0, 400)).toContain(PREDICATE);
      // The shared predicate gives the twin's answer for every group set.
      const actual = jest.requireActual<
        typeof import("../../utils/auth-event")
      >("../../utils/auth-event");
      const groupSets = [
        [],
        ["admin"],
        ["architect"],
        ["developer"],
        ["project_manager"],
        ["org-admin"],
        ["viewer"],
        ["developer", "architect"],
        ["architect", "admin"],
        ["Architect"],
        ["architect-lite"],
      ];
      for (const groups of groupSets) {
        const event = { identity: { claims: { "cognito:groups": groups } } };
        expect({
          groups,
          got: actual.isArchitectOrAdminFromEvent(event),
        }).toEqual({
          groups,
          got:
            actual.isAdminFromEvent(event) ||
            actual.hasRoleFromEvent(event, "architect"),
        });
      }
      expect(
        actual.isArchitectOrAdminFromEvent({
          identity: { claims: { "cognito:groups": ["org-admin"] } },
        }),
      ).toBe(false);
    });

    it("the fabrication rule table lists exactly the actions whose twin is requestAgentCreation", () => {
      const json = JSON.parse(fs.readFileSync(CATALOGUE_PATH, "utf-8"));
      const { CONSENT_ACTION_RULES } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require("../intake-consent-resolver") as {
          CONSENT_ACTION_RULES: Record<string, string>;
        };
      const strict = Object.entries(CONSENT_ACTION_RULES)
        .filter(([, rule]) => rule === "architect_or_admin")
        .map(([action]) => action)
        .sort();
      expect(strict).toEqual(
        [
          "confirm_fabrication_plan",
          "plan_fabrication",
          "retry_failed_fabrication",
        ].sort(),
      );
      for (const action of strict) expect(json[action]).toBeDefined();
    });

    it("generate_process_blueprint uses the workflow create and publish gates of the workflow dispatch", () => {
      const gate = (action: string): RegExp =>
        new RegExp(
          `assertWriteAllowed\\("workflow", event, \\{ action: "${action}", appId: null,? \\}\\)`,
        );
      const twin = squash(read("../workflow-resolver.ts"));
      expect(twin).toMatch(
        new RegExp(`case "createWorkflow": return ${gate("create").source}`),
      );
      // publishWorkflow passes the stored app id; an intake blueprint has none.
      expect(twin).toMatch(
        /case "publishWorkflow": \{ const boundAppId = await storedWorkflowAppId\(args\.workflowId\); await assertWriteAllowed\("workflow", event, \{ action: "publish",/,
      );
      const mine = squash(read("../intake-consent-resolver.ts"));
      expect(mine).toMatch(gate("create"));
      expect(mine).toMatch(gate("publish"));
    });
  });
});
