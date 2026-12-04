/**
 * OrgTrustedAccountsControl — one organisation's trusted cross-account ids
 * (CIT-573).
 *
 * An allowlisted account is an explicit exception: Citadel assumes the
 * organisation's roles in that account without reading their trust policy, so
 * only accounts the organisation is known to own belong here. An admin adds and
 * removes ids, each change after a confirm step. An architect sees the list
 * read-only. Anyone else sees nothing.
 *
 * The backend is authoritative: it requires an admin, validates the ids (12
 * digits, at most 50) and replaces the whole list. The checks here only give
 * early feedback. The server returns the list to admins only, so an architect
 * sees "not available" until it is exposed to that role.
 */
import { useId, useState } from "react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { userManagementService } from "../../services/userManagementService";
import type { Organization } from "../../services/userManagementService";

/** Most accounts one organisation may allowlist (backend MAX_TRUSTED_ACCOUNTS). */
const MAX_TRUSTED_ACCOUNTS = 50;

const ACCOUNT_ID_PATTERN = /^\d{12}$/;

export interface OrgTrustedAccountsControlProps {
  org: Pick<Organization, "orgId" | "name" | "trustedCrossAccountIds">;
  isAdmin: boolean;
  /** An architect sees the list but cannot change it. */
  isArchitect?: boolean;
  /** Called with the organisation the backend returned after a successful change. */
  onChanged?: (updated: Organization) => void;
}

type PendingChange = { kind: "add" | "remove"; accountId: string };

function sortedIds(ids: string[] | null | undefined): string[] {
  return [...(ids ?? [])].sort();
}

export function OrgTrustedAccountsControl({
  org,
  isAdmin,
  isArchitect = false,
  onChanged,
}: OrgTrustedAccountsControlProps) {
  const [input, setInput] = useState("");
  const [inputError, setInputError] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingChange | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const headingId = useId();

  if (!isAdmin && !isArchitect) return null;

  const ids = sortedIds(org.trustedCrossAccountIds);
  const listUnavailable = !isAdmin && org.trustedCrossAccountIds == null;

  const handleAdd = () => {
    const accountId = input.trim();
    if (!ACCOUNT_ID_PATTERN.test(accountId)) {
      setInputError("Enter a 12-digit AWS account id.");
      return;
    }
    if (ids.includes(accountId)) {
      setInputError("That account is already trusted.");
      return;
    }
    if (ids.length >= MAX_TRUSTED_ACCOUNTS) {
      setInputError(
        `An organisation can trust at most ${MAX_TRUSTED_ACCOUNTS} accounts.`,
      );
      return;
    }
    setInputError(null);
    setDialogError(null);
    setPending({ kind: "add", accountId });
  };

  const handleRemove = (accountId: string) => {
    setDialogError(null);
    setPending({ kind: "remove", accountId });
  };

  const handleCancel = () => {
    setPending(null);
    setDialogError(null);
  };

  const handleConfirm = async () => {
    if (!pending) return;
    const next =
      pending.kind === "add"
        ? sortedIds([...ids, pending.accountId])
        : ids.filter((id) => id !== pending.accountId);
    try {
      setSubmitting(true);
      setDialogError(null);
      const updated =
        await userManagementService.setOrganizationTrustedAccounts(
          org.orgId,
          next,
        );
      setPending(null);
      if (pending.kind === "add") setInput("");
      onChanged?.(updated);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "";
      setDialogError(message || "Failed to update trusted accounts");
    } finally {
      setSubmitting(false);
    }
  };

  const adding = pending?.kind === "add";

  return (
    <div
      className="flex flex-col gap-3 mt-3"
      role="group"
      aria-labelledby={headingId}
      data-testid="org-trusted-accounts-control"
    >
      <span id={headingId} className="text-foreground font-medium text-sm">
        Trusted Accounts
      </span>

      <p
        className="text-muted-foreground text-xs"
        data-testid="org-trusted-accounts-note"
      >
        Citadel skips the trust-policy inspection for roles in these accounts
        when this organisation assumes them. Listing an account does not show
        its roles are safe, so add only accounts this organisation is known to
        own.
      </p>

      {listUnavailable ? (
        <p
          className="text-muted-foreground text-sm"
          data-testid="org-trusted-accounts-unavailable"
        >
          The trusted account list is not available for your role.
        </p>
      ) : ids.length === 0 ? (
        <p
          className="text-muted-foreground text-sm"
          data-testid="org-trusted-accounts-empty"
        >
          No trusted accounts. Every cross-account role is inspected.
        </p>
      ) : (
        <ul
          className="flex flex-col gap-1"
          data-testid="org-trusted-accounts-list"
        >
          {ids.map((accountId) => (
            <li key={accountId} className="flex items-center gap-2 text-sm">
              <Badge
                variant="outline"
                className="font-mono bg-muted text-foreground border-border"
              >
                {accountId}
              </Badge>
              {isAdmin && (
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Remove trusted account ${accountId} for ${org.name}`}
                  onClick={() => handleRemove(accountId)}
                >
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {isAdmin ? (
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Input
              className="w-56 bg-card border-border text-foreground text-sm font-mono"
              inputMode="numeric"
              maxLength={12}
              placeholder="12-digit account id"
              aria-label={`Account id to trust for ${org.name}`}
              aria-invalid={inputError ? true : undefined}
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                setInputError(null);
              }}
            />
            <Button
              size="sm"
              aria-label={`Add trusted account for ${org.name}`}
              onClick={handleAdd}
            >
              Add
            </Button>
          </div>
          {inputError && (
            <p
              className="text-destructive text-sm"
              role="alert"
              data-testid="org-trusted-account-error"
            >
              {inputError}
            </p>
          )}
        </div>
      ) : (
        <p
          className="text-muted-foreground text-xs"
          data-testid="org-trusted-accounts-readonly"
        >
          Read-only. Only an admin can change this list.
        </p>
      )}

      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open && !submitting) handleCancel();
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {adding
                ? `Trust account ${pending?.accountId} for ${org.name}?`
                : `Remove account ${pending?.accountId} from ${org.name}?`}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="flex flex-col gap-2">
                {adding ? (
                  <p>
                    Citadel will assume {org.name}&apos;s roles in this account
                    without reading their trust policy. Confirm this
                    organisation owns the account.
                  </p>
                ) : (
                  <p>
                    Citadel will inspect the trust policy of {org.name}&apos;s
                    roles in this account again. A role whose trust policy has
                    no sts:ExternalId condition is refused in strict mode.
                  </p>
                )}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          {dialogError && (
            <p
              className="text-destructive text-sm"
              role="alert"
              data-testid="org-trusted-accounts-dialog-error"
            >
              {dialogError}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={submitting} onClick={handleCancel}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={submitting}
              onClick={(e) => {
                e.preventDefault();
                void handleConfirm();
              }}
            >
              {submitting
                ? "Saving…"
                : adding
                  ? "Trust account"
                  : "Remove account"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
