import * as fs from "fs";
import * as path from "path";

/**
 * Guard: every Lambda entry file that imports the role gate
 * (utils/write-gate.ts) must be listed in the SECOND esbuild command of
 * `build:lambda`, the one that does not mark `@aws-sdk/*` external.
 *
 * write-gate.ts imports RegistryService, which uses SDK clients that are not
 * in the Lambda runtime's bundled SDK, so a function built by the first
 * command (`--external:@aws-sdk/*`) fails at INIT with "Cannot find module"
 * the first time the gate is loaded. The second command lists its entry files
 * explicitly, so a newly gated resolver is easy to forget.
 */
describe("role-gated Lambda bundle guard", () => {
  const backendRoot = path.resolve(__dirname, "..");
  const lambdaDir = path.join(backendRoot, "src", "lambda");

  const pkg = JSON.parse(
    fs.readFileSync(path.join(backendRoot, "package.json"), "utf-8"),
  );
  const commands: string[] = (pkg.scripts["build:lambda"] as string)
    .split("&&")
    .map((c) => c.trim())
    .filter((c) => c.startsWith("esbuild "));

  // The pass that bundles the AWS SDK is the one without --external:@aws-sdk/*.
  const bundledSdkEntries = commands
    .filter((c) => !c.includes("--external:@aws-sdk/*"))
    .flatMap((c) => c.match(/src\/lambda\/[A-Za-z0-9_./-]+\.ts/g) ?? []);

  const gated = fs
    .readdirSync(lambdaDir)
    .filter((f) => f.endsWith(".ts"))
    .filter((f) =>
      /from\s+["']\.\.\/utils\/write-gate["']/.test(
        fs.readFileSync(path.join(lambdaDir, f), "utf-8"),
      ),
    );

  test("finds the role-gated resolvers and a bundled-SDK pass (sanity check on the parser)", () => {
    expect(gated).toEqual(
      expect.arrayContaining([
        "conversation-resolver.ts",
        "intake-consent-resolver.ts",
        "project-resolver.ts",
      ]),
    );
    expect(bundledSdkEntries.length).toBeGreaterThan(0);
  });

  test.each(gated)(
    "%s is built by the esbuild pass that bundles the AWS SDK",
    (file) => {
      expect(bundledSdkEntries).toContain(`src/lambda/${file}`);
    },
  );
});
