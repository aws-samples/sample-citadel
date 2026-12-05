/**
 * CIT-618: `backend/.env.example` is copied verbatim by new deployers, so it
 * must not carry values that break a first deploy. The file is parsed with the
 * same loader bin/app.ts uses (`loadDotenvIfPresent`).
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { loadDotenvIfPresent } from "../lib/load-dotenv";
import { resolveHostUrl } from "../lib/host-url";
import { crossRegionPrefix } from "../lib/services-stack";

const EXAMPLE = path.resolve(__dirname, "..", ".env.example");
const KEYS = [
  "CDK_DEFAULT_REGION",
  "HOST_URL",
  "AGENT_MODEL",
  "EXTRACTION_MODEL",
] as const;

/** Parses the example file and returns the values it sets, leaving process.env as it was. */
function parseExample(file: string = EXAMPLE): Record<string, string> {
  const saved = new Map<string, string | undefined>(
    KEYS.map((k) => [k, process.env[k]]),
  );
  for (const k of KEYS) delete process.env[k];
  try {
    loadDotenvIfPresent(file);
    const out: Record<string, string> = {};
    for (const k of KEYS) {
      const v = process.env[k];
      if (v !== undefined) out[k] = v;
    }
    return out;
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe(".env.example (CIT-618)", () => {
  const values = parseExample();

  test("still sets CDK_DEFAULT_REGION", () => {
    expect(values.CDK_DEFAULT_REGION).toBeTruthy();
  });

  test("HOST_URL is absent or a real origin, never a placeholder", () => {
    expect(() => resolveHostUrl({ HOST_URL: values.HOST_URL })).not.toThrow();
    expect(values.HOST_URL ?? "").not.toMatch(/your-domain\.com/);
  });

  test.each(["AGENT_MODEL", "EXTRACTION_MODEL"] as const)(
    "%s is absent or starts with the CDK_DEFAULT_REGION prefix",
    (key) => {
      const value = values[key];
      if (value === undefined) return;
      expect(value.split(".")[0]).toBe(
        crossRegionPrefix(values.CDK_DEFAULT_REGION),
      );
    },
  );
});

describe("parseExample (bite proof)", () => {
  function withFile(body: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "env-example-"));
    const file = path.join(dir, ".env.example");
    fs.writeFileSync(file, body);
    return file;
  }

  test("sees an uncommented placeholder HOST_URL and a mismatched AGENT_MODEL", () => {
    const parsed = parseExample(
      withFile(
        [
          "CDK_DEFAULT_REGION=ap-southeast-2",
          "HOST_URL=https://your-domain.com",
          "AGENT_MODEL=us.anthropic.claude-sonnet-4-6",
        ].join("\n"),
      ),
    );
    expect(() => resolveHostUrl({ HOST_URL: parsed.HOST_URL })).toThrow();
    expect(parsed.AGENT_MODEL.split(".")[0]).not.toBe(
      crossRegionPrefix(parsed.CDK_DEFAULT_REGION),
    );
  });

  test("ignores commented-out lines and restores process.env", () => {
    process.env.HOST_URL = "https://keep.acme.io";
    try {
      const parsed = parseExample(
        withFile(
          "CDK_DEFAULT_REGION=us-west-2\n# HOST_URL=https://x.invalid\n",
        ),
      );
      expect(parsed.HOST_URL).toBeUndefined();
      expect(process.env.HOST_URL).toBe("https://keep.acme.io");
    } finally {
      delete process.env.HOST_URL;
    }
  });
});
