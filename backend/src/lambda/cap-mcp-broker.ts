/**
 * cap-mcp-broker.ts — the entry of the cap-mcp capability broker (CIT-788).
 * Function name `citadel-cap-mcp-<env>` behind an AWS_IAM function URL
 * (lib/capability-broker.ts). The framework (src/capabilities/broker.ts)
 * resolves the signed caller to its integration and organisation, applies the
 * caps and writes the ledger row; the capability (src/capabilities/mcp)
 * decides which customer-run MCP server and which tool the call may reach. It
 * shares the resolver, secret reader and pinned HTTPS transport of cap-http.
 */
import { createCapabilityBroker } from "../capabilities/broker";
import { defaultHttpDeps } from "../capabilities/http/deps";
import {
  createMcpHandler,
  MCP_CAPABILITY,
  MCP_LIMITS,
} from "../capabilities/mcp/handler";

export const handler = createCapabilityBroker({
  capability: MCP_CAPABILITY,
  limits: MCP_LIMITS,
  maxRequestBytes: 64 * 1024,
  handle: createMcpHandler(defaultHttpDeps()),
});
