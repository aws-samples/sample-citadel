import { useId, useState } from 'react';
import { Pause, Play, Settings, Bot, AlertTriangle, Trash2 } from 'lucide-react';
import { Button } from './ui/button';
import { Badge } from './ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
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
import { AgentConfig } from '../services/agentConfigService';
import { registryStatusLabel } from './registry-status-label';
import { mayDeprecateAgent, mayEditAgent } from './agent-write-access';
import { ReadOnlyNote } from './ReadOnlyNote';
import { readOnlyControlProps } from '../utils/otherOrgReadOnly';

interface AgentCardProps {
  agent: AgentConfig;
  onToggleState: (agent: AgentConfig) => void;
  onConfigure: (agentId: string) => void;
  /**
   * Deprecates a registry-backed record. Falls back to `onToggleState` when
   * absent. The catalogue supplies it so an inactive record (which
   * `onToggleState` would "activate") deprecates correctly.
   */
  onDeprecate?: (agent: AgentConfig) => void;
  /** Deletes the record. The Delete action is not rendered without it. */
  onDelete?: (agent: AgentConfig) => void;
  userRole?: string;
  /**
   * Set when the record may not be changed by this caller (a platform admin
   * looking at another organisation's agent). Every write is disabled and the
   * text is shown. The page decides; see useOtherOrgReadOnly.
   */
  readOnlyReason?: string | null;
}

/**
 * A record is registry-backed iff it carries the explicit `registryStatus`
 * discriminator (finding 414f8013) — the raw Registry record status, set
 * only by RegistryService.mapToAgentConfig. Legacy DynamoDB
 * `getAgentConfig` never sets it, so it stays null/undefined there (see
 * backend/src/lambda/agent-config-resolver.ts). Decision 3d5843e9: the
 * registry rejects APPROVED -> DRAFT (the old Deactivate target), so
 * registry-backed APPROVED agents no longer offer Deactivate at all — only
 * the irreversible Deprecate (-> DEPRECATED, wire value state:"maintenance",
 * see registry-service.ts's toRegistryStatus).
 */
function isRegistryBacked(agent: AgentConfig): boolean {
  return agent.registryStatus !== undefined && agent.registryStatus !== null;
}

export function AgentCard({ agent, onToggleState, onConfigure, onDeprecate, onDelete, userRole, readOnlyReason }: AgentCardProps) {
  const noteId = useId();
  const lock = readOnlyControlProps(readOnlyReason, noteId);
  const [showDeprecateConfirm, setShowDeprecateConfirm] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);

  // Parse config if it's a string
  const config = typeof agent.config === 'string' ? (() => { try { return JSON.parse(agent.config); } catch { return {}; } })() : (agent.config ?? {});

  // Display name: prefer agent.name (from registry), then config.name, then agentId
  const displayName = (agent as any).name || config?.name || agent.agentId;

  // Configure is offered to admin, architect and developer roles, and on a
  // Registry record that is not DRAFT only to admin and architect: the
  // backend refuses any other caller (CIT-640, mirrored in agent-write-access).
  const canConfigure =
    (userRole === 'admin' || userRole === 'architect' || userRole === 'developer') &&
    mayEditAgent(agent, userRole);
  // Deprecate is admin/architect at any status (CIT-640). Delete is
  // admin/architect too, the roles the backend requires to delete an agent.
  const canDeprecate = mayDeprecateAgent(userRole);
  const canAdminister = userRole === 'admin' || userRole === 'architect';

  const registryBacked = isRegistryBacked(agent);
  // Only a record the Registry has DEPRECATED is terminal: no action can move
  // it anywhere. Other registry-backed records surface as internal state
  // 'inactive' too (REJECTED, CREATE_FAILED, UPDATE_FAILED, and any record
  // whose config is incomplete, see demoteIncompleteAgentConfig), but they
  // can still be configured, deprecated or deleted. Legacy 'inactive' stays
  // reversible (Activate). Decision 3d5843e9 (supersedes a3fb5542):
  // 'maintenance' is no longer produced by Deactivate, so it is displayed
  // as-is ("Draft" / "Maintenance" per the existing mapping used on the
  // workflow canvas, e.g. AgentNode/AgentTrayItem) rather than relabeled
  // to "inactive".
  const isTerminalDeprecated = registryBacked && agent.registryStatus === 'DEPRECATED';
  const isInactiveRegistryRecord = registryBacked && !isTerminalDeprecated && agent.state === 'inactive';
  const hasIncompleteConfig = isInactiveRegistryRecord && agent.configStatus === 'incomplete';
  // Delete is offered once an agent is no longer active; an active agent is
  // deprecated first.
  const canDelete = canAdminister && onDelete !== undefined && agent.state !== 'active';

  const handleDeprecateConfirm = () => {
    setShowDeprecateConfirm(false);
    (onDeprecate ?? onToggleState)(agent);
  };

  const handleDeleteConfirm = () => {
    setShowDeleteConfirm(false);
    onDelete?.(agent);
  };

  const stateLabel = isTerminalDeprecated
    ? 'Deprecated'
    : hasIncompleteConfig
      ? 'Incomplete config'
      : agent.state;

  const badgeLabel = registryStatusLabel(agent.registryStatus);

  return (
    <Card 
      className="hover:shadow-lg transition-shadow border-input bg-accent"
    >
      <CardHeader className="pb-1">
        <div className="flex items-start justify-between">
          <div className="flex items-center gap-3">
            <div className="p-2 rounded-lg bg-white/5">
              <Bot className="size-6 text-muted-foreground" />
            </div>
            <div>

              <div className="flex items-center gap-2 flex-wrap text-xs text-muted-foreground">
                <CardTitle className="text-lg text-foreground">
                  {displayName}
                </CardTitle>
                {agent.categories?.includes('built-in') && (
                  <Badge className="bg-chart-4/20 text-chart-4 border-0">
                    Built-in
                  </Badge>
                )}
                {agent.categories?.includes('worker') && (
                  <Badge className="bg-chart-5/20 text-chart-5 border-0">
                    Worker
                  </Badge>
                )}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1">
            {/* Registry status badge (finding c5df5322): distinct from the
                legacy state toggle below, shown only when registryStatus is
                present. */}
            {badgeLabel && (
              <Badge className="bg-primary/10 text-primary border-0">
                {badgeLabel}
              </Badge>
            )}
            <Badge 
              className={
                agent.state === 'active'
                  ? 'bg-chart-2/20 text-chart-2 border-0'
                  : 'bg-muted/20 text-muted-foreground border-0'
              }
            >
              {stateLabel}
            </Badge>
          </div>
        </div>
      </CardHeader>
      
      <CardContent className="flex flex-col gap-4">
        <CardDescription className="text-muted-foreground">
          {agent.description || config?.description || 'No description available'}
        </CardDescription>

        <div className="grid grid-cols-2 gap-4 text-sm">
          <div>
            <span className="text-muted-foreground">Version</span>
            <p className="font-semibold text-foreground">{config?.version || 'v0.0.0'}</p>
          </div>
          <div>
            <span className="text-muted-foreground">Agent ID</span>
            <p className="font-semibold text-foreground text-xs truncate">{agent.agentId}</p>
          </div>
        </div>
        
        {/* Schema Info */}
        {config?.schema && Object.keys(config.schema.properties || {}).length > 0 && (
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium text-muted-foreground">Schema Properties</span>
            <div className="flex flex-wrap gap-1">
              {Object.keys(config.schema.properties || {}).slice(0, 3).map((prop, index) => (
                <Badge
                  key={index}
                  className="bg-accent text-muted-foreground border-0"
                >
                  {prop}
                </Badge>
              ))}
              {Object.keys(config.schema.properties || {}).length > 3 && (
                <Badge className="bg-accent text-muted-foreground border-0">
                  +{Object.keys(config.schema.properties || {}).length - 3} more
                </Badge>
              )}
            </div>
          </div>
        )}

        {/* Action Type */}
        {config?.action && (
          <div className="text-xs text-muted-foreground pt-2 border-t border-border">
            Action Type: {config.action.type}
          </div>
        )}
        
        <div className="flex gap-2 pt-2">
          {isTerminalDeprecated ? null : isInactiveRegistryRecord ? (
            canDeprecate && (
              <Button
                variant="outline"
                size="sm"
                className="flex-1 bg-transparent border-border text-foreground hover:bg-accent"
                {...lock}
                onClick={() => setShowDeprecateConfirm(true)}
              >
                <AlertTriangle className="size-4 mr-1" />
                Deprecate
              </Button>
            )
          ) : agent.state === 'active' && registryBacked ? (
            canDeprecate && (
              <Button
                variant="outline"
                size="sm"
                className="flex-1 bg-transparent border-border text-foreground hover:bg-accent"
                {...lock}
                onClick={() => setShowDeprecateConfirm(true)}
              >
                <AlertTriangle className="size-4 mr-1" />
                Deprecate
              </Button>
            )
          ) : agent.state === 'active' ? (
            <Button
              variant="outline"
              size="sm"
              className="flex-1 bg-transparent border-border text-foreground hover:bg-accent"
              {...lock}
              onClick={() => onToggleState(agent)}
            >
              <Pause className="size-4 mr-1" />
              Deactivate
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              className="flex-1 bg-transparent border-border text-foreground hover:bg-accent"
              {...lock}
              onClick={() => onToggleState(agent)}
            >
              <Play className="size-4 mr-1" />
              Activate
            </Button>
          )}
          {!isTerminalDeprecated && canConfigure && (
            <Button
              variant="outline"
              size="sm"
              aria-label="Configure"
              title="Configure"
              className="bg-transparent border-border text-foreground hover:bg-accent"
              {...lock}
              onClick={() => onConfigure(agent.agentId)}
            >
              <Settings className="size-4" />
            </Button>
          )}
          {canDelete && (
            <Button
              variant="outline"
              size="sm"
              aria-label="Delete"
              title="Delete"
              className="bg-transparent border-destructive text-destructive hover:bg-destructive/10"
              {...lock}
              onClick={() => setShowDeleteConfirm(true)}
            >
              <Trash2 className="size-4" />
            </Button>
          )}
        </div>
        {readOnlyReason && <ReadOnlyNote id={noteId} reason={readOnlyReason} />}

        <AlertDialog open={showDeprecateConfirm} onOpenChange={setShowDeprecateConfirm}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Deprecate {displayName}?</AlertDialogTitle>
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

        <AlertDialog open={showDeleteConfirm} onOpenChange={setShowDeleteConfirm}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete {displayName}?</AlertDialogTitle>
              <AlertDialogDescription>
                This permanently deletes the agent record and cannot be undone. The
                delete is refused while an app or workflow still uses the agent, and the
                message names them.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction onClick={handleDeleteConfirm}>
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  );
}
