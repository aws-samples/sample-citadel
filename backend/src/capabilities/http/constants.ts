/**
 * constants.ts — the name of the HTTP capability, shared by the handler
 * (handler.ts) and the CDK stack that deploys it (lib/arbiter-stack.ts). No
 * imports, so the CDK app can load it without the AWS SDK.
 */
export const HTTP_CAPABILITY = "http";
