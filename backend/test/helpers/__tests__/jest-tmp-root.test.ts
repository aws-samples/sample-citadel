/**
 * Run-scoped temp root for the jest suite.
 *
 * aws-cdk-lib creates `$TMPDIR/cdk.out<random>` for every `new App()` that has
 * no explicit `outdir`, and nothing removes those directories. The jest
 * globalSetup points TMPDIR at a per-run directory and the globalTeardown
 * deletes it, unless CITADEL_KEEP_TEST_TMP is set.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const setup = require("../../../jest-global-setup.js");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const teardown = require("../../../jest-global-teardown.js");

describe("jest run-scoped temp root", () => {
  const saved = { ...process.env };
  let parent: string;

  beforeEach(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), "jest-tmp-root-test-"));
    process.env.TMPDIR = parent;
    delete process.env.CITADEL_KEEP_TEST_TMP;
    delete process.env.CITADEL_JEST_TMP_ROOT;
  });

  afterEach(() => {
    process.env = { ...saved };
    fs.rmSync(parent, { recursive: true, force: true });
  });

  it("points TMPDIR at a new directory inside the original TMPDIR", async () => {
    await setup();
    const root = process.env.CITADEL_JEST_TMP_ROOT as string;
    expect(path.dirname(root)).toBe(parent);
    expect(process.env.TMPDIR).toBe(root);
  });

  it("removes the run root and everything in it on teardown", async () => {
    await setup();
    const root = process.env.CITADEL_JEST_TMP_ROOT as string;
    fs.mkdirSync(path.join(root, "cdk.outAbC123"));
    fs.writeFileSync(path.join(root, "cdk.outAbC123", "a.json"), "{}");
    await teardown();
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(parent)).toBe(true);
  });

  it("keeps the run root when CITADEL_KEEP_TEST_TMP is set", async () => {
    process.env.CITADEL_KEEP_TEST_TMP = "1";
    await setup();
    expect(process.env.CITADEL_JEST_TMP_ROOT).toBeUndefined();
    expect(process.env.TMPDIR).toBe(parent);
    expect(fs.readdirSync(parent)).toEqual([]);
    await teardown();
    expect(fs.existsSync(parent)).toBe(true);
  });

  it("teardown is a no-op when setup never ran", async () => {
    await expect(teardown()).resolves.toBeUndefined();
    expect(fs.existsSync(parent)).toBe(true);
  });

  it("refuses to delete a root that is not a citadel-jest directory", async () => {
    process.env.CITADEL_JEST_TMP_ROOT = parent;
    await teardown();
    expect(fs.existsSync(parent)).toBe(true);
  });
});
