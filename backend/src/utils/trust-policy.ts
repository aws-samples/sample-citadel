/**
 * Organisation trust policy: the IAM trust policy a customer attaches to a
 * role they want Citadel to assume.
 *
 * Pure: no AWS calls, no logging. The caller supplies the organisation's
 * external id and the execution role ARN of every hop (published to SSM by
 * the stacks, see utils/cross-account-hops.ts). The policy names those roles,
 * never the platform account root, and conditions on `sts:ExternalId`.
 *
 * Fails closed: a hop with no usable role ARN throws, so the answer is never
 * a policy that trusts fewer roles than the platform actually uses (which
 * would break the missing hop) or an empty principal list.
 *
 * An optional AWS Organizations id adds `aws:PrincipalOrgID` to the same
 * condition block. It is only ever added to `sts:ExternalId`, never instead of
 * it, and it holds only when the platform account is a member of the
 * customer's AWS Organization: in every other case each assume fails. An id
 * that is not in the AWS format is refused, never dropped, so a typo cannot
 * silently produce a policy without the condition the caller asked for.
 *
 * The external id is not a secret but is never put in an error message.
 */
import { CROSS_ACCOUNT_HOPS, type CrossAccountHop } from "./cross-account-hops";

export class TrustPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TrustPolicyError";
  }
}

export interface HopPrincipal {
  hop: CrossAccountHop;
  roleArn: string;
}

export interface OrganizationTrustPolicy {
  orgId: string;
  externalId: string;
  /** One entry per hop, in {@link CROSS_ACCOUNT_HOPS} order. */
  principals: HopPrincipal[];
  /** The JSON trust policy, 2-space indented, ready to paste. */
  document: string;
}

export interface BuildTrustPolicyInput {
  orgId: string;
  externalId: string;
  /** Hop name to execution role ARN. Names that are not hops are ignored. */
  hopRoleArns: Readonly<Record<string, string | undefined>>;
  /**
   * AWS Organizations id of the customer's organization (`o-` and 10 to 32
   * lower-case letters or digits). When present the policy also requires
   * `aws:PrincipalOrgID` to equal it. Absent (`undefined`): the document has
   * only the `sts:ExternalId` condition. Any other value that is not a valid
   * id, including `null` and an empty string, is refused.
   */
  principalOrgId?: string;
}

/** An AWS Organizations organization id. No wildcard, no ARN, no upper case. */
const AWS_ORGANIZATION_ID = /^o-[a-z0-9]{10,32}$/;

/** An IAM role ARN: no account root, no session ARN, no wildcard. */
const ROLE_ARN = /^arn:aws(?:-[a-z]+)*:iam::\d{12}:role\/[\w+=,.@/-]+$/;

export function buildOrganizationTrustPolicy(
  input: BuildTrustPolicyInput,
): OrganizationTrustPolicy {
  if (typeof input.externalId !== "string" || input.externalId.trim() === "") {
    throw new TrustPolicyError(
      "cannot build a trust policy: the organization external id is empty",
    );
  }

  if (
    input.principalOrgId !== undefined &&
    (typeof input.principalOrgId !== "string" ||
      !AWS_ORGANIZATION_ID.test(input.principalOrgId))
  ) {
    throw new TrustPolicyError(
      "cannot build a trust policy: the aws:PrincipalOrgID value is not an AWS organization id (expected 'o-' followed by 10 to 32 lower-case letters or digits)",
    );
  }

  const missing: string[] = [];
  const invalid: string[] = [];
  const principals: HopPrincipal[] = [];
  for (const hop of CROSS_ACCOUNT_HOPS) {
    const raw = input.hopRoleArns[hop];
    const roleArn = typeof raw === "string" ? raw.trim() : "";
    if (roleArn === "") {
      missing.push(hop);
    } else if (!ROLE_ARN.test(roleArn)) {
      invalid.push(hop);
    } else {
      principals.push({ hop, roleArn });
    }
  }
  if (missing.length > 0) {
    throw new TrustPolicyError(
      `cannot build a trust policy: no execution role ARN is published for hop(s) ${missing.join(", ")}; deploy the stacks that own them`,
    );
  }
  if (invalid.length > 0) {
    throw new TrustPolicyError(
      `cannot build a trust policy: the published value for hop(s) ${invalid.join(", ")} is not an IAM role ARN`,
    );
  }

  const roleArns = [...new Set(principals.map((p) => p.roleArn))].sort();
  const document = JSON.stringify(
    {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { AWS: roleArns },
          Action: "sts:AssumeRole",
          Condition: {
            StringEquals: {
              "sts:ExternalId": input.externalId,
              ...(input.principalOrgId !== undefined
                ? { "aws:PrincipalOrgID": input.principalOrgId }
                : {}),
            },
          },
        },
      ],
    },
    null,
    2,
  );

  return {
    orgId: input.orgId,
    externalId: input.externalId,
    principals,
    document,
  };
}
