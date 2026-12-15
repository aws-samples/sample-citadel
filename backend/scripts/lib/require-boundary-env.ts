/**
 * Operator scripts that re-issue a role's policy through PolicyManager.ensureRole
 * need the family boundary the same way a Lambda does (CIT-557): ensureRole
 * refuses to create a role without it, and a recreated role must carry it.
 *
 * Check the variable once, before the first write, so a missing value stops the
 * run instead of showing up as one error per data store.
 */
import {
  BOUNDARY_ARN_ENV_VAR,
  readBoundaryArn,
  type BoundaryFamily,
} from "../../src/utils/permissions-boundary";

/**
 * Returns the problem text when `apply` is set and the family's boundary ARN
 * variable is missing or wrong; undefined when the run may go on. A dry run
 * writes nothing, so it needs no boundary.
 */
export function boundaryEnvProblem(
  family: BoundaryFamily,
  apply: boolean,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!apply) return undefined;
  try {
    readBoundaryArn(family, env);
    return undefined;
  } catch (error) {
    return (
      `${(error as Error).message}\n` +
      `Set ${BOUNDARY_ARN_ENV_VAR[family]} to the ${family} boundary policy ARN, ` +
      `for example arn:aws:iam::<account>:policy/citadel-boundary-${{ datastore: "ds", agent: "agent", integration: "int", import: "imp" }[family]}-<environment>.`
    );
  }
}

/** Exit 1 with the problem text when {@link boundaryEnvProblem} finds one. */
export function requireBoundaryEnvOrExit(
  family: BoundaryFamily,
  apply: boolean,
): void {
  const problem = boundaryEnvProblem(family, apply);
  if (problem) {
    console.error(problem);
    process.exit(1);
  }
}
