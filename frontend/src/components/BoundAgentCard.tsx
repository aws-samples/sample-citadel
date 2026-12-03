import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  Cpu,
  MessageSquare,
  Pencil,
  Trash2,
  Wrench,
} from "lucide-react";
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
}

/**
 * One bound agent on the app detail Agents tab. Every binding is rendered.
 * A binding whose agent could not be resolved (no `name` from the server,
 * e.g. the agent was deleted) is shown as "Missing agent <id>" in a warning
 * style with an Unbind action, so the owner can tell bindings apart and
 * remove the dangling ones.
 */
export function BoundAgentCard({
  binding,
  statusClassName,
  onEdit,
  onUnbind,
}: BoundAgentCardProps) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (resetTimer.current) clearTimeout(resetTimer.current);
    },
    [],
  );

  const isMissing = !binding.name;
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
      {!isMissing && (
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
        isMissing ? "border-chart-4/60 bg-chart-4/10" : "border-border/50",
      )}
      data-testid={`bound-agent-${binding.agentId}`}
      data-missing={isMissing ? "true" : undefined}
    >
      <div className="mb-2 flex items-center justify-between">
        <div className="flex min-w-0 items-center gap-2">
          {isMissing ? (
            <AlertTriangle className="text-chart-4 size-4 flex-shrink-0" />
          ) : (
            <Bot className="text-muted-foreground size-4 flex-shrink-0" />
          )}
          <span
            className={cn(
              "truncate text-sm font-medium",
              isMissing ? "text-chart-4" : "text-foreground",
            )}
          >
            {isMissing ? `Missing agent ${binding.agentId}` : binding.name}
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
          This agent no longer exists. Unbind it to remove the dangling binding.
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
        {!isMissing && (
          <Button
            variant="ghost"
            size="sm"
            className="text-muted-foreground hover:text-foreground h-7 px-2 text-xs"
            onClick={() => onEdit(binding)}
          >
            <Pencil className="mr-1 size-3" /> Edit
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          className="text-destructive hover:text-destructive h-7 px-2 text-xs"
          data-testid={`unbind-agent-${binding.agentId}`}
          onClick={() => onUnbind(binding.agentId)}
        >
          <Trash2 className="mr-1 size-3" /> {isMissing ? "Unbind" : "Remove"}
        </Button>
      </div>
    </Card>
  );
}
