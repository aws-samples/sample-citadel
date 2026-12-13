/**
 * cap-http-broker.ts — the entry of the cap-http capability broker (CIT-785).
 * Function name `citadel-cap-http-<env>` behind an AWS_IAM function URL
 * (lib/capability-broker.ts). The framework (src/capabilities/broker.ts)
 * resolves the signed caller to its integration and organisation, applies the
 * caps and writes the ledger row; the capability (src/capabilities/http)
 * decides where the request may go.
 */
import { createCapabilityBroker } from "../capabilities/broker";
import { defaultHttpDeps } from "../capabilities/http/deps";
import {
  createHttpHandler,
  HTTP_CAPABILITY,
  HTTP_LIMITS,
} from "../capabilities/http/handler";

export const handler = createCapabilityBroker({
  capability: HTTP_CAPABILITY,
  limits: HTTP_LIMITS,
  maxRequestBytes: 256 * 1024,
  handle: createHttpHandler(defaultHttpDeps()),
});
