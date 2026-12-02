/**
 * Default AgentSourceAdapter registry factory (invocation-dispatcher story).
 *
 * Registers the five currently-dispatchable per-protocol adapters. Protocols
 * without a registered adapter (A2A, STEP_FUNCTIONS, SAGEMAKER_ENDPOINT,
 * SQS_ASYNC) resolve to UnknownProtocolError by design.
 */
import { AgentSourceAdapterRegistry } from "./base";
import { AgentCoreRuntimeAdapter } from "./agentcore-runtime-adapter";
import { LambdaInvokeAdapter } from "./lambda-invoke-adapter";
import { HttpEndpointAdapter } from "./http-endpoint-adapter";
import { BedrockAgentAdapter } from "./bedrock-agent-adapter";
import { McpAdapter } from "./mcp-adapter";
import type { AdapterCredentialProvider } from "./invoke-support";

export { NotImplementedError } from "./not-implemented";

/** Optional dependencies threaded into the per-protocol adapters. */
export interface AgentSourceRegistryDeps {
  /**
   * Invoke-side secret resolver threaded into the HTTP + MCP adapters so they
   * can turn an invocation `auth.secretRef` into an Authorization header. When
   * omitted, those adapters invoke without an auth header (back-compat).
   */
  resolveSecret?: (secretRef: string) => Promise<string>;
  /**
   * Cross-account invoke-role credentials (Phase 2, agent-import) threaded into
   * the AWS-native adapters (AGENTCORE_RUNTIME / LAMBDA_INVOKE / BEDROCK_AGENT)
   * so they build their protocol SDK client with the assumed credentials rather
   * than the handler's identity (their control-plane/management clients, used
   * by discover/describe/healthCheck, use them too). It is also the identity the
   * HTTP_ENDPOINT SIGV4 signer signs with. When omitted, the three AWS-native
   * adapters' invoke() refuses unless the record carries a server-stamped admin
   * approval of its platform-account target or predates it (legacy window; see
   * utils/import-invoke-identity.ts); their discover/describe/healthCheck use
   * the default provider chain. HTTP_ENDPOINT refuses SIGV4 for a cross-account
   * role rather than sign as the platform. Not applied to MCP.
   */
  credentialProvider?: AdapterCredentialProvider;
}

export function buildDefaultAgentSourceRegistry(
  deps: AgentSourceRegistryDeps = {},
): AgentSourceAdapterRegistry {
  const registry = new AgentSourceAdapterRegistry();
  registry.register(
    new AgentCoreRuntimeAdapter(undefined, {
      credentialProvider: deps.credentialProvider,
    }),
  );
  registry.register(
    new LambdaInvokeAdapter(undefined, {
      credentialProvider: deps.credentialProvider,
    }),
  );
  registry.register(
    new HttpEndpointAdapter({
      resolveSecret: deps.resolveSecret,
      credentialProvider: deps.credentialProvider,
    }),
  );
  registry.register(
    new BedrockAgentAdapter({ credentialProvider: deps.credentialProvider }),
  );
  registry.register(new McpAdapter({ resolveSecret: deps.resolveSecret }));
  return registry;
}
