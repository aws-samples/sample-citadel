import React, { useEffect, useState } from 'react';
import { Badge } from './ui/badge';
import { integrationServiceBackend } from '../services/integrationServiceBackend';
import {
  DeclarableIntegration,
  isCapabilityBrokerIntegration,
  isDeclarable,
} from './agent-integrations-utils';

interface AgentIntegrationsControlProps {
  /** Organisation whose integrations are listed. */
  orgId: string;
  /** Integration ids the agent declares (config.requiredPermissions.integrations). */
  value: string[];
  onChange: (ids: string[]) => void;
  /** True when the form is read-only. */
  disabled: boolean;
  /** True when saving moves an approved agent back to Draft. */
  approved?: boolean;
}

/**
 * Declare the integrations an agent may use (CIT-831): a labelled group of
 * checkboxes over the organisation's integrations, capability brokers
 * included. The ids go to `requiredPermissions.integrations`, which the
 * credential vender and the capability brokers read; the backend checks each
 * id against the agent's organisation, so this list only keeps the console
 * from offering what will be refused.
 *
 * An integration that is not usable (not connected, or a broker that is not
 * configured) is listed but cannot be added. One the agent already declares
 * stays tickable so it can be removed, and a declared id that is not in the
 * list is shown as unknown for the same reason.
 */
export const AgentIntegrationsControl: React.FC<AgentIntegrationsControlProps> = ({
  orgId,
  value,
  onChange,
  disabled,
  approved = false,
}) => {
  const [rows, setRows] = useState<DeclarableIntegration[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setRows(null);
    setLoadError(null);
    integrationServiceBackend
      .listIntegrations(orgId)
      .then((list) => {
        if (!cancelled) setRows(list);
      })
      .catch((err: any) => {
        console.error('Failed to load integrations for the agent:', err);
        if (!cancelled) {
          setRows([]);
          setLoadError(err?.message || 'unknown error');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [orgId]);

  const known = new Set((rows ?? []).map((r) => r.integrationId));
  const unknownDeclared = value.filter((id) => !known.has(id));

  const toggle = (id: string) => {
    onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id]);
  };

  const hintId = 'agent-integrations-hint';

  return (
    <fieldset className="config-field-group" aria-describedby={hintId}>
      <legend className="config-field-label">Integrations</legend>
      <p id={hintId} className="text-xs text-muted-foreground mb-2">
        The integrations this agent may use. A capability broker (for example the document reader)
        can only be called by an agent that declares it here.
      </p>
      {approved && !disabled && (
        <p className="text-xs text-chart-3 mb-2">
          This agent is approved. Changing its integrations and saving returns it to Draft; use
          Activate afterwards to resubmit it for approval.
        </p>
      )}
      {approved && disabled && (
        <p className="text-xs text-muted-foreground mb-2">
          Changing the integrations of an approved agent returns it to Draft.
        </p>
      )}
      {loadError && (
        <p role="alert" className="text-xs text-destructive mb-2">
          Could not load integrations: {loadError}. The ids the agent declares are shown below.
        </p>
      )}
      {rows === null && (
        <p role="status" className="text-xs text-muted-foreground">
          Loading integrations…
        </p>
      )}
      {rows !== null && rows.length === 0 && !loadError && unknownDeclared.length === 0 && (
        <p className="text-xs text-muted-foreground">No integrations in this organisation.</p>
      )}
      <ul className="flex flex-col gap-1">
        {(rows ?? []).map((row) => {
          const checked = value.includes(row.integrationId);
          const usable = isDeclarable(row);
          const inputId = `agent-integration-${row.integrationId}`;
          const broker = isCapabilityBrokerIntegration(row);
          return (
            <li key={row.integrationId} className="flex items-center gap-2">
              <input
                id={inputId}
                type="checkbox"
                checked={checked}
                disabled={disabled || (!usable && !checked)}
                onChange={() => toggle(row.integrationId)}
              />
              <label htmlFor={inputId} className="text-sm text-foreground">
                {row.name || row.integrationType}{' '}
                <span className="text-xs text-muted-foreground">
                  ({row.integrationType.replace(/_/g, ' ')}, {row.status})
                </span>
              </label>
              {broker && (
                <Badge variant="secondary" className="bg-accent text-foreground">
                  Capability broker
                </Badge>
              )}
            </li>
          );
        })}
        {unknownDeclared.map((id) => {
          const inputId = `agent-integration-${id}`;
          return (
            <li key={id} className="flex items-center gap-2">
              <input
                id={inputId}
                type="checkbox"
                checked
                disabled={disabled}
                onChange={() => toggle(id)}
              />
              <label htmlFor={inputId} className="text-sm text-foreground">
                Unknown integration {id}
              </label>
            </li>
          );
        })}
      </ul>
    </fieldset>
  );
};
