/**
 * constants.ts — the name of the document capability, shared by the handler
 * (handler.ts) and the CDK construct that deploys it
 * (lib/docparse-capability.ts). No imports, so the CDK app can load it without
 * the AWS SDK.
 */
export const DOCPARSE_CAPABILITY = "docparse";
