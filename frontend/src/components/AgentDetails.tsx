import React, { useState, useEffect, useRef, Suspense } from 'react';
import { ArrowLeft, AlertTriangle } from 'lucide-react';
import { agentConfigService, AgentConfig } from '../services/agentConfigService';
import { tagPolicyService, TagPolicy } from '../services/tagPolicyService';
import { parseTagPolicyViolation, TagViolation } from '../lib/tag-policy-errors';
import { useOrganization } from '../contexts/OrganizationContext';
import { Button } from './ui/button';
import { Badge } from './ui/badge';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog';
import { AgentConfigTab } from './AgentConfig';
const AgentCodeTab = React.lazy(() =>
  import('./AgentCode').then((mod) => ({ default: mod.AgentCodeTab }))
);
import { RequireReapprovalDialog } from './RequireReapprovalDialog';
import { registryStatusLabel } from './registry-status-label';
import { mayDeprecateAgent, mayEditAgent } from './agent-write-access';
import { ApprovalHistory } from './ApprovalHistory';
import { toast } from 'sonner';
import './AgentDetails.css';

type TabType = 'details' | 'code';

interface AgentDetailsProps {
  agentId?: string;
  isCreating?: boolean;
  onBack: () => void;
  /** Called after a save, with the agent as the save returned it (its registry status). */
  onSave?: (saved?: AgentConfig) => void;
}

/**
 * A record is registry-backed iff it carries the explicit `registryStatus`
 * discriminator (finding 414f8013), mirroring AgentCard's isRegistryBacked.
 */
function isRegistryBacked(agent: AgentConfig): boolean {
  return agent.registryStatus !== undefined && agent.registryStatus !== null;
}

export const AgentDetails: React.FC<AgentDetailsProps> = ({
  agentId,
  isCreating = false,
  onBack,
  onSave,
}) => {
  const [agent, setAgent] = useState<AgentConfig | null>(null);
  const [loading, setLoading] = useState(!isCreating);
  const [error, setError] = useState<string | null>(null);
  const [isEditingDetails, setIsEditingDetails] = useState(isCreating);
  const [isEditingCode, setIsEditingCode] = useState(false);
  const [activeTab, setActiveTab] = useState<TabType>('details');
  const [agentCode, setAgentCode] = useState<string>('// Agent code goes here\n');
  const [originalAgentCode, setOriginalAgentCode] = useState<string>('// Agent code goes here\n');
  const [codeLoadError, setCodeLoadError] = useState<string | null>(null);
  const [showDeprecateConfirm, setShowDeprecateConfirm] = useState(false);
  // Registry-backed APPROVED agents lose approval on any content edit
  // (backend: agent-config-resolver's content-only update path settles
  // APPROVED/REJECTED -> DRAFT, surfaced to the UI as 'maintenance'). Gate
  // the save behind a confirmation so the demotion isn't silent.
  const [showEditApprovedConfirm, setShowEditApprovedConfirm] = useState(false);
  // Which save the confirm dialog should trigger once accepted — Details and
  // Code tabs share one dialog/state pair (both are content edits that demote
  // an APPROVED registry record, see handleSaveCode below).
  const [pendingApprovedSave, setPendingApprovedSave] = useState<'details' | 'code' | null>(null);
  const [formData, setFormData] = useState({
    agentId: '',
    config: {} as any,
  });

  // --- Tag state ---
  const { currentUser } = useOrganization();
  const callerOrg = currentUser?.organization ?? 'default';
  // Mirrors the backend role gate (CIT-640): the page does not offer Deprecate
  // or Edit to a role the backend will refuse. See agent-write-access.ts.
  const canDeprecate = mayDeprecateAgent(currentUser?.role);
  const canEditAgent = mayEditAgent(agent, currentUser?.role);
  const [tagPolicy, setTagPolicy] = useState<TagPolicy | null>(null);
  const [tags, setTags] = useState<Record<string, string>>({});
  const [tagErrors, setTagErrors] = useState<TagViolation[]>([]);
  /** Snapshot of `tags` when a loaded/created agent is first rendered —
   *  on update we send tags only when the user actually changed them. */
  const initialTagsRef = useRef<Record<string, string>>({});

  useEffect(() => {
    // Load tag policy for the caller's org (once).
    tagPolicyService.getTagPolicy(callerOrg).then(setTagPolicy).catch(() => {});

    if (agentId && !isCreating) {
      loadAgent();
    } else if (isCreating) {
      // Initialize form for creating new agent
      const initialConfig = {
        name: '',
        description: '',
        schema: {
          type: 'object',
          properties: {},
          required: [],
        },
        version: '0',
        action: {
          type: 'sqs',
          target: '',
        },
      };
      console.log('Initializing create form with config:', initialConfig);
      setFormData({
        agentId: '',
        config: initialConfig,
      });
      // Set default code for new agent
      const defaultCode = `# Agent: New Agent
# Add your agent code here

def handler(event, context):
    """
    Main handler for the agent.
    
    Args:
        event: The event data passed to the agent
        context: Runtime information
    
    Returns:
        dict: Response from the agent
    """
    pass
`;
      setAgentCode(defaultCode);
      setOriginalAgentCode(defaultCode);
    }
  }, [agentId, isCreating]);

  const loadAgent = async () => {
    if (!agentId) return;

    try {
      setLoading(true);
      setError(null);
      const data = await agentConfigService.getAgentConfig(agentId);
      if (data) {
        console.debug('Loaded agent data:', data);
        console.debug('Config type:', typeof data.config);
        console.debug('Config value:', data.config);
        
        // Ensure config is an object, not a string
        let config = data.config;
        if (typeof config === 'string') {
          console.debug('Parsing config from string');
          try {
            config = config.trim() ? JSON.parse(config) : {};
          } catch {
            console.warn('Agent config is not valid JSON, treating as empty:', config);
            config = {};
          }
        }
        console.debug('Final config:', config);
        console.debug('Final config type:', typeof config);
        
        // Store agent with parsed config
        const agentWithParsedConfig = {
          ...data,
          config: config || {},
        };
        
        setAgent(agentWithParsedConfig);
        setFormData({
          agentId: agentWithParsedConfig.agentId,
          config: agentWithParsedConfig.config,
        });

        // Capture current tags so we can diff on save.
        const loadedTags = agentWithParsedConfig.tags ?? {};
        setTags(loadedTags);
        initialTagsRef.current = loadedTags;
        setTagErrors([]);

        // getAgentCode resolves the code from the registry record, so it
        // takes the record id (the same id getAgentConfig just accepted),
        // not the agent name.
        loadAgentCode();
      }
    } catch (err: any) {
      setError(err.message || 'Failed to load agent');
    } finally {
      setLoading(false);
    }
  };

  const loadAgentCode = async () => {
    if (!agentId) return;

    setCodeLoadError(null);
    try {
      const codeData = await agentConfigService.getAgentCode(agentId);
      if (codeData) {
        console.debug('Loaded code length:', codeData.code.length);
        console.debug('Loaded code:', codeData.code);
        const code = codeData.code;
        setAgentCode(code);
        setOriginalAgentCode(code);
      }
    } catch (err: any) {
      console.error('Error loading agent code:', err);
      // Say so in the Code tab. Keeping the placeholder silently would show
      // "// Agent code goes here" as if it were the agent's code.
      setCodeLoadError(`${err?.message || 'unknown error'} (agent ID ${agentId})`);
    }
  };

  /**
   * Increment version by 1 whole number (for code changes)
   * Examples: "0" -> "1", "1.5" -> "2", "2.3" -> "3"
   */
  const incrementMajorVersion = (currentVersion: string): string => {
    const version = parseFloat(currentVersion) || 0;
    return Math.floor(version + 1).toString();
  };

  /**
   * Increment version by 0.1 (for config changes)
   * Examples: "0" -> "0.1", "1" -> "1.1", "1.5" -> "1.6"
   */
  const incrementMinorVersion = (currentVersion: string): string => {
    const version = parseFloat(currentVersion) || 0;
    const newVersion = version + 0.1;
    // Round to 1 decimal place to avoid floating point issues
    return newVersion.toFixed(1);
  };

  const isEditingApprovedRegistryRecord =
    !isCreating && !!agent && isRegistryBacked(agent) && agent.state === 'active';

  const handleSaveDetailsClick = () => {
    if (isEditingApprovedRegistryRecord) {
      setPendingApprovedSave('details');
      setShowEditApprovedConfirm(true);
      return;
    }
    handleSaveDetails();
  };

  const handleSaveCodeClick = () => {
    if (isEditingApprovedRegistryRecord) {
      setPendingApprovedSave('code');
      setShowEditApprovedConfirm(true);
      return;
    }
    handleSaveCode();
  };

  const handleEditApprovedConfirm = () => {
    setShowEditApprovedConfirm(false);
    if (pendingApprovedSave === 'code') {
      handleSaveCode();
    } else {
      handleSaveDetails();
    }
    setPendingApprovedSave(null);
  };

  const handleSaveDetails = async () => {
    try {
      setError(null);
      setTagErrors([]);

      let saved: AgentConfig | undefined;

      if (isCreating) {
        await agentConfigService.createAgentConfig({
          agentId: formData.agentId,
          config: formData.config,
          state: 'active',
          tags,
        });
      } else if (agent) {
        // Increment version by 0.1 for config changes
        const currentVersion = formData.config.version || '0';
        const newVersion = incrementMinorVersion(currentVersion);
        
        const updatedConfig = {
          ...formData.config,
          version: newVersion,
        };

        // Only send tags when the user actually changed them.
        const tagsChanged = JSON.stringify(tags) !== JSON.stringify(initialTagsRef.current);

        saved = await agentConfigService.updateAgentConfig({
          agentId: agent.agentId,
          config: updatedConfig,
          ...(tagsChanged ? { tags } : {}),
        });

        console.log(`Config updated: version ${currentVersion} -> ${newVersion}`);
      }

      setIsEditingDetails(false);
      if (onSave) {
        onSave(saved);
      }
      if (!isCreating) {
        await loadAgent();
      }
    } catch (err: any) {
      const violation = parseTagPolicyViolation(err);
      if (violation) {
        setTagErrors(violation.violations);
        toast.error('Tags do not meet the organisation policy');
        return;
      }
      setError(err.message || 'Failed to save agent config');
    }
  };

  const handleSaveCode = async () => {
    try {
      setError(null);
      
      const agentIdToUse = isCreating ? formData.agentId : agent?.agentId;
      if (!agentIdToUse) {
        setError('Agent ID is required to save code');
        return;
      }

      let saved: AgentConfig | undefined;

      // Save the code first
      await agentConfigService.updateAgentCode(agentIdToUse, agentCode);
      setOriginalAgentCode(agentCode);
      setIsEditingCode(false);

      // Increment version by 1 whole number for code changes
      if (agent) {
        const currentVersion = agent.config.version || '0';
        const newVersion = incrementMajorVersion(currentVersion);
        
        const updatedConfig = {
          ...agent.config,
          version: newVersion,
        };

        saved = await agentConfigService.updateAgentConfig({
          agentId: agent.agentId,
          config: updatedConfig,
        });

        console.log(`Code updated: version ${currentVersion} -> ${newVersion}`);
        
        // Reload agent to get updated version
        await loadAgent();
      }
      
      if (onSave) {
        onSave(saved);
      }
    } catch (err: any) {
      setError(err.message || 'Failed to save agent code');
    }
  };

  const handleCancelDetailsEdit = () => {
    setIsEditingDetails(false);
    if (isCreating) {
      onBack();
    } else if (agent) {
      setFormData({
        agentId: agent.agentId,
        config: agent.config,
      });
    }
  };

  const handleCancelCodeEdit = () => {
    setIsEditingCode(false);
    setAgentCode(originalAgentCode);
  };

  const handleDelete = async () => {
    if (!agent) return;
    if (!window.confirm(`Are you sure you want to delete agent "${agent.name || (agent.config as any)?.name || agent.agentId}"?`)) {
      return;
    }

    try {
      setError(null);
      const result = await agentConfigService.deleteAgentConfig(agent.agentId);
      // The resolver reports a refusal as { success: false, message } instead
      // of throwing. The message names the apps and workflows that still use
      // the agent, so show it and stay on the page.
      if (!result.success) {
        setError(result.message || 'Failed to delete agent');
        return;
      }
      if (onSave) {
        onSave();
      }
      onBack();
    } catch (err: any) {
      setError(err.message || 'Failed to delete agent');
    }
  };

  const handleToggleState = async () => {
    if (!agent) return;

    try {
      setError(null);
      // Mirrors AgentCard's pattern (finding 414f8013): registry-backed
      // APPROVED agents reject the legacy Deactivate target 'inactive'
      // (decision 3d5843e9) — Deactivate here only ever fires for a legacy
      // agent, or for a registry-backed agent transitioning back to
      // 'active'. The registry-backed 'active' -> Deprecate path is routed
      // through handleDeprecateConfirm below instead.
      const newState = agent.state === 'active' ? 'inactive' : 'active';
      const saved = await agentConfigService.updateAgentConfig({
        agentId: agent.agentId,
        state: newState,
      });
      await loadAgent();
      if (onSave) {
        onSave(saved);
      }
    } catch (err: any) {
      setError(err.message || 'Failed to update agent state');
    }
  };

  const handleDeprecateConfirm = async () => {
    if (!agent) return;
    setShowDeprecateConfirm(false);
    try {
      setError(null);
      const saved = await agentConfigService.updateAgentConfig({
        agentId: agent.agentId,
        state: 'maintenance',
      });
      await loadAgent();
      if (onSave) {
        onSave(saved);
      }
    } catch (err: any) {
      setError(err.message || 'Failed to deprecate agent');
    }
  };

  if (loading) {
    return (
      <div className="agent-details-container">
        <div className="agent-details-loading">Loading agent details...</div>
      </div>
    );
  }

  return (
    <div className="agent-details-container">
      {/* Header */}
      <div className="agent-details-page-header">
        <Button
          variant="ghost"
          onClick={onBack}
          className="text-foreground hover:bg-accent"
        >
          <ArrowLeft className="size-4 mr-2" />
          Back
        </Button>
      </div>

      {/* Error Message */}
      {error && (
        <div className="agent-details-error">
          <strong>Error:</strong> {error}
        </div>
      )}

      {/* Content */}
      <div className="agent-details-content">
        <div className="agent-details-header">
          <div>
            <h2 className="agent-details-title">
              {isCreating ? 'Create New Agent' : (agent?.name || (agent?.config as any)?.name || agent?.agentId)}
            </h2>
            {agent && !isCreating && (
              <div className="agent-details-meta">
                {registryStatusLabel(agent.registryStatus) && (
                  <Badge className="bg-primary/10 text-primary border-0">
                    {registryStatusLabel(agent.registryStatus)}
                  </Badge>
                )}
                <Badge
                  variant={agent.state === 'active' ? 'default' : 'secondary'}
                  className={
                    agent.state === 'active'
                      ? 'bg-chart-2/20 text-chart-2 border-chart-2'
                      : 'bg-muted/20 text-muted-foreground'
                  }
                >
                  {isRegistryBacked(agent) && agent.state === 'inactive' ? 'Deprecated' : agent.state}
                </Badge>
              </div>
            )}
          </div>

          <div className="agent-details-actions">
            {!isCreating && (
              <>
                {isRegistryBacked(agent!) && agent?.state === 'inactive' ? null : agent?.state === 'active' && isRegistryBacked(agent!) ? (
                  canDeprecate && (<>
                    <Button
                      variant="outline"
                      onClick={() => setShowDeprecateConfirm(true)}
                      className="border-border text-foreground hover:bg-accent"
                    >
                      <AlertTriangle className="size-4 mr-2" />
                      Deprecate
                    </Button>
                    <AlertDialog open={showDeprecateConfirm} onOpenChange={setShowDeprecateConfirm}>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>Deprecate {agent?.name || (agent?.config as any)?.name || agent?.agentId}?</AlertDialogTitle>
                          <AlertDialogDescription>
                            This is irreversible. Once deprecated, this agent will no longer be
                            dispatchable or releasable, and it cannot be reactivated.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel>Cancel</AlertDialogCancel>
                          <AlertDialogAction onClick={handleDeprecateConfirm}>
                            Deprecate
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </>)
                ) : (
                  <Button
                    variant="outline"
                    onClick={handleToggleState}
                    className="border-border text-foreground hover:bg-accent"
                  >
                    {agent?.state === 'active' ? 'Deactivate' : 'Activate'}
                  </Button>
                )}                {!agent?.categories?.includes('built-in') && (
                  <Button
                    variant="outline"
                    onClick={handleDelete}
                    className="border-destructive text-destructive hover:bg-destructive/10"
                  >
                    Delete
                  </Button>
                )}
              </>
            )}
          </div>
        </div>

        <RequireReapprovalDialog
          open={showEditApprovedConfirm}
          onOpenChange={setShowEditApprovedConfirm}
          onConfirm={handleEditApprovedConfirm}
          recordKind="agent"
        />

        {/* Tabs */}
        <div className="agent-details-tabs">
          <Button
            type="button"
            variant="ghost"
            className={`agent-tab h-auto rounded-none ${activeTab === 'details' ? 'active' : ''}`}
            onClick={() => setActiveTab('details')}
          >
            Details
          </Button>
          {/* Hide code tab for fabricator agent */}
          {agent?.agentId !== 'fabricator' && !isCreating && (
            <Button
              type="button"
              variant="ghost"
              className={`agent-tab h-auto rounded-none ${activeTab === 'code' ? 'active' : ''}`}
              onClick={() => setActiveTab('code')}
            >
              Code
            </Button>
          )}
        </div>

        {/* Tab Content */}
        {activeTab === 'details' && (
          <>
            {agent && !isCreating && <ApprovalHistory agent={agent} />}
            <AgentConfigTab
            agent={agent}
            isCreating={isCreating}
            isEditing={isEditingDetails}
            formData={formData}
            onFormDataChange={setFormData}
            onStartEdit={() => setIsEditingDetails(true)}
            onSave={handleSaveDetailsClick}
            onCancel={handleCancelDetailsEdit}
            isFabricator={agent?.agentId === 'fabricator'}
            tags={tags}
            onTagsChange={setTags}
            tagPolicy={tagPolicy}
            tagErrors={tagErrors}
            canEdit={canEditAgent}
            integrationsOrgId={callerOrg}
          />
          </>
        )}

        {/* Hide code tab for fabricator agent */}
        {activeTab === 'code' && agent?.agentId !== 'fabricator' && (
          <Suspense fallback={<div className="editor-loading">Loading editor...</div>}>
            <AgentCodeTab
              isCreating={isCreating}
              isEditing={isEditingCode}
              agentCode={agentCode}
              onCodeChange={setAgentCode}
              onStartEdit={() => setIsEditingCode(true)}
              onSave={handleSaveCodeClick}
              onCancel={handleCancelCodeEdit}
              canEdit={canEditAgent}
              loadError={codeLoadError}
              onRetry={loadAgentCode}
            />
          </Suspense>
        )}
      </div>
    </div>
  );
};
