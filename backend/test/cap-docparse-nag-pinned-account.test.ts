/**
 * CIT-787: the cdk-nag IAM5 acknowledgement for the cap-docparse broker's
 * sts:AssumeRole on the read-only twin roles (citadel-ds-ro-*) must match when
 * the stack's account is pinned, as in the CI synth (CDK_DEFAULT_ACCOUNT), not
 * only when it is a token. Nothing here deploys or calls AWS.
 */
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

import { synthAllStacks } from "./helpers/synth-all-stacks";

test("a pinned-account synth reports no unacknowledged IAM5 finding on the twin role family", () => {
  let message = "";
  try {
    synthAllStacks({ account: "000000000000", nag: true });
  } catch (err) {
    message = String((err as Error).message);
  }
  const twinFindings = message
    .split("\n")
    .filter((line) => line.includes("role/citadel-ds-ro-"));
  expect(twinFindings).toEqual([]);
}, 120000);
