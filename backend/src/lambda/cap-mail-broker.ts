/**
 * cap-mail-broker.ts — the entry of the cap-mail capability broker (CIT-786).
 * Function name `citadel-cap-mail-<env>` behind an AWS_IAM function URL
 * (lib/capability-broker.ts). The framework (src/capabilities/broker.ts)
 * resolves the signed caller to its integration and organisation, applies the
 * caps and writes the ledger row; the capability (src/capabilities/mail)
 * decides who may be written to.
 */
import { createCapabilityBroker } from "../capabilities/broker";
import { defaultMailDeps } from "../capabilities/mail/deps";
import {
  createMailHandler,
  MAIL_CAPABILITY,
  MAIL_LIMITS,
} from "../capabilities/mail/handler";

export const handler = createCapabilityBroker({
  capability: MAIL_CAPABILITY,
  limits: MAIL_LIMITS,
  maxRequestBytes: 128 * 1024,
  handle: createMailHandler(defaultMailDeps()),
});
