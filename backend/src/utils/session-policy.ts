/**
 * Size rule for an AssumeRole session policy (CIT-723).
 *
 * STS limits the plaintext of an inline session policy to 2,048 characters
 * (`AssumeRoleRequest.Policy` in @aws-sdk/client-sts). Callers refuse an
 * over-size policy; they never assume the role without one.
 *
 * Kept apart from policy-manager.ts so the credential vender can use it while
 * its tests replace the PolicyManager module.
 */

/** STS maximum length of an inline session policy, in characters. */
export const SESSION_POLICY_MAX_CHARS = 2048;

/**
 * Returns a refusal message when `sessionPolicy` is too long for STS, else
 * undefined. The message names the length and the limit, never the document.
 */
export function sessionPolicyRefusal(
  sessionPolicy: string,
): string | undefined {
  if (sessionPolicy.length <= SESSION_POLICY_MAX_CHARS) {
    return undefined;
  }
  return (
    `Refusing to assume the role: the session policy is ${sessionPolicy.length} characters, ` +
    `over the STS limit of 2,048. The role is never assumed without a session policy.`
  );
}
