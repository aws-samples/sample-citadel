/**
 * CIT-649 — the governance ledger TTL is a validated per-environment setting.
 *
 * `LEDGER_RETENTION_DAYS` is read at synth time (default 365, an integer from
 * 30 to 3650) and set as an environment variable on every Lambda function that
 * writes a ledger row or an approval grant. This suite pins:
 *   - the synth-time validation (an invalid value fails the synth);
 *   - that each writer function receives the variable, with the configured
 *     value, and that no other function does;
 *   - that the default synth sets 365.
 *
 * The runtime side (a non-default value changes the ttl each writer stamps) is
 * covered by src/lambda/__tests__/ledger-writers-retention-setting.test.ts and
 * arbiter/governance/__tests__/test_ledger_retention.py.
 */
import { Template } from "aws-cdk-lib/assertions";
import {
  scaffoldArbiterStubs,
  scaffoldBackendAssetDirs,
  scaffoldServiceDockerfiles,
} from "./helpers/scaffold-stub-assets";

scaffoldBackendAssetDirs([
  "dist/lambda",
  "src/schema",
  "src/lambda/cognito-secret-handler",
  "src/lambda/seed-admin-user",
  "src/lambda/seed-organizations",
]);
scaffoldServiceDockerfiles();
scaffoldArbiterStubs();

import {
  ledgerRetentionEnv,
  resolveLedgerRetentionDays,
} from "../lib/ledger-retention-config";
import { synthAllStacks } from "./helpers/synth-all-stacks";

jest.setTimeout(240000);

const SETTING = "LEDGER_RETENTION_DAYS";

/**
 * Every Node.js function that writes a ledger row or an approval grant, by
 * stack. The list is the PR's list of writers: a function that starts or stops
 * writing must be added or removed here.
 */
const NODE_WRITERS: Record<string, string[]> = {
  backend: [
    "agent-config-resolver.handler",
    "tool-config-resolver.handler",
    "user-management-resolver.handler",
    "organization-resolver.handler",
    "workflow-resolver.handler",
    "datastore-resolver.handler",
  ],
  registry: ["registry-agent-record-resolver.handler"],
  gateway: ["app-publish-handler.handler"],
  governance: [
    "environment-release-pointer-resolver.handler",
    "agent-release-rollback-evaluator.handler",
  ],
  services: ["intake-orchestration-resolver.handler"],
  telemetry: ["eval-drift-finding-writer.handler"],
  arbiter: [
    "tool-approval-resolver.handler",
    "approval-policy-resolver.handler",
    "cap-docparse-broker.handler",
    "cap-mail-broker.handler",
    // CIT-785: every capability broker writes a ledger row per call.
    "cap-http-broker.handler",
    // CIT-788: the MCP broker writes one too.
    "cap-mcp-broker.handler",
  ],
};

/** Python writers (arbiter/governance/ledger.py, tool_approval.py), by logical id prefix. */
const PYTHON_WRITER_PREFIXES = [
  "WorkerAgentWrapper",
  "SupervisorAgent",
  "OrchestrationWatchdogFunction",
  // CIT-681: the design-assessment gate writes a finding for a request with
  // no Project id.
  "FabricatorAgent",
  // CIT-817: the step runner's authority gate writes one finding per node
  // dispatch.
  "StepRunnerFunction",
];

type FnResource = {
  Properties?: {
    Handler?: string;
    Environment?: { Variables?: Record<string, unknown> };
  };
};

function functionsOf(template: Template): Record<string, FnResource> {
  return template.findResources("AWS::Lambda::Function") as Record<
    string,
    FnResource
  >;
}

function settingOf(fn: FnResource): unknown {
  return fn.Properties?.Environment?.Variables?.[SETTING];
}

describe("resolveLedgerRetentionDays (synth-time validation)", () => {
  test.each([
    [{}, 365],
    [{ [SETTING]: "" }, 365],
    [{ [SETTING]: "30" }, 30],
    [{ [SETTING]: "730" }, 730],
    [{ [SETTING]: "3650" }, 3650],
  ])("%j resolves to %i", (env, expected) => {
    expect(resolveLedgerRetentionDays(env)).toBe(expected);
  });

  test.each(["abc", "29", "3651", "0", "-1", "1.5", " 365", "1e3"])(
    "fails the synth for %p with a message naming the setting and the bounds",
    (raw) => {
      expect(() => resolveLedgerRetentionDays({ [SETTING]: raw })).toThrow(
        /LEDGER_RETENTION_DAYS.*30.*3650/s,
      );
    },
  );

  test("ledgerRetentionEnv carries the resolved value as a string", () => {
    expect(ledgerRetentionEnv({ [SETTING]: "730" })).toEqual({
      [SETTING]: "730",
    });
    expect(ledgerRetentionEnv({})).toEqual({ [SETTING]: "365" });
  });

  test("ledgerRetentionEnv fails for an invalid value", () => {
    expect(() => ledgerRetentionEnv({ [SETTING]: "abc" })).toThrow(
      /LEDGER_RETENTION_DAYS/,
    );
  });
});

describe("the stacks pass the setting to every ledger writer function", () => {
  let savedSkipBundling: string | undefined;
  let savedHostUrl: string | undefined;
  let savedSetting: string | undefined;

  beforeAll(() => {
    savedSkipBundling = process.env.CITADEL_SKIP_BUNDLING;
    savedHostUrl = process.env.HOST_URL;
    savedSetting = process.env[SETTING];
    process.env.CITADEL_SKIP_BUNDLING = "1";
    delete process.env.HOST_URL;
  });

  afterAll(() => {
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    restore("CITADEL_SKIP_BUNDLING", savedSkipBundling);
    restore("HOST_URL", savedHostUrl);
    restore(SETTING, savedSetting);
  });

  function allTemplates(): Record<string, Template> {
    const { templates, backend } = synthAllStacks();
    return { backend, ...templates };
  }

  function carriers(templates: Record<string, Template>): string[] {
    const out: string[] = [];
    for (const [stack, template] of Object.entries(templates)) {
      for (const [id, fn] of Object.entries(functionsOf(template))) {
        if (settingOf(fn) !== undefined) {
          out.push(`${stack}:${fn.Properties?.Handler}:${id}`);
        }
      }
    }
    return out.sort();
  }

  test.each([
    ["a non-default value", "730"],
    ["the lower bound", "30"],
    ["the upper bound", "3650"],
  ])("sets %s on every writer function", (_label, value) => {
    process.env[SETTING] = value;
    const templates = allTemplates();

    for (const [stack, handlers] of Object.entries(NODE_WRITERS)) {
      const fns = Object.values(functionsOf(templates[stack]));
      for (const handler of handlers) {
        const matches = fns.filter((f) => f.Properties?.Handler === handler);
        expect({ stack, handler, found: matches.length > 0 }).toEqual({
          stack,
          handler,
          found: true,
        });
        for (const fn of matches) expect(settingOf(fn)).toBe(value);
      }
    }
    for (const prefix of PYTHON_WRITER_PREFIXES) {
      const entry = Object.entries(functionsOf(templates.arbiter)).find(
        ([id]) => id.startsWith(prefix),
      );
      expect({ prefix, found: entry !== undefined }).toEqual({
        prefix,
        found: true,
      });
      expect(settingOf(entry![1])).toBe(value);
    }
  });

  test("sets 365 on every writer function when the setting is unset", () => {
    delete process.env[SETTING];
    const templates = allTemplates();
    const found = carriers(templates);
    expect(found.length).toBe(
      Object.values(NODE_WRITERS).flat().length + PYTHON_WRITER_PREFIXES.length,
    );
    for (const [stack, template] of Object.entries(templates)) {
      for (const fn of Object.values(functionsOf(template))) {
        if (settingOf(fn) !== undefined) {
          expect({ stack, value: settingOf(fn) }).toEqual({
            stack,
            value: "365",
          });
        }
      }
    }
  });

  test("an empty setting means 365 as well", () => {
    process.env[SETTING] = "";
    const templates = allTemplates();
    for (const fn of Object.values(functionsOf(templates.backend))) {
      if (settingOf(fn) !== undefined) expect(settingOf(fn)).toBe("365");
    }
  });

  test("no function outside the writer list receives the setting", () => {
    process.env[SETTING] = "730";
    const templates = allTemplates();
    const expectedHandlers = new Set(
      Object.entries(NODE_WRITERS).flatMap(([stack, handlers]) =>
        handlers.map((h) => `${stack}:${h}`),
      ),
    );
    const unexpected = carriers(templates).filter((entry) => {
      const [stack, handler, id] = entry.split(":");
      if (expectedHandlers.has(`${stack}:${handler}`)) return false;
      return !(
        stack === "arbiter" &&
        PYTHON_WRITER_PREFIXES.some((p) => id.startsWith(p))
      );
    });
    expect(unexpected).toEqual([]);
  });

  test("an invalid value fails the synth with a clear message", () => {
    process.env[SETTING] = "abc";
    expect(() => synthAllStacks()).toThrow(
      /Invalid LEDGER_RETENTION_DAYS 'abc'.*30.*3650/s,
    );
  });

  test("a value below the lower bound fails the synth", () => {
    process.env[SETTING] = "7";
    expect(() => synthAllStacks()).toThrow(/LEDGER_RETENTION_DAYS/);
  });

  test("a value above the upper bound fails the synth", () => {
    process.env[SETTING] = "3651";
    expect(() => synthAllStacks()).toThrow(/LEDGER_RETENTION_DAYS/);
  });
});
