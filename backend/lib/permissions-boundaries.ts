/**
 * CDK side of the permissions boundaries on minted roles (CIT-557).
 *
 * `PermissionsBoundaries` creates one managed policy per role family, and
 * `roleMintingStatements` builds the IAM grants a Lambda holds to mint roles in
 * a family. Both read the names and documents from
 * `src/utils/permissions-boundary.ts`, which the Lambdas and the operator
 * script share, so the boundary ARN a grant names is the one PolicyManager
 * sets on a new role.
 *
 * The boundary ARN is a deterministic string (account + policy name), not a
 * reference to the managed policy construct, so a stack that holds a grant
 * does not need a cross-stack edge to the stack that owns the policy.
 */
import * as iam from "aws-cdk-lib/aws-iam";
import { Construct } from "constructs";
import {
  BOUNDARY_ARN_ENV_VAR,
  BOUNDARY_FAMILIES,
  BOUNDARY_ROLE_PREFIX,
  BOUNDARY_TAMPERING_ACTIONS,
  boundaryPolicyArn,
  boundaryPolicyName,
  buildBoundaryDocument,
  type BoundaryFamily,
} from "../src/utils/permissions-boundary";

export { BOUNDARY_FAMILIES, type BoundaryFamily };

const POLICY_CONSTRUCT_ID: Record<BoundaryFamily, string> = {
  agent: "AgentRoleBoundary",
  datastore: "DatastoreRoleBoundary",
  integration: "IntegrationRoleBoundary",
  import: "ImportRoleBoundary",
};

/** The managed boundary policy of each role family. */
export class PermissionsBoundaries extends Construct {
  readonly policies: Record<BoundaryFamily, iam.ManagedPolicy>;

  constructor(
    scope: Construct,
    id: string,
    props: { environment: string; account: string; region: string },
  ) {
    super(scope, id);
    const policies = {} as Record<BoundaryFamily, iam.ManagedPolicy>;
    for (const family of BOUNDARY_FAMILIES) {
      policies[family] = new iam.ManagedPolicy(
        this,
        POLICY_CONSTRUCT_ID[family],
        {
          managedPolicyName: boundaryPolicyName(family, props.environment),
          description: `Permissions boundary for citadel-${family} roles minted at runtime by PolicyManager (CIT-557). It caps what the roles can do; it grants nothing.`,
          document: iam.PolicyDocument.fromJson(
            buildBoundaryDocument(family, {
              accountId: props.account,
              region: props.region,
            }),
          ),
        },
      );
    }
    this.policies = policies;
  }
}

/** ARN of a family's boundary in the given account and environment. */
export function boundaryArnFor(
  family: BoundaryFamily,
  account: string,
  environment: string,
): string {
  return boundaryPolicyArn(family, account, environment);
}

/** Lambda environment variables naming the boundary ARN of each given family. */
export function boundaryEnvironment(
  families: readonly BoundaryFamily[],
  account: string,
  environment: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const family of families) {
    env[BOUNDARY_ARN_ENV_VAR[family]] = boundaryArnFor(
      family,
      account,
      environment,
    );
  }
  return env;
}

export interface RoleMintingGrantOptions {
  readonly family: BoundaryFamily;
  readonly account: string;
  readonly environment: string;
  /**
   * Role actions a function holds on the family's roles that do not create a
   * role or write its policy (read, tag, delete, pass). They carry no
   * condition: none of them can widen what a role is allowed to do.
   */
  readonly managementActions: readonly string[];
  /**
   * Extra role ARNs the management actions also apply to. These are never
   * minting targets, so they never receive the minting actions.
   */
  readonly extraManagementResources?: readonly string[];
}

/**
 * The statements that let a function mint roles in one family:
 *  - create a role, or put a policy on a role, only while the role carries the
 *    family's boundary (`iam:PermissionsBoundary` equals the boundary ARN);
 *  - the unconditioned management actions;
 *  - an explicit deny of changing or removing any role's boundary, so no
 *    other statement in the function's role can ever allow it.
 */
export function roleMintingStatements(
  opts: RoleMintingGrantOptions,
): iam.PolicyStatement[] {
  const familyRoles = `arn:aws:iam::${opts.account}:role/${BOUNDARY_ROLE_PREFIX[opts.family]}*`;
  return [
    new iam.PolicyStatement({
      sid: "MintRolesWithFamilyBoundary",
      effect: iam.Effect.ALLOW,
      actions: ["iam:CreateRole", "iam:PutRolePolicy"],
      resources: [familyRoles],
      conditions: {
        StringEquals: {
          "iam:PermissionsBoundary": boundaryArnFor(
            opts.family,
            opts.account,
            opts.environment,
          ),
        },
      },
    }),
    new iam.PolicyStatement({
      sid: "ManageFamilyRoles",
      effect: iam.Effect.ALLOW,
      actions: [...opts.managementActions],
      resources: [familyRoles, ...(opts.extraManagementResources ?? [])],
    }),
    new iam.PolicyStatement({
      sid: "DenyBoundaryTampering",
      effect: iam.Effect.DENY,
      actions: [...BOUNDARY_TAMPERING_ACTIONS],
      resources: [`arn:aws:iam::${opts.account}:role/*`],
    }),
  ];
}
