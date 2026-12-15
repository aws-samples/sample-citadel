import serverService from './server';
import { cached, invalidate } from './queryCache';

export type BindingDirection = 'INPUT' | 'OUTPUT' | 'BIDIRECTIONAL';

export interface IntegrationBinding {
  integrationId: string;
  integrationType: string;
  operations?: string[];
  direction?: BindingDirection;
}

export interface DataStoreBinding {
  dataStoreId: string;
  dataStoreType: string;
  operations?: string[];
  direction?: BindingDirection;
}

export interface ToolConfig {
  toolId: string;
  config: any;
  state: 'active' | 'inactive' | 'maintenance';
  categories?: string[];
  integrationBindings?: IntegrationBinding[] | null;
  dataStoreBindings?: DataStoreBinding[] | null;
  createdAt?: string;
  updatedAt?: string;
  /**
   * Raw Registry record status (e.g. "DRAFT", "APPROVED"), present only on
   * records backed by a Registry record. Null/undefined on legacy,
   * non-registry rows. This is the explicit, non-heuristic discriminator
   * clients should use to tell registry-backed records from legacy ones —
   * do not infer it from any other field (finding 414f8013).
   */
  registryStatus?: string | null;
  /** Admin who approved or rejected the record. */
  decidedBy?: string | null;
  /** ISO timestamp of the approval/rejection decision. */
  decidedAt?: string | null;
  /** Rejection reason (null unless REJECTED). */
  statusReason?: string | null;
  /** Resource tags (key=value pairs, AWSJSON on the wire). */
  tags?: Record<string, string> | null;
}

const listToolConfigsQuery = `
  query ListToolConfigs {
    listToolConfigs {
      toolId
      config
      state
      categories
      tags
      integrationBindings { integrationId integrationType operations direction }
      dataStoreBindings { dataStoreId dataStoreType operations direction }
      registryStatus
      decidedBy
      decidedAt
      statusReason
      createdAt
      updatedAt
    }
  }
`;

// The organisation of each tool, apart from the list: see listAgentOrgIdsQuery
// in agentConfigService (`orgId` is non-null in the schema, absent on an
// unstamped record, and would null that row in the list query).
const listToolOrgIdsQuery = `
  query ListToolOrgIds {
    listToolConfigs {
      toolId
      orgId
    }
  }
`;

const getToolConfigQuery = `
  query GetToolConfig($toolId: String!) {
    getToolConfig(toolId: $toolId) {
      toolId
      config
      state
      categories
      tags
      integrationBindings { integrationId integrationType operations direction }
      dataStoreBindings { dataStoreId dataStoreType operations direction }
      registryStatus
      decidedBy
      decidedAt
      statusReason
      createdAt
      updatedAt
    }
  }
`;

const searchToolConfigsQuery = `
  query SearchToolConfigs($query: String!) {
    searchToolConfigs(query: $query) {
      toolId
      config
      state
      categories
      tags
      integrationBindings { integrationId integrationType operations direction }
      dataStoreBindings { dataStoreId dataStoreType operations direction }
      registryStatus
      decidedBy
      decidedAt
      statusReason
      createdAt
      updatedAt
    }
  }
`;

const createToolConfigMutation = `
  mutation CreateToolConfig($input: CreateToolConfigInput!) {
    createToolConfig(input: $input) {
      toolId
      config
      state
      categories
      tags
      integrationBindings { integrationId integrationType operations direction }
      dataStoreBindings { dataStoreId dataStoreType operations direction }
      registryStatus
      decidedBy
      decidedAt
      statusReason
      createdAt
      updatedAt
    }
  }
`;

const updateToolConfigMutation = `
  mutation UpdateToolConfig($input: UpdateToolConfigInput!) {
    updateToolConfig(input: $input) {
      toolId
      config
      state
      categories
      tags
      integrationBindings { integrationId integrationType operations direction }
      dataStoreBindings { dataStoreId dataStoreType operations direction }
      registryStatus
      decidedBy
      decidedAt
      statusReason
      createdAt
      updatedAt
    }
  }
`;

const deleteToolConfigMutation = `
  mutation DeleteToolConfig($toolId: String!) {
    deleteToolConfig(toolId: $toolId) {
      success
      message
    }
  }
`;

function safeParseConfig(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export const toolConfigService = {
  async listToolConfigs(): Promise<ToolConfig[]> {
    return cached('toolConfigs:list', async () => {
      try {
        const response = await serverService.query<{ listToolConfigs: (ToolConfig | null)[] }>(
          listToolConfigsQuery
        );
        
        const raw = response.listToolConfigs || [];
        // Defensive: AppSync may null individual elements when a non-nullable
        // field (e.g. config: AWSJSON!) is absent on a row. Filter them out
        // rather than crashing downstream (#342).
        const nullCount = raw.filter((t) => t == null).length;
        if (nullCount > 0) {
          console.warn(
            `listToolConfigs: dropped ${nullCount} null element(s) from response`,
          );
        }

        return raw
          .filter((tool): tool is ToolConfig => tool != null)
          .map((tool: any) => ({
            ...tool,
            config: safeParseConfig(tool.config),
            tags: typeof tool.tags === 'string' ? JSON.parse(tool.tags) : tool.tags,
          }));
      } catch (error) {
        console.error('Error listing tool configs:', error);
        throw error;
      }
    });
  },

  /** toolId -> organisation, for the tools that have one. */
  async listToolOrgIds(): Promise<Record<string, string>> {
    const response = await serverService.query<{
      listToolConfigs: ({ toolId: string; orgId: string } | null)[] | null;
    }>(listToolOrgIdsQuery);
    const orgIds: Record<string, string> = {};
    for (const row of response.listToolConfigs ?? []) {
      if (row?.toolId && row.orgId) orgIds[row.toolId] = row.orgId;
    }
    return orgIds;
  },

  async getToolConfig(toolId: string): Promise<ToolConfig | null> {
    try {
      const response = await serverService.query<{ getToolConfig: ToolConfig | null }>(
        getToolConfigQuery,
        { toolId }
      );
      
      const tool = response.getToolConfig;
      if (!tool) return null;
      
      return {
        ...tool,
        config: safeParseConfig(tool.config),
        tags: typeof tool.tags === 'string' ? JSON.parse(tool.tags) : tool.tags,
      };
    } catch (error) {
      console.error('Error getting tool config:', error);
      throw error;
    }
  },

  async searchToolConfigs(query: string): Promise<ToolConfig[]> {
    try {
      const response = await serverService.query<{ searchToolConfigs: ToolConfig[] }>(
        searchToolConfigsQuery,
        { query }
      );

      return (response.searchToolConfigs || []).map((tool: any) => ({
        ...tool,
        config: safeParseConfig(tool.config),
        tags: typeof tool.tags === 'string' ? JSON.parse(tool.tags) : tool.tags,
      }));
    } catch (error) {
      console.warn('Semantic search failed, falling back to client-side filtering:', error);
      const all = await this.listToolConfigs();
      const normalized = (query || '').trim().toLowerCase();
      if (!normalized) return all;

      return all.filter((tool) => {
        const haystacks: string[] = [tool.toolId];
        if (tool.config && typeof tool.config === 'object') {
          const cfg = tool.config as Record<string, any>;
          if (typeof cfg.name === 'string') haystacks.push(cfg.name);
          if (typeof cfg.description === 'string') haystacks.push(cfg.description);
        }
        if (Array.isArray(tool.categories)) {
          haystacks.push(...tool.categories);
        }
        return haystacks.some((h) => typeof h === 'string' && h.toLowerCase().includes(normalized));
      });
    }
  },

  async createToolConfig(input: {
    toolId: string;
    config: any;
    state?: 'active' | 'inactive' | 'maintenance';
    categories?: string[];
    tags?: Record<string, string>;
    integrationBindings?: IntegrationBinding[];
    dataStoreBindings?: DataStoreBinding[];
  }): Promise<ToolConfig> {
    try {
      const response = await serverService.mutate<{ createToolConfig: ToolConfig }>(
        createToolConfigMutation,
        {
          input: {
            ...input,
            config: JSON.stringify(input.config),
            tags: input.tags ? JSON.stringify(input.tags) : undefined,
          },
        }
      );
      
      const tool = response.createToolConfig;
      invalidate('toolConfigs:');
      return {
        ...tool,
        config: safeParseConfig(tool.config),
        tags: typeof tool.tags === 'string' ? JSON.parse(tool.tags) : tool.tags,
      };
    } catch (error) {
      console.error('Error creating tool config:', error);
      throw error;
    }
  },

  async updateToolConfig(input: {
    toolId: string;
    config?: any;
    state?: 'active' | 'inactive' | 'maintenance';
    categories?: string[];
    tags?: Record<string, string>;
    integrationBindings?: IntegrationBinding[];
    dataStoreBindings?: DataStoreBinding[];
    status?: string;
    statusReason?: string;
  }): Promise<ToolConfig> {
    try {
      const response = await serverService.mutate<{ updateToolConfig: ToolConfig }>(
        updateToolConfigMutation,
        {
          input: {
            ...input,
            config: input.config ? JSON.stringify(input.config) : undefined,
            tags: input.tags ? JSON.stringify(input.tags) : undefined,
          },
        }
      );
      
      const tool = response.updateToolConfig;
      invalidate('toolConfigs:');
      return {
        ...tool,
        config: safeParseConfig(tool.config),
        tags: typeof tool.tags === 'string' ? JSON.parse(tool.tags) : tool.tags,
      };
    } catch (error) {
      console.error('Error updating tool config:', error);
      throw error;
    }
  },

  async deleteToolConfig(toolId: string): Promise<{ success: boolean; message?: string }> {
    try {
      const response = await serverService.mutate<{ deleteToolConfig: { success: boolean; message?: string } }>(
        deleteToolConfigMutation,
        { toolId }
      );
      
      invalidate('toolConfigs:');
      return response.deleteToolConfig;
    } catch (error) {
      console.error('Error deleting tool config:', error);
      throw error;
    }
  },
};
