/**
 * Jest setupFiles entry — runs before each test suite's environment.
 *
 * Sets CITADEL_SKIP_BUNDLING and ENVIRONMENT defaults so that any jest
 * invocation (CI or local) never triggers a Docker build for Python layer
 * bundling.  The ??= operator ensures explicit env vars from CI or the
 * shell take precedence.
 *
 * The dedicated layer-import smoke test (arbiter-layer-import-smoke.test.ts)
 * opts back out by deleting CITADEL_SKIP_BUNDLING before its Docker checks.
 */
process.env.CITADEL_SKIP_BUNDLING ??= "1";
process.env.ENVIRONMENT ??= "test";

// CIT-557: PolicyManager and the knowledge-base adapter refuse to mint a role
// without its family's permissions boundary. These defaults let the suites that
// exercise role creation run; the boundary suites set, blank and unset them.
process.env.PERMISSIONS_BOUNDARY_ARN_AGENT ??=
  "arn:aws:iam::123456789012:policy/citadel-boundary-agent-test";
process.env.PERMISSIONS_BOUNDARY_ARN_DATASTORE ??=
  "arn:aws:iam::123456789012:policy/citadel-boundary-ds-test";
process.env.PERMISSIONS_BOUNDARY_ARN_INTEGRATION ??=
  "arn:aws:iam::123456789012:policy/citadel-boundary-int-test";
process.env.PERMISSIONS_BOUNDARY_ARN_IMPORT ??=
  "arn:aws:iam::123456789012:policy/citadel-boundary-imp-test";
