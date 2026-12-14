/**
 * constants.ts — names of the mail capability shared by the handler and the
 * CDK construct that deploys it (lib/cap-mail-broker.ts). No imports, so the
 * CDK app can load it without the AWS SDK.
 */
export const MAIL_CAPABILITY = "mail";

/**
 * The sender is stack configuration, never request input. These are the
 * deploy-time setting (read by the CDK app) and the function's environment
 * variables (read by the handler).
 */
export const MAIL_FROM_ENV = "CAP_MAIL_FROM_ADDRESS";
export const MAIL_CONFIGURATION_SET_ENV = "CAP_MAIL_CONFIGURATION_SET";
