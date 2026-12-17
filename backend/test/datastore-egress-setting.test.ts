/**
 * CIT-858: the data-store egress allowlist is a validated deploy-time setting.
 *
 * `DATASTORE_EGRESS_ALLOWLIST` is read at synth time (a JSON array of
 * `{host|cidr, ports}` entries, default empty) and set as an environment
 * variable on the two functions that run the data-store connection tests: the
 * data store resolver (BackendStack) and the health monitor (ServicesStack). A
 * tenant cannot set it. An invalid value fails the synth.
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

import { datastoreEgressEnv } from "../lib/datastore-egress-config";
import { synthAllStacks } from "./helpers/synth-all-stacks";

jest.setTimeout(240000);

const SETTING = "DATASTORE_EGRESS_ALLOWLIST";
const VALID = JSON.stringify([
  { host: "db.corp.example", ports: [5432] },
  { cidr: "10.20.0.0/24", ports: [5432, 6379] },
]);

describe("datastoreEgressEnv (synth-time validation)", () => {
  test.each([
    [{}],
    [{ [SETTING]: "" }],
    [{ [SETTING]: "  " }],
    [{ [SETTING]: "[]" }],
  ])("%j means public destinations only", (env) => {
    expect(datastoreEgressEnv(env)).toEqual({ [SETTING]: "[]" });
  });

  test("carries a valid list, normalised", () => {
    const out = datastoreEgressEnv({ [SETTING]: ` ${VALID} ` });
    expect(JSON.parse(out[SETTING])).toEqual(JSON.parse(VALID));
  });

  test.each([
    "{",
    "{}",
    '[{"host":"*.corp.example","ports":[5432]}]',
    '[{"cidr":"10.0.0.0/33","ports":[5432]}]',
    '[{"host":"db.corp.example"}]',
    '[{"host":"db.corp.example","ports":[0]}]',
  ])("fails the synth for %p with a message naming the setting", (raw) => {
    expect(() => datastoreEgressEnv({ [SETTING]: raw })).toThrow(
      /DATASTORE_EGRESS_ALLOWLIST/,
    );
  });
});

describe("the stacks pass the allowlist to the connection-test functions only", () => {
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

  type Fn = {
    Properties?: {
      Handler?: string;
      Environment?: { Variables?: Record<string, unknown> };
    };
  };

  function carriers(template: Template): Array<[string, unknown]> {
    const out: Array<[string, unknown]> = [];
    const fns = template.findResources("AWS::Lambda::Function") as Record<
      string,
      Fn
    >;
    for (const fn of Object.values(fns)) {
      const v = fn.Properties?.Environment?.Variables?.[SETTING];
      if (v !== undefined) out.push([String(fn.Properties?.Handler), v]);
    }
    return out.sort((a, b) => a[0].localeCompare(b[0]));
  }

  test("a configured list reaches the data store resolver and the health monitor", () => {
    process.env[SETTING] = VALID;
    const { templates, backend } = synthAllStacks();
    expect(carriers(backend).map(([h]) => h)).toEqual([
      "datastore-resolver.handler",
    ]);
    expect(carriers(templates.services).map(([h]) => h)).toEqual([
      "health-monitor.handler",
    ]);
    for (const [, value] of [
      ...carriers(backend),
      ...carriers(templates.services),
    ]) {
      expect(JSON.parse(String(value))).toEqual(JSON.parse(VALID));
    }
  });

  test("no other stack's function receives it", () => {
    process.env[SETTING] = VALID;
    const { templates } = synthAllStacks();
    for (const key of [
      "registry",
      "governance",
      "gateway",
      "telemetry",
      "arbiter",
    ] as const) {
      expect({ key, carriers: carriers(templates[key]) }).toEqual({
        key,
        carriers: [],
      });
    }
  });

  test("an unset setting gives an empty list: public destinations only", () => {
    delete process.env[SETTING];
    const { templates, backend } = synthAllStacks();
    for (const [, value] of [
      ...carriers(backend),
      ...carriers(templates.services),
    ]) {
      expect(value).toBe("[]");
    }
    expect(carriers(backend)).toHaveLength(1);
    expect(carriers(templates.services)).toHaveLength(1);
  });

  test("an invalid value fails the synth", () => {
    process.env[SETTING] = '[{"host":"*","ports":[1]}]';
    expect(() => synthAllStacks()).toThrow(/DATASTORE_EGRESS_ALLOWLIST/);
  });
});
