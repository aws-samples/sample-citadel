import { generateClient } from 'aws-amplify/api';
import { withIdTokenHeader } from './server';

// finding c7beb960: without this header override, Amplify's default
// userPool auth mode sends the ACCESS token, which never carries
// custom:organization (see server.ts's withIdTokenHeader for the full
// explanation). This client is used for both queries/mutations and any
// subscriptions issued through it, so the override must live here at
// construction time rather than per-call.
const client = generateClient({ headers: withIdTokenHeader });

export interface Integration {
  integrationId: string;
  name: string;
  /** What the integration does, in the owner's words; absent when never set. */
  description?: string;
  integrationType: string;
  orgId: string;
  status: string;
  config: any;
  createdAt: string;
  updatedAt: string;
  errorMessage?: string;
  /**
   * AgentCore Identity callback URL — populated on createIntegration for
   * OAuth2 MCP_SERVER integrations. The user must register this URL with
   * their OAuth provider as a redirect URI.
   */
  agentCoreCallbackUrl?: string;
  /**
   * 3LO authorization endpoint with state — populated by connectIntegration
   * when the integration's grant type requires user redirect.
   */
  authorizationUrl?: string;
  /** AgentCore credential provider ARN (CRP) for the integration. */
  credentialProviderArn?: string;
}

export const listIntegrationsQuery = `
  query ListIntegrations($orgId: String!, $status: IntegrationStatus) {
    listIntegrations(orgId: $orgId, status: $status) {
      integrationId
      name
      description
      integrationType
      orgId
      status
      config
      createdAt
      updatedAt
      errorMessage
    }
  }
`;

export const createIntegrationMutation = `
  mutation CreateIntegration($input: CreateIntegrationInput!) {
    createIntegration(input: $input) {
      integrationId
      name
      description
      integrationType
      orgId
      status
      config
      createdAt
      updatedAt
      agentCoreCallbackUrl
      credentialProviderArn
    }
  }
`;

export const updateIntegrationMutation = `
  mutation UpdateIntegration($input: UpdateIntegrationInput!) {
    updateIntegration(input: $input) {
      integrationId
      name
      description
      status
      config
      updatedAt
    }
  }
`;

export const connectIntegrationMutation = `
  mutation ConnectIntegration($integrationId: ID!) {
    connectIntegration(integrationId: $integrationId) {
      integrationId
      status
      updatedAt
      authorizationUrl
    }
  }
`;

export const disconnectIntegrationMutation = `
  mutation DisconnectIntegration($integrationId: ID!) {
    disconnectIntegration(integrationId: $integrationId) {
      integrationId
      status
      updatedAt
    }
  }
`;

export const deleteIntegrationMutation = `
  mutation DeleteIntegration($integrationId: ID!) {
    deleteIntegration(integrationId: $integrationId) {
      success
      message
    }
  }
`;

export const testIntegrationMutation = `
  mutation TestIntegration($integrationId: ID!) {
    testIntegration(integrationId: $integrationId) {
      success
      message
      details
    }
  }
`;

/**
 * AppSync rejects a failed call with a plain object that carries an `errors`
 * list, not with an Error, so a rethrow of it leaves the caller with no
 * `.message`. Every call below turns the rejection into an Error that carries
 * the API's first message. Neither the request nor the raw rejection is
 * logged: a request can carry credentials and a rejection can echo it.
 */
function apiError(error: unknown, fallback: string): Error {
  if (error instanceof Error && error.message) return error;
  const rejection = error as { errors?: Array<{ message?: string }>; message?: string } | null | undefined;
  return new Error(rejection?.errors?.[0]?.message || rejection?.message || fallback);
}

export const integrationServiceBackend = {
  async listIntegrations(orgId: string = 'default', status?: string): Promise<Integration[]> {
    const variables: Record<string, string> = { orgId };
    if (status) {
      variables.status = status;
    }
    try {
      const response: any = await client.graphql({
        query: listIntegrationsQuery,
        variables
      });
      return response.data.listIntegrations || [];
    } catch (error) {
      throw apiError(error, 'Failed to load integrations');
    }
  },

  async createIntegration(input: any): Promise<Integration> {
    try {
      // Convert config and credentials to JSON strings if they're objects
      const processedInput = {
        ...input,
        config: typeof input.config === 'string' ? input.config : JSON.stringify(input.config),
        credentials: typeof input.credentials === 'string' ? input.credentials : JSON.stringify(input.credentials)
      };
      
      const response: any = await client.graphql({
        query: createIntegrationMutation,
        variables: { input: processedInput }
      });
      return response.data.createIntegration;
    } catch (error) {
      // The input carries credentials, so neither it nor the raw error (which
      // can echo the request) is written to the console.
      throw apiError(error, 'Failed to create integration');
    }
  },

  async updateIntegration(input: any): Promise<Integration> {
    try {
      const response: any = await client.graphql({
        query: updateIntegrationMutation,
        variables: { input }
      });
      return response.data.updateIntegration;
    } catch (error) {
      throw apiError(error, 'Failed to update integration');
    }
  },

  async connectIntegration(integrationId: string): Promise<Integration> {
    try {
      const response: any = await client.graphql({
        query: connectIntegrationMutation,
        variables: { integrationId }
      });
      return response.data.connectIntegration;
    } catch (error) {
      throw apiError(error, 'Failed to connect integration');
    }
  },

  async disconnectIntegration(integrationId: string): Promise<Integration> {
    try {
      const response: any = await client.graphql({
        query: disconnectIntegrationMutation,
        variables: { integrationId }
      });
      return response.data.disconnectIntegration;
    } catch (error) {
      throw apiError(error, 'Failed to disconnect integration');
    }
  },

  async deleteIntegration(integrationId: string): Promise<{ success: boolean; message: string }> {
    try {
      const response: any = await client.graphql({
        query: deleteIntegrationMutation,
        variables: { integrationId }
      });
      return response.data.deleteIntegration;
    } catch (error) {
      throw apiError(error, 'Failed to delete integration');
    }
  },

  async testIntegration(integrationId: string): Promise<{ success: boolean; message: string; details?: any }> {
    console.log('testIntegration called with:', integrationId);
    try {
      const response: any = await client.graphql({
        query: testIntegrationMutation,
        variables: { integrationId }
      });
      console.log('testIntegration response:', response);
      return response.data.testIntegration;
    } catch (error) {
      throw apiError(error, 'Connection test failed');
    }
  }
};
