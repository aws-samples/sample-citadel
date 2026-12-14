/**
 * cap-docparse-broker.ts — the entry of the cap-docparse capability broker
 * (CIT-787). Function name `citadel-cap-docparse-<env>` behind an AWS_IAM
 * function URL (lib/capability-broker.ts). The framework
 * (src/capabilities/broker.ts) resolves the signed caller to its integration
 * and organisation, applies the caps and writes the ledger row; the
 * capability (src/capabilities/docparse) decides which object may be read and
 * what is done with it.
 */
import { createCapabilityBroker } from "../capabilities/broker";
import { defaultDocparseDeps } from "../capabilities/docparse/deps";
import {
  createDocparseHandler,
  DOCPARSE_CAPABILITY,
  DOCPARSE_LIMITS,
} from "../capabilities/docparse/handler";

export const handler = createCapabilityBroker({
  capability: DOCPARSE_CAPABILITY,
  limits: DOCPARSE_LIMITS,
  maxRequestBytes: 8 * 1024,
  handle: createDocparseHandler(defaultDocparseDeps()),
});
