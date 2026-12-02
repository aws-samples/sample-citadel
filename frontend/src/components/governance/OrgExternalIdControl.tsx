/**
 * OrgExternalIdControl — admin control for one organisation's STS external id.
 *
 * The external id is the confused-deputy guard Citadel presents when it assumes
 * a customer's cross-account role. An admin issues it here, then adds it as the
 * sts:ExternalId condition of that role's trust policy.
 *
 * The server mints the id on the first read and returns the same value after
 * that, so "Issue" is also how an existing id is fetched. Nothing is read on
 * render: the id is only requested when the admin asks for it. It is shown
 * masked, with reveal and copy, and is never logged.
 *
 * Trust policy: the same admin can load the ready-to-paste IAM trust policy for
 * a customer role. Its principals are the execution roles of the platform
 * hops that assume customer roles (never the platform account root) and its
 * condition is this id. Like the id, it is only requested on demand, and the
 * id inside the displayed document follows the same mask and reveal toggle.
 */
import { useEffect, useId, useState } from "react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { userManagementService } from "../../services/userManagementService";
import type {
  Organization,
  OrganizationTrustPolicy,
} from "../../services/userManagementService";
import { cn } from "../ui/utils";

export interface OrgExternalIdControlProps {
  org: Pick<Organization, "orgId" | "name" | "externalId">;
  isAdmin: boolean;
}

const MASK = "••••••••••••••••";

export function OrgExternalIdControl({
  org,
  isAdmin,
}: OrgExternalIdControlProps) {
  const [externalId, setExternalId] = useState<string | null>(
    org.externalId ?? null,
  );
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [policy, setPolicy] = useState<OrganizationTrustPolicy | null>(null);
  const [loadingPolicy, setLoadingPolicy] = useState(false);
  const [policyCopied, setPolicyCopied] = useState(false);
  const headingId = useId();
  const policyHeadingId = useId();

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!policyCopied) return;
    const timer = setTimeout(() => setPolicyCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [policyCopied]);

  if (!isAdmin) return null;

  const handleIssue = async () => {
    try {
      setIssuing(true);
      setError(null);
      setExternalId(
        await userManagementService.issueOrganizationExternalId(org.orgId),
      );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "";
      setError(message || "Failed to issue external id");
    } finally {
      setIssuing(false);
    }
  };

  const handleCopy = async () => {
    if (!externalId) return;
    try {
      setError(null);
      await navigator.clipboard.writeText(externalId);
      setCopied(true);
    } catch {
      // The clipboard error carries no useful detail; do not touch the id here.
      setError("Could not copy to the clipboard");
    }
  };

  const handleLoadPolicy = async () => {
    try {
      setLoadingPolicy(true);
      setError(null);
      const loaded = await userManagementService.getOrganizationTrustPolicy(
        org.orgId,
      );
      setPolicy(loaded);
      // The policy carries the id, so the id is now issued and revealable.
      setExternalId(loaded.externalId);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "";
      setError(message || "Failed to load trust policy");
    } finally {
      setLoadingPolicy(false);
    }
  };

  const handleCopyPolicy = async () => {
    if (!policy) return;
    try {
      setError(null);
      await navigator.clipboard.writeText(policy.document);
      setPolicyCopied(true);
    } catch {
      // The clipboard error carries no useful detail; do not touch the policy.
      setError("Could not copy to the clipboard");
    }
  };

  // The copied text always holds the real id; only the display is masked.
  const displayedDocument = policy
    ? revealed
      ? policy.document
      : policy.document.split(policy.externalId).join(MASK)
    : "";

  return (
    <div
      className="flex flex-col gap-3 mt-3"
      role="group"
      aria-labelledby={headingId}
      data-testid="org-external-id-control"
    >
      <span id={headingId} className="text-foreground font-medium text-sm">
        External ID
      </span>

      <div className="flex items-center gap-2 flex-wrap text-sm">
        <Badge
          variant="outline"
          data-testid="org-external-id-status"
          className={cn(
            "uppercase tracking-wide",
            externalId
              ? "bg-chart-2/20 text-chart-2 border-chart-2/40"
              : "bg-muted text-muted-foreground border-border",
          )}
        >
          {externalId ? "Issued" : "Not loaded"}
        </Badge>

        {externalId ? (
          <>
            <code
              className="px-2 py-1 rounded bg-muted text-foreground text-xs break-all"
              data-testid="org-external-id-value"
            >
              {revealed ? externalId : MASK}
            </code>
            <Button
              size="sm"
              variant="outline"
              aria-label={`${revealed ? "Hide" : "Reveal"} external id for ${org.name}`}
              onClick={() => setRevealed((value) => !value)}
            >
              {revealed ? "Hide" : "Reveal"}
            </Button>
            <Button
              size="sm"
              variant="outline"
              aria-label={`Copy external id for ${org.name}`}
              onClick={() => void handleCopy()}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
          </>
        ) : (
          <Button
            size="sm"
            aria-label={`Issue external id for ${org.name}`}
            onClick={() => void handleIssue()}
            disabled={issuing}
          >
            {issuing ? "Issuing…" : "Issue"}
          </Button>
        )}
      </div>

      {!externalId && (
        <p className="text-muted-foreground text-xs">
          The id is not read until you ask for it. If this organisation already
          has one, Issue shows the existing id and does not replace it.
        </p>
      )}

      <p
        className="text-muted-foreground text-xs"
        data-testid="org-external-id-instruction"
      >
        Add this id as the sts:ExternalId condition of the cross-account
        role&apos;s trust policy, as described in docs/AGENT_IMPORT.md.
      </p>

      <section
        className="flex flex-col gap-2"
        aria-labelledby={policyHeadingId}
        data-testid="org-trust-policy-section"
      >
        <div className="flex items-center gap-2 flex-wrap">
          <span
            id={policyHeadingId}
            className="text-foreground font-medium text-sm"
          >
            Trust policy
          </span>
          {policy ? (
            <Button
              size="sm"
              variant="outline"
              aria-label={`Copy trust policy for ${org.name}`}
              onClick={() => void handleCopyPolicy()}
            >
              {policyCopied ? "Copied" : "Copy"}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              aria-label={`Load trust policy for ${org.name}`}
              onClick={() => void handleLoadPolicy()}
              disabled={loadingPolicy}
            >
              {loadingPolicy ? "Loading…" : "Load"}
            </Button>
          )}
        </div>

        {policy && (
          <>
            <pre
              className="p-2 rounded bg-muted text-foreground text-xs overflow-x-auto"
              data-testid="org-trust-policy-document"
            >
              {displayedDocument}
            </pre>
            <ul
              className="flex flex-col gap-1 text-xs"
              data-testid="org-trust-policy-principals"
            >
              {policy.principals.map((principal) => (
                <li
                  key={principal.hop}
                  className="flex gap-2 flex-wrap items-baseline"
                >
                  <span className="text-foreground font-medium">
                    {principal.hop}
                  </span>
                  <code className="break-all text-muted-foreground">
                    {principal.roleArn}
                  </code>
                </li>
              ))}
            </ul>
          </>
        )}

        <p
          className="text-muted-foreground text-xs"
          data-testid="org-trust-policy-note"
        >
          Recreating a platform role changes its ARN, so the policy must be
          re-applied to every customer role that uses it.
        </p>
      </section>

      {error && (
        <p
          className="text-destructive text-sm"
          role="alert"
          data-testid="org-external-id-error"
        >
          {error}
        </p>
      )}
    </div>
  );
}
