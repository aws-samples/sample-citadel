import { useEffect, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { appApiService } from "../services/appApiService";

/**
 * Statuses where the app has been through approval (or is live). Deleting
 * one needs the app name typed back, so it cannot be done by a stray click.
 */
const NAME_CONFIRMATION_STATUSES: readonly string[] = [
  "APPROVED",
  "PENDING_APPROVAL",
  "PUBLISHED",
];

/** What the dialog needs to know about the app. A snapshot taken on open. */
export interface DeleteAppTarget {
  appId: string;
  name: string;
  status: string;
  agentCount: number;
  workflowCount: number;
}

export interface DeleteAppDialogProps {
  /** The app to delete, or null while the dialog is closed. */
  app: DeleteAppTarget | null;
  /**
   * Executions of the app's workflows that are not finished, when the host
   * has them loaded. Shown as a warning; never blocks the delete.
   */
  inFlightExecutions?: number;
  /** The app was deleted. `warnings` are the server's notes about it. */
  onDeleted: (warnings: string[]) => void;
  /**
   * The dialog was dismissed without deleting. `changed` is true when the
   * app was unpublished on the way, so the host should reload it.
   */
  onClose: (changed: boolean) => void;
}

/**
 * Delete confirmation for an app. A published app is unpublished first and
 * then deleted: the server refuses to delete a published app, because that
 * would lose the API Gateway endpoint it points at.
 */
export function DeleteAppDialog({
  app,
  inFlightExecutions = 0,
  onDeleted,
  onClose,
}: DeleteAppDialogProps) {
  const [confirmText, setConfirmText] = useState("");
  const [phase, setPhase] = useState<"idle" | "unpublishing" | "deleting">(
    "idle",
  );
  const [error, setError] = useState<string | null>(null);
  const [unpublishWarnings, setUnpublishWarnings] = useState<string[]>([]);
  const [unpublished, setUnpublished] = useState(false);

  const appId = app?.appId;
  useEffect(() => {
    setConfirmText("");
    setPhase("idle");
    setError(null);
    setUnpublishWarnings([]);
    setUnpublished(false);
  }, [appId]);

  if (!app) return null;

  const needsName = NAME_CONFIRMATION_STATUSES.includes(app.status);
  const wasPublished = app.status === "PUBLISHED";
  const willUnpublish = wasPublished && !unpublished;
  const nameMatches = confirmText.trim() === app.name.trim();
  const busy = phase !== "idle";
  const canConfirm = !busy && (!needsName || nameMatches);

  const handleConfirm = async () => {
    setError(null);
    try {
      if (willUnpublish) {
        setPhase("unpublishing");
        const result = await appApiService.unpublishApp(app.appId);
        if (result?.status === "PUBLISHED") {
          throw new Error(
            "The app is still published. Try unpublishing again.",
          );
        }
        setUnpublished(true);
        const warnings: string[] = result?.warnings ?? [];
        if (warnings.length > 0) {
          // A partial teardown can leave resources behind. Stop here so the
          // person reads it, then confirms again to delete anyway.
          setUnpublishWarnings(warnings);
          setPhase("idle");
          return;
        }
      }
      setPhase("deleting");
      const result = await appApiService.deleteApp(app.appId);
      if (!result?.success) {
        throw new Error(result?.message || "Delete failed");
      }
      onDeleted(result.warnings ?? []);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Delete failed");
      setPhase("idle");
    }
  };

  const confirmLabel = () => {
    if (phase === "unpublishing") return "Unpublishing...";
    if (phase === "deleting") return "Deleting...";
    if (willUnpublish) return "Unpublish and delete";
    if (unpublishWarnings.length > 0) return "Delete anyway";
    return "Delete";
  };

  const plural = (n: number, one: string, many: string) =>
    `${n} ${n === 1 ? one : many}`;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose(unpublished);
      }}
    >
      <DialogContent className="bg-card border-border/50 max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-foreground">Delete App</DialogTitle>
          <DialogDescription className="text-muted-foreground">
            Permanently delete "{app.name}". This cannot be undone.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3 my-2">
          <div className="rounded-md p-3 bg-destructive/10 border border-destructive/30 text-xs text-destructive">
            <p className="font-medium mb-1">What happens:</p>
            <ul className="flex flex-col list-disc list-inside gap-1">
              {willUnpublish && (
                <li>
                  The app is published. It is unpublished first: the API
                  endpoint is deleted and its active API keys are revoked.
                </li>
              )}
              <li>The app record and its API key records are removed.</li>
              {app.workflowCount > 0 && (
                <li>
                  {plural(app.workflowCount, "workflow", "workflows")} will be
                  unbound from the app. The workflows are kept.
                </li>
              )}
              {app.agentCount > 0 && (
                <li>
                  {plural(
                    app.agentCount,
                    "bound agent stays",
                    "bound agents stay",
                  )}{" "}
                  in the catalog, because other apps may use it.
                </li>
              )}
              <li>The deletion is recorded in the governance ledger.</li>
            </ul>
            <p className="mt-2">
              Deprecating the app instead keeps its record and history.
            </p>
          </div>

          {inFlightExecutions > 0 && (
            <div
              className="flex items-start gap-2 rounded-md p-2 bg-chart-4/10 text-chart-4 text-xs"
              data-testid="delete-app-inflight-warning"
            >
              <AlertTriangle className="size-4 flex-shrink-0 mt-0.5" />
              <p>
                {plural(inFlightExecutions, "execution", "executions")} of this
                app's workflows {inFlightExecutions === 1 ? "is" : "are"} still
                running and may fail once the app is deleted.
              </p>
            </div>
          )}

          {unpublishWarnings.length > 0 && (
            <div className="flex flex-col gap-2">
              <p className="text-xs font-medium text-chart-4">
                The app was unpublished with warnings. Review them, then confirm
                again to delete it anyway:
              </p>
              {unpublishWarnings.map((w, i) => (
                <div
                  key={i}
                  className="flex items-start gap-2 rounded-md p-2 bg-chart-4/10 text-chart-4 text-xs"
                >
                  <AlertTriangle className="size-4 flex-shrink-0 mt-0.5" />
                  <p>{w}</p>
                </div>
              ))}
            </div>
          )}

          {needsName && (
            <div>
              <label
                htmlFor="delete-app-confirm-name"
                className="text-xs text-muted-foreground mb-1 block"
              >
                Type <span className="font-medium">{app.name}</span> to confirm
              </label>
              <Input
                id="delete-app-confirm-name"
                aria-label="Confirm app name"
                autoComplete="off"
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value)}
                disabled={busy}
                className="bg-transparent border border-input text-foreground text-xs"
              />
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>

        <DialogFooter>
          <Button
            variant="ghost"
            size="sm"
            className="text-xs"
            onClick={() => onClose(unpublished)}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            className="text-xs bg-destructive hover:bg-destructive text-foreground"
            onClick={handleConfirm}
            disabled={!canConfirm}
          >
            {busy && <Loader2 className="size-3 animate-spin mr-1" />}
            {confirmLabel()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
