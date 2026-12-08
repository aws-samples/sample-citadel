import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  Cpu,
  MessageSquare,
  Pencil,
  RefreshCw,
  Trash2,
  Wrench,
} from "lucide-react";
import { agentConfigService } from "../services/agentConfigService";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Card } from "./ui/card";
import { cn } from "./ui/utils";

export interface BoundAgentBinding {
  agentId: string;
  /** Server-resolved display name. Absent when the agent cannot be resolved. */
  name?: string;
  status: "DESIGN" | "READY";
  systemPromptAddition?: string;
  toolRestrictions?: string[];
  modelOverride?: string;
  addedAt: string;
}

interface BoundAgentCardProps {
  binding: BoundAgentBinding;
  /** Tailwind classes for the status badge (background + text colour). */
  statusClassName: string;
  onEdit: (binding: BoundAgentBinding) => void;
  /** Removes the binding from the app. Called with the bound agent id. */
  onUnbind: (agentId: string) => void;
  /** Disables Edit and Remove (props from readOnlyControlProps). */
  lock?: { disabled?: true; "aria-describedby"?: string };
}

/**
 * What the card knows about a binding's agent.
 *
 *  - resolved: the server sent a name, no lookup needed
 *  - loading:  no name from the server; looking the agent up by id
 *  - found:    the lookup returned the agent (the server's name resolution
 *              missed it, for example after a transient failure)
 *  - missing:  the lookup answered not-found
 *  - error:    the lookup itself failed, so nothing is known about the agent
 */
type AgentState = "resolved" | "loading" | "found" | "missing" | "error";

/**
 * Looks up a binding's agent when the server did not resolve its name. The
 * server leaves `name` unset for several different reasons (deleted agent,
 * agent in another organisation, a failed lookup), so an absent name alone
 * says nothing about whether the agent is gone. `retry` repeats the lookup.
 */
function useBoundAgentLookup(binding: BoundAgentBinding): {
  state: AgentState;
  foundName: string | undefined;
  retry: () => void;
} {
  const needsLookup = !binding.name;
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    forKey: string;
    state: "found" | "missing" | "error";
    name?: string;
  } | null>(null);
  const key = `${binding.agentId}#${attempt}`;

  useEffect(() => {
    if (!needsLookup) return;
    let cancelled = false;
    (async () => {
      try {
        const agent = await agentConfigService.getAgentConfig(binding.agentId);
        if (cancelled) return;
        if (!agent) {
          setResult({ forKey: key, state: "missing" });
          return;
        }
        const configName =
          agent.config && typeof agent.config.name === "string"
            ? agent.config.name
            : undefined;
        setResult({
          forKey: key,
          state: "found",
          name: agent.name || configName || binding.agentId,
        });
      } catch {
        if (!cancelled) setResult({ forKey: key, state: "error" });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [needsLookup, binding.agentId, key]);

  if (!needsLookup) {
    return { state: "resolved", foundName: undefined, retry: () => {} };
  }
  // A result for an earlier attempt or another agent counts as still loading.
  const current = result && result.forKey === key ? result : null;
  return {
    state: current ? current.state : "loading",
    foundName: current?.name,
    retry: () => {
      setResult(null);
      setAttempt((n) => n + 1);
    },
  };
}

/**
 * One bound agent on the app detail Agents tab. Every binding is rendered.
 *
 * The server sets `name` only when it could resolve the agent for this app's
 * organisation. When it did not, the card asks for the agent by id and says
 * what came back: "Missing agent <id>" (warning style, Unbind) only when the
 * lookup answered not-found, "Could not load agent <id>" with a Retry action
 * when the lookup failed, and the agent's name when it turns out to exist.
 * getAgentConfig answers not-found for an agent in another organisation as
 * well (the resolver hides cross-organisation existence), so the card does
 * not claim the agent was deleted.
 */
export function BoundAgentCard({
  binding,
  statusClassName,
  onEdit,
  onUnbind,
  lock,
}: BoundAgentCardProps) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    [],
  );

  const { state, foundName, retry } = useBoundAgentLookup(binding);
  const isMissing = state === "missing";
  const isError = state === "error";
  const isLoading = state === "loading";
  const displayName = binding.name || foundName;
  const hasOverrides = !!(
    binding.systemPromptAddition ||
    binding.toolRestrictions?.length ||
    binding.modelOverride
  );

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(binding.agentId);
      setCopied(true);
      if (resetTimer.current) clearTimeout(resetTimer.current);
      resetTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard can be unavailable (insecure context, denied permission).
      // The id stays visible on the card, so the user can still select it.
    }
  };

  const copyButton = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="text-muted-foreground hover:text-foreground h-auto min-w-0 px-1 py-0 font-mono text-xs"
      title={`Copy agent ID: ${binding.agentId}`}
      aria-label={`Copy agent ID ${binding.agentId}`}
      data-testid={`copy-agent-id-${binding.agentId}`}
      onClick={copyId}
    >
      {state !== "missing" && state !== "error" && state !== "loading" && (
        <span className="truncate" data-testid="bound-agent-id">
          {binding.agentId}
        </span>
      )}
      {copied ? (
        <Check className="text-chart-2 inline size-3 flex-shrink-0" />
      ) : (
        <Copy className="inline size-3 flex-shrink-0" />
      )}
    </Button>
  );

  return (
    <Card
      className={cn(
        "gap-0 rounded-lg p-4",
        isMissing || isError
          ? "border-chart-4/60 bg-chart-4/10"
          : "border-border/50",
      )}
      data-testid={`bound-agent-${binding.agentId}`}
      data-missing={isMissing ? "true" : undefined}
      data-state={state === "resolved" ? undefined : state}
    >
      <div className="mb-2 flex items-center justify-between">
        <div className="flex min-w-0 items-center gap-2">
          {isMissing || isError ? (
            <AlertTriangle className="text-chart-4 size-4 flex-shrink-0" />
          ) : (
            <Bot className="text-muted-foreground size-4 flex-shrink-0" />
          )}
          <span
            className={cn(
              "truncate text-sm font-medium",
              isMissing || isError ? "text-chart-4" : "text-foreground",
            )}
          >
            {isMissing
              ? `Missing agent ${binding.agentId}`
              : isError
                ? `Could not load agent ${binding.agentId}`
                : isLoading
                  ? `Checking agent ${binding.agentId}`
                  : displayName}
          </span>
        </div>
        <Badge
          className={cn(statusClassName, "flex-shrink-0 border-0 text-xs")}
        >
          {binding.status}
        </Badge>
      </div>
      <div className="flex min-w-0 items-center gap-1">{copyButton}</div>
      {isMissing && (
        <p className="text-muted-foreground mt-1 text-xs">
          This agent was not found. It may have been deleted or belong to
          another organisation. Unbind it to remove the binding.
        </p>
      )}
      {isError && (
        <p className="text-muted-foreground mt-1 text-xs">
          The agent lookup failed, so it is not known whether this agent exists.
          Retry to look it up again.
        </p>
      )}
      {hasOverrides && (
        <div className="mt-2 mb-2 flex gap-2">
          {binding.systemPromptAddition && (
            <span
              title="System prompt addition"
              className="text-muted-foreground"
            >
              <MessageSquare className="h-3.5 w-3.5" />
            </span>
          )}
          {binding.toolRestrictions && binding.toolRestrictions.length > 0 && (
            <span
              title={`${binding.toolRestrictions.length} tool restriction(s)`}
              className="text-muted-foreground"
            >
              <Wrench className="h-3.5 w-3.5" />
            </span>
          )}
          {binding.modelOverride && (
            <span
              title={`Model: ${binding.modelOverride}`}
              className="text-muted-foreground"
            >
              <Cpu className="h-3.5 w-3.5" />
            </span>
          )}
        </div>
      )}
      <div className="mt-3 flex items-center gap-2">
        {(state === "resolved" || state === "found") && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-foreground h-7 px-2 text-xs"
            {...lock}
            onClick={() => onEdit(binding)}
          >
            <Pencil className="mr-1 size-3" /> Edit
          </Button>
        )}
        {isError && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-foreground h-7 px-2 text-xs"
            data-testid={`retry-agent-${binding.agentId}`}
            onClick={retry}
          >
            <RefreshCw className="mr-1 size-3" /> Retry
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="text-destructive hover:text-destructive h-7 px-2 text-xs"
          data-testid={`unbind-agent-${binding.agentId}`}
          {...lock}
          onClick={() => onUnbind(binding.agentId)}
        >
          <Trash2 className="mr-1 size-3" /> {isMissing ? "Unbind" : "Remove"}
        </Button>
      </div>
    </Card>
  );
}
