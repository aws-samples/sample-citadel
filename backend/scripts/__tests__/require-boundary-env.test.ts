/**
 * CIT-557: operator scripts that call PolicyManager.ensureRole stop before
 * their first write when the family boundary variable is missing.
 */
import { boundaryEnvProblem } from "../lib/require-boundary-env";

const DS = "arn:aws:iam::123456789012:policy/citadel-boundary-ds-dev";

describe("boundaryEnvProblem", () => {
  test("a dry run needs no boundary", () => {
    expect(boundaryEnvProblem("datastore", false, {})).toBeUndefined();
  });

  test("an apply with the datastore boundary set goes on", () => {
    expect(
      boundaryEnvProblem("datastore", true, {
        PERMISSIONS_BOUNDARY_ARN_DATASTORE: DS,
      }),
    ).toBeUndefined();
  });

  test("an apply without it stops, naming the variable and the ARN to set", () => {
    const problem = boundaryEnvProblem("datastore", true, {});
    expect(problem).toMatch(/PERMISSIONS_BOUNDARY_ARN_DATASTORE/);
    expect(problem).toMatch(/citadel-boundary-ds-<environment>/);
  });

  test("an apply with another family's boundary stops", () => {
    expect(
      boundaryEnvProblem("datastore", true, {
        PERMISSIONS_BOUNDARY_ARN_DATASTORE:
          "arn:aws:iam::123456789012:policy/citadel-boundary-agent-dev",
      }),
    ).toMatch(/must be the ARN of the datastore boundary policy/);
  });
});
